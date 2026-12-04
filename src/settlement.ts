import { randomUUID } from "node:crypto";
import { Database } from "./database.js";
import { Ledger, lockLedgerMode } from "./ledger.js";
import { Fault } from "./domain.js";
import type { MessageSigner, PayoutRequest, PreparedPayout } from "./vault.js";

export interface SettlementRail {
  payoutExists(
    request: PayoutRequest,
    minContextSlot?: number,
  ): Promise<boolean>;
  prepare(
    request: PayoutRequest,
    signer: MessageSigner,
  ): Promise<PreparedPayout>;
  broadcast(encoded: string): Promise<string>;
  blockHeight(): Promise<number>;
  finalizedHead(): Promise<{ slot: number; blockHeight: number }>;
}
export class SettlementWorker {
  readonly owner = randomUUID();
  constructor(
    readonly db: Database,
    readonly ledger: Ledger,
    readonly rail: SettlementRail,
    readonly signer: MessageSigner,
    readonly requireServing = false,
  ) {}
  async tick(): Promise<boolean> {
    const lease = randomUUID();
    const job = await this.db.atomic(async (tx) => {
      if (this.requireServing && (await lockLedgerMode(tx)) !== "serving")
        return null;
      const r = await tx.query(
        "SELECT p.*,o.mint,o.recipient,o.amount FROM payout_jobs p JOIN operations o USING(id) WHERE p.phase IN ('reserved','prepared','submitted') AND (p.lease_until IS NULL OR p.lease_until<now()) ORDER BY p.updated_at LIMIT 1 FOR UPDATE OF p SKIP LOCKED",
      );
      if (!r.rowCount) return null;
      const j = r.rows[0];
      await tx.query(
        "UPDATE payout_jobs SET lease_owner=$2,lease_until=now()+interval '30 seconds',attempts=attempts+1 WHERE id=$1",
        [j.id, lease],
      );
      return j;
    });
    if (!job) return false;
    const request: PayoutRequest = {
      id: job.id,
      mint: job.mint,
      recipient: job.recipient,
      amount: job.amount,
      payoutId: job.payout_id,
    };
    try {
      if (await this.rail.payoutExists(request)) {
        // The durable receipt is the source of truth after a timeout or restart.
        await this.ledger.settle(
          job.id,
          job.signature ??
            `receipt:${Buffer.from(job.payout_id).toString("hex")}`,
        );
        return true;
      }
      let prepared: PreparedPayout;
      if (job.signed_transaction) {
        if ((await this.rail.blockHeight()) > Number(job.last_valid_height)) {
          // Finalized height has passed expiry and the finalized receipt is absent.
          // Rebuild with the SAME payout ID; never invent another withdrawal.
          await this.db.pool.query(
            "UPDATE payout_jobs SET phase='reserved',signed_transaction=null,signature=null,last_valid_height=null WHERE id=$1 AND lease_owner=$2",
            [job.id, lease],
          );
          return true;
        }
        prepared = {
          encoded: job.signed_transaction,
          signature: job.signature,
          lastValidHeight: Number(job.last_valid_height),
        };
      } else {
        prepared = await this.rail.prepare(request, this.signer);
        const saved = await this.db.atomic(async (tx) => {
          if (this.requireServing && (await lockLedgerMode(tx)) !== "serving")
            return false;
          const update = await tx.query(
            "UPDATE payout_jobs SET phase='prepared',signed_transaction=$3,signature=$4,last_valid_height=$5,updated_at=now() WHERE id=$1 AND lease_owner=$2 AND lease_until>now() AND phase='reserved'",
            [
              job.id,
              lease,
              prepared.encoded,
              prepared.signature,
              prepared.lastValidHeight,
            ],
          );
          if (update.rowCount)
            await tx.query(
              "INSERT INTO payout_attempts(signature,operation_id,signed_transaction,last_valid_height) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
              [
                prepared.signature,
                job.id,
                prepared.encoded,
                prepared.lastValidHeight,
              ],
            );
          return Boolean(update.rowCount);
        });
        if (!saved) return true;
      }
      if (this.requireServing) {
        // Commit admission before calling the RPC. A freeze gates later admissions.
        const admitted = await this.db.atomic(async (tx) => {
          if ((await lockLedgerMode(tx)) !== "serving") return false;
          const eligible = await tx.query(
            `SELECT 1 FROM payout_jobs
             WHERE id=$1 AND lease_owner=$2 AND lease_until>clock_timestamp()
               AND phase IN ('prepared','submitted') AND signed_transaction=$3 AND signature=$4
             FOR UPDATE`,
            [job.id, lease, prepared.encoded, prepared.signature],
          );
          return Boolean(eligible.rowCount);
        });
        if (!admitted) return true;
      }
      const signature = await this.rail.broadcast(prepared.encoded);
      if (signature !== prepared.signature)
        throw new Error("RPC returned a mismatched signature");
      await this.db.pool.query(
        "UPDATE payout_jobs SET phase='submitted',updated_at=now() WHERE id=$1 AND lease_owner=$2",
        [job.id, lease],
      );
    } catch (error) {
      // No timeout, RPC failure, or ambiguous send is treated as a refund.
      const conflict =
        (error as { code?: string } | null)?.code === "receipt_conflict";
      await this.db.atomic(async (tx) => {
        // Follow the ledger's lock order. Another worker may have reconciled
        // the payout while this RPC was outstanding.
        const operation = await tx.query(
          "SELECT state FROM operations WHERE id=$1 FOR UPDATE",
          [job.id],
        );
        if (operation.rows[0]?.state !== "pending") return;
        const jobLease = await tx.query(
          "SELECT id FROM payout_jobs WHERE id=$1 AND lease_owner=$2 AND lease_until>clock_timestamp() AND phase IN ('reserved','prepared','submitted') FOR UPDATE",
          [job.id, lease],
        );
        if (!jobLease.rowCount) return;
        if (conflict)
          await tx.query(
            "UPDATE payout_jobs SET phase='manual_review' WHERE id=$1",
            [job.id],
          );
        await tx.query(
          "UPDATE operations SET reason=$2,state=$3,updated_at=now() WHERE id=$1",
          [
            job.id,
            conflict
              ? "Settlement receipt conflict. Operator review is required."
              : "Payout confirmation is temporarily unavailable. Funds remain reserved while it is checked.",
            conflict ? "manual_review" : "pending",
          ],
        );
      });
    } finally {
      await this.db.pool.query(
        "UPDATE payout_jobs SET lease_owner=null,lease_until=null WHERE id=$1 AND lease_owner=$2",
        [job.id, lease],
      );
    }
    return true;
  }
  async refundAfterReconciliation(id: string): Promise<void> {
    const job = await this.db.atomic(async (tx) => {
      const r = await tx.query(
        "SELECT p.*,o.mint,o.recipient,o.amount FROM payout_jobs p JOIN operations o USING(id) WHERE id=$1 FOR UPDATE OF p",
        [id],
      );
      const j = r.rows[0];
      if (!j) throw new Fault("not_found", "Unknown withdrawal.", 404);
      if (j.phase === "released" || j.phase === "refunded") return null;
      if (j.lease_until && new Date(j.lease_until).getTime() > Date.now())
        throw new Fault(
          "worker_busy",
          "A worker is still handling this withdrawal.",
          409,
        );
      await tx.query(
        "UPDATE payout_jobs SET phase='manual_review',lease_owner=$2,lease_until=now()+interval '60 seconds' WHERE id=$1",
        [id, this.owner],
      );
      return j;
    });
    if (!job) return;
    try {
      const request = {
        id: job.id,
        mint: job.mint,
        recipient: job.recipient,
        amount: job.amount,
        payoutId: job.payout_id,
      };
      const attempts = await this.db.pool.query(
        "SELECT max(last_valid_height)::text height FROM payout_attempts WHERE operation_id=$1",
        [id],
      );
      const maxHeight = Math.max(
        Number(attempts.rows[0].height ?? 0),
        Number(job.last_valid_height ?? 0),
      );
      if (
        job.signed_transaction &&
        (!maxHeight || !Number.isSafeInteger(maxHeight))
      )
        throw new Fault(
          "invalid_attempt",
          "Payout expiry evidence is missing. Manual review is required.",
          409,
        );
      // Pin the receipt lookup to a finalized bank AFTER every signed attempt
      // expired. Reading a receipt first could miss a payout that lands between
      // the two RPC calls, and a load-balanced RPC may otherwise serve old state.
      const head = await this.rail.finalizedHead();
      if (
        !Number.isSafeInteger(head.slot) ||
        !Number.isSafeInteger(head.blockHeight)
      )
        throw new Fault(
          "invalid_finality",
          "Finalized chain evidence is unavailable.",
          409,
        );
      const paid = await this.rail.payoutExists(request, head.slot);
      if (paid) {
        await this.ledger.settle(
          id,
          job.signature ?? `receipt:${job.payout_id.toString("hex")}`,
        );
        return;
      }
      if (maxHeight && head.blockHeight <= maxHeight)
        throw new Fault(
          "uncertain_payout",
          "A signed payout is still valid. It cannot be refunded.",
          409,
        );
      await this.db.pool.query(
        "UPDATE payout_jobs SET phase='reserved',signed_transaction=null,signature=null,last_valid_height=null WHERE id=$1 AND lease_owner=$2",
        [id, this.owner],
      );
      await this.ledger.refundUnsubmitted(id);
    } finally {
      await this.db.pool.query(
        "UPDATE payout_jobs SET lease_owner=null,lease_until=null WHERE id=$1 AND lease_owner=$2",
        [id, this.owner],
      );
    }
  }
}
