import { PublicKey } from "@solana/web3.js";
import { Fault } from "../domain.js";
import { QuantumService, loadCommand } from "./service.js";
import { quantumMessage, SOL_ASSET, type QuantumCommand } from "./messages.js";
import { verifyQuantum } from "./crypto.js";
import { assertProtectedSplPayoutDestination } from "./payout-destination.js";

const receivingAccountReasons = new Map([
  ["receiving_account_missing", "The recipient needs a Solana token account for this asset. The same payout stays reserved while Qubit rechecks it."],
  ["receiving_account_frozen", "The recipient’s Solana token account is frozen. The same payout stays reserved while Qubit rechecks it."],
  ["invalid_receiving_account", "The recipient’s token account could not receive this asset. The same payout stays reserved while Qubit rechecks it."],
  ["invalid_destination", "The destination cannot currently receive this payout. The same payout stays reserved while Qubit rechecks it."],
  ["receiving_account_unverified", "Qubit could not verify the recipient’s token account. The same payout stays reserved while Qubit rechecks it."],
]);

export interface QuantumOperator {
  readonly publicKey: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export class QuantumWorker {
  constructor(
    readonly service: QuantumService,
    readonly signer: QuantumOperator,
  ) {}
  async tick(): Promise<boolean> {
    const { db, vault } = this.service;
    const row = (
      await db.pool.query(
        "SELECT p.id,o.owner,o.mint,o.recipient,o.amount,q.command,q.owner_key_record,q.owner_signature FROM payout_jobs p JOIN operations o USING(id) JOIN quantum_payouts q USING(id) WHERE p.phase IN ('reserved','prepared','submitted') ORDER BY p.updated_at LIMIT 1",
      )
    ).rows[0];
    if (!row) return false;
    return this.service.lock(row.owner, async () => {
      const lock = db.advisoryLockSignal;
      const job = (
        await db.pool.query<{ phase: string; public_signature: string | null }>(
          "SELECT p.phase,q.public_signature FROM payout_jobs p JOIN quantum_payouts q USING(id) WHERE p.id=$1",
          [row.id],
        )
      ).rows[0];
      if (!job || !["reserved", "prepared", "submitted"].includes(job.phase))
        return true;
      const command = loadCommand(row.command);
      const address = vault.receiptAddress(command.nonce, "out").toBase58();
      try {
        if (
          command.policy !== row.owner ||
          command.asset !== row.mint ||
          command.destination !== row.recipient ||
          command.amount !== row.amount
        )
          throw new Error(
            "Payout authorization does not match its reserved ledger operation",
          );
        const receipt = await vault.findReceipt(address);
        if (receipt) {
          await this.settle(row.id, command, receipt, job.public_signature ?? address);
          return true;
        }
        if (job.public_signature !== null)
          throw new Error("A finalized payout is recorded while its receipt is unavailable.");
        const splPayout = command.asset !== SOL_ASSET;
        const stillAuthorized = async (checkExpiry = false) => {
          const slot = await this.authorizedPayoutSlot(
            row.id, command, row.owner_key_record, address, checkExpiry || splPayout,
          );
          if (slot === null) return false;
          if (splPayout)
            await assertProtectedSplPayoutDestination(vault.connection, command.destination, command.asset, slot);
          return true;
        };
        if (!(await stillAuthorized(true))) return true;
        const config = await vault.configuration(),
          operatorKey = await vault.publicKey(config.operatorKey);
        if (
          !Buffer.from(operatorKey).equals(Buffer.from(this.signer.publicKey))
        )
          throw new Error(
            "Configured quantum operator does not match on-chain key.",
          );
        const message = quantumMessage(
          vault.program.toBase58(),
          vault.config.toBase58(),
          this.service.domain,
          command,
        );
        const ownerKey = await vault.publicKey(row.owner_key_record);
        if (!verifyQuantum(ownerKey, message, row.owner_signature))
          throw new Error("Stored owner authorization is invalid.");
        lock?.throwIfAborted();
        const signature = await this.signer.sign(message);
        lock?.throwIfAborted();
        if (!verifyQuantum(operatorKey, message, signature))
          throw new Error(
            "Operator returned an invalid post-quantum signature.",
          );
        if (!(await stillAuthorized())) return true;
        lock?.throwIfAborted();
        const ownerProof = await vault.proof(
          row.owner_key_record,
          command,
          row.owner_signature,
        );
        lock?.throwIfAborted();
        const operatorProof = await vault.proof(
          config.operatorKey,
          command,
          signature,
        );
        if (!(await stillAuthorized())) return true;
        lock?.throwIfAborted();
        const publicSignature = await vault.submit([
          vault.withdrawInstruction(command, ownerProof, operatorProof),
        ]);
        await db.atomic(async (tx) => {
          await tx.query(
            "UPDATE quantum_payouts SET public_signature=$2 WHERE id=$1",
            [row.id, publicSignature],
          );
        });
        const observed = await vault.findReceipt(address);
        if (!observed)
          throw new Error("A finalized payout is recorded while its receipt is unavailable.");
        await this.settle(row.id, command, observed, publicSignature);
      } catch (error) {
        // Partial proof uploads, transport failures and unknown submission
        // results never release reserved balances. The nonce stays unchanged.
        const recipientReason = error instanceof Fault ? receivingAccountReasons.get(error.code) : undefined;
        const reason = recipientReason ?? "Payout confirmation is unavailable. Your funds remain reserved while the same authorization is reconciled.";
        await db.atomic(async (tx) => {
          await tx.query(
            "UPDATE operations SET reason=$2,updated_at=now() WHERE id=$1 AND state='pending'",
            [row.id, reason],
          );
          await tx.query(
            "UPDATE payout_jobs SET updated_at=now() WHERE id=$1",
            [row.id],
          );
        });
      }
      return true;
    }, "payout");
  }
  private async authorizedPayoutSlot(
    id: string,
    command: QuantumCommand,
    ownerKeyRecord: string,
    address: string,
    checkExpiry: boolean,
  ): Promise<number | null> {
    const { vault, ledger } = this.service;
    const { policy, slot } = await vault.policyWithContext(command.policy);
    const observedEpoch = BigInt(policy.epoch);
    const authorizedEpoch = BigInt(command.epoch);
    if (observedEpoch < authorizedEpoch)
      throw new Error("RPC policy predates this withdrawal authorization");
    const recovered = observedEpoch > authorizedEpoch;
    if (!recovered && policy.keyRecord !== ownerKeyRecord)
      throw new Error("Owner key changed without an epoch transition.");
    const clock = !recovered && checkExpiry ? await vault.clockWithContext() : undefined;
    const observationSlot = Math.max(slot, clock?.slot ?? slot);
    if (!recovered && (!clock || BigInt(clock.unixTimestamp) < BigInt(command.expiresAt)))
      return observationSlot;

    // A finalized newer epoch alone invalidates the payout. Receipt absence
    // must be observed at or after the invalidating epoch or expiry evidence.
    const settled = await vault.findReceipt(address, observationSlot);
    if (settled) await this.settle(id, command, settled, address);
    else await ledger.refundUnsubmitted(
      id,
      recovered
        ? "This withdrawal was cancelled by account recovery. Funds remain in your quantum balance."
        : "This withdrawal expired before settlement. Funds remain in your quantum balance.",
    );
    return null;
  }
  private async settle(
    id: string,
    command: QuantumCommand,
    receipt: {
      policy: string;
      asset: string;
      amount: string;
      direction: number;
      wallet: string;
    },
    signature: string,
  ) {
    if (
      receipt.direction !== 1 ||
      receipt.policy !== command.policy ||
      receipt.asset !== command.asset ||
      receipt.amount !== command.amount ||
      receipt.wallet !== command.destination
    )
      throw new Error("Payout receipt does not match its reservation.");
    await this.service.ledger.settle(id, signature);
  }
  async observe(): Promise<void> {
    const { vault } = this.service;
    const accounts = await vault.connection.getProgramAccounts(vault.program, {
      commitment: "finalized",
      filters: [
        { dataSize: 177 },
        { memcmp: { offset: 8, bytes: vault.config.toBase58() } },
      ],
    });
    for (const account of accounts) {
      if (account.account.data[176] !== 0) continue;
      const mint = new PublicKey(
        account.account.data.subarray(104, 136),
      ).toBase58();
      if (!this.service.assets.some((a) => a.mint === mint)) continue;
      await this.service.observeDeposit(account.pubkey.toBase58());
    }
  }
}
