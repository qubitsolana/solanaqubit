import { randomUUID } from "node:crypto";
import { Database } from "./database.js";
import { Ledger } from "./ledger.js";
import { amount, Fault, wallet, type Operation } from "./domain.js";
import { verifyWallet } from "./auth.js";

export type PaymentIntent = {
  version: 1;
  network: string;
  action: "send" | "withdraw";
  owner: string;
  recipient: string;
  mint: string;
  amountAtoms: string;
  feeAtoms: string;
  id: string;
  expiresAt: string;
};
export interface DestinationCheck {
  assertDestination(owner: string, mint: string): Promise<void>;
}
export class Intents {
  constructor(
    readonly db: Database,
    readonly ledger: Ledger,
    readonly domain: string,
    readonly network: string,
    readonly destination: DestinationCheck,
    readonly feeAtoms = "0",
  ) {}
  async issue(
    owner: string,
    input: {
      action: unknown;
      recipient: unknown;
      mint: unknown;
      amountAtoms: unknown;
    },
  ): Promise<{ id: string; message: string; expiresAt: string }> {
    wallet(owner);
    const recipient = wallet(input.recipient);
    amount(input.amountAtoms);
    if (input.action !== "send" && input.action !== "withdraw")
      throw new Fault("invalid_action", "Choose send or withdraw.");
    if (
      typeof input.mint !== "string" ||
      !(
        await this.db.pool.query("SELECT mint FROM assets WHERE mint=$1", [
          input.mint,
        ])
      ).rowCount
    )
      throw new Fault("unsupported_asset", "This asset is not enabled.");
    if (input.action === "send" && recipient === owner)
      throw new Fault("same_wallet", "Choose a different recipient wallet.");
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + 300000).toISOString();
    const payload: PaymentIntent = {
      version: 1,
      network: this.network,
      action: input.action,
      owner,
      recipient,
      mint: input.mint,
      amountAtoms: input.amountAtoms as string,
      feeAtoms: input.action === "withdraw" ? this.feeAtoms : "0",
      id,
      expiresAt,
    };
    const message = `Solana zer0 payment authorization\nDomain: ${this.domain}\n${JSON.stringify(payload)}`;
    await this.db.pool.query(
      "INSERT INTO intents(id,owner,payload,message,expires_at) VALUES($1,$2,$3,$4,$5)",
      [id, owner, payload, message, expiresAt],
    );
    return { id, message, expiresAt };
  }
  async execute(
    owner: string,
    id: string,
    signature: string,
  ): Promise<Operation> {
    const found = await this.db.pool.query(
      "SELECT payload FROM intents WHERE id=$1 AND owner=$2",
      [id, owner],
    );
    if (!found.rowCount)
      throw new Fault("invalid_intent", "Unknown payment authorization.", 404);
    const preview = found.rows[0].payload as PaymentIntent;
    if (preview.action === "withdraw")
      await this.destination.assertDestination(preview.recipient, preview.mint);
    return this.db.atomic(async (tx) => {
      const r = await tx.query(
        "SELECT * FROM intents WHERE id=$1 AND owner=$2 FOR UPDATE",
        [id, owner],
      );
      const record = r.rows[0];
      if (!record || !verifyWallet(owner, record.message, signature))
        throw new Fault("invalid_signature", "Invalid payment signature.", 401);
      if (
        !record.consumed_at &&
        new Date(record.expires_at).getTime() <= Date.now()
      )
        throw new Fault(
          "expired_intent",
          "Review and sign this payment again.",
        );
      const p = record.payload as PaymentIntent;
      const command = {
        id: p.id,
        mint: p.mint,
        owner: p.owner,
        recipient: p.recipient,
        amount: p.amountAtoms,
        fee: p.feeAtoms,
      };
      const operation =
        p.action === "send"
          ? await this.ledger.transfer(command, tx)
          : await this.ledger.withdraw(command, tx);
      await tx.query(
        "UPDATE intents SET consumed_at=COALESCE(consumed_at,now()),operation_id=$2 WHERE id=$1",
        [id, operation.id],
      );
      return operation;
    });
  }
}
