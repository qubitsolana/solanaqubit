import type { Connection } from "@solana/web3.js";
import type { Database, Tx } from "./database.js";
import { Fault } from "./domain.js";
import type { Ledger } from "./ledger.js";
import type { VaultClient } from "./vault.js";

type DepositRail = Pick<VaultClient, "scanDeposits" | "verifiedDeposit"> & {
  connection: Pick<Connection, "getSignatureStatuses" | "isBlockhashValid">;
};

export async function assertNoUnresolvedDeposits(tx: Tx): Promise<void> {
  const unresolved = await tx.query(
    `SELECT 1 FROM pending_deposits p
      WHERE p.state='submitted'
        AND NOT EXISTS (
          SELECT 1 FROM operations o
          WHERE o.source_receipt=p.receipt AND o.kind='deposit' AND o.state='credited'
        )
      LIMIT 1`,
  );
  if (unresolved.rowCount)
    throw new Fault(
      "pending_deposits",
      "Resolve every submitted deposit before migration.",
      409,
    );
}

export class DepositObserver {
  constructor(
    readonly db: Database,
    readonly ledger: Ledger,
    readonly vault: DepositRail,
  ) {}

  async tick(): Promise<void> {
    for (const deposit of await this.vault.scanDeposits())
      await this.ledger.deposit(deposit.command, deposit.receipt);
    const pending = await this.db.pool.query(
      "SELECT p.* FROM pending_deposits p WHERE p.state='submitted' AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.source_receipt=p.receipt) ORDER BY checked_at LIMIT 20",
    );
    for (const row of pending.rows) {
      try {
        const status = (
          await this.vault.connection.getSignatureStatuses([row.signature], {
            searchTransactionHistory: true,
          })
        ).value[0];
        if (status?.confirmationStatus === "finalized" && status.err) {
          await this.fail(
            row.receipt,
            "failed",
            `Deposit failed on Solana: ${JSON.stringify(status.err).slice(0, 300)}`,
          );
          continue;
        }
        if (status?.confirmationStatus === "finalized" && !status.err) {
          const command = await this.vault.verifiedDeposit(row.receipt);
          await this.ledger.deposit(command, row.receipt);
          continue;
        }
        if (!row.blockhash) continue;
        const validity = await this.vault.connection.isBlockhashValid(
          row.blockhash,
          { commitment: "finalized" },
        );
        if (validity.value) continue;
        // A finalized bank has passed this transaction's validity window. Read
        // the receipt at that bank or later before marking a missing deposit.
        try {
          const command = await this.vault.verifiedDeposit(
            row.receipt,
            validity.context.slot,
          );
          await this.ledger.deposit(command, row.receipt);
        } catch (error) {
          if (!(error instanceof Fault) || error.code !== "unfinalized_deposit")
            throw error;
          await this.fail(
            row.receipt,
            "expired",
            "Deposit expired before confirmation. No private balance was credited; check your Solana wallet before submitting a new deposit.",
          );
        }
      } finally {
        await this.db.pool.query(
          "UPDATE pending_deposits SET checked_at=now() WHERE receipt=$1",
          [row.receipt],
        );
      }
    }
  }

  private async fail(
    receipt: string,
    state: string,
    reason: string,
  ): Promise<void> {
    await this.db.pool.query(
      "UPDATE pending_deposits SET state=$2,reason=$3 WHERE receipt=$1 AND NOT EXISTS(SELECT 1 FROM operations o WHERE o.source_receipt=$1)",
      [receipt, state, reason],
    );
  }
}
