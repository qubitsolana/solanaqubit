import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Database, type Tx } from "./database.js";
import {
  amount,
  balanced,
  digest,
  Fault,
  identifier,
  wallet,
  type Command,
  type Entry,
  type Operation,
} from "./domain.js";

// A freeze takes an exclusive lock on this row. Money writes and deposit
// admission hold a shared lock through commit so they cannot cross that fence.
export async function lockLedgerMode(tx: Tx): Promise<string | undefined> {
  const state = await tx.query(
    "SELECT mode FROM deployment_state WHERE singleton FOR SHARE",
  );
  return state.rows[0]?.mode;
}

function view(row: Record<string, any>): Operation {
  return {
    id: row.id,
    type: row.kind,
    mint: row.mint,
    signature: row.wire_signature ?? row.id,
    owner: row.owner,
    recipient: row.recipient,
    amountAtoms: row.amount,
    status: row.state,
    createdAt: new Date(row.created_at).toISOString(),
    settlementSignature: row.settlement_signature,
    error: row.reason,
  };
}

function operationFingerprint(kind: string, command: Command): string {
  return digest([
    kind, command.mint, command.owner, command.recipient, command.amount, command.fee ?? "0",
  ]);
}

function depositEntries(command: Command): Entry[] {
  return [
    { owner: command.recipient, bucket: "available", delta: command.amount },
    { owner: "@vault", bucket: "custody", delta: `-${command.amount}` },
  ];
}

export async function assertRecordedDeposit(tx: Tx, command: Command, receipt: string): Promise<void> {
  const operation = await tx.query(
    `SELECT 1 FROM operations
      WHERE id=$1 AND kind='deposit' AND mint=$2 AND owner=$3 AND recipient=$4 AND amount=$5
        AND fee=$6 AND source_receipt=$7 AND fingerprint=$8 AND state='credited'`,
    [command.id, command.mint, command.owner, command.recipient, command.amount,
      command.fee ?? "0", receipt, operationFingerprint("deposit", command)],
  );
  if (!operation.rowCount)
    throw new Error("The recorded successor operation does not match the migration credit.");
  const { rows: [event] } = await tx.query<{
    operation_id: string; event_type: string; entries: unknown;
  }>(
    "SELECT operation_id,event_type,entries FROM journal WHERE event_id=$1",
    [`${command.id}:credit`],
  );
  if (event?.operation_id !== command.id || event.event_type !== "credit" ||
      !isDeepStrictEqual(event.entries, depositEntries(command)))
    throw new Error("The recorded successor journal does not match the migration credit.");
}

export class Ledger {
  constructor(
    readonly db: Database,
    readonly treasury: string,
    readonly validateIdentity: (value: unknown) => string = wallet,
  ) {
    validateIdentity(treasury);
  }
  async addAsset(
    mint: string,
    symbol: string,
    decimals: number,
  ): Promise<void> {
    await this.db.pool.query(
      "INSERT INTO assets(mint,symbol,decimals) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [mint, symbol, decimals],
    );
    const current = (
      await this.db.pool.query(
        "SELECT symbol,decimals FROM assets WHERE mint=$1",
        [mint],
      )
    ).rows[0];
    if (current.symbol !== symbol || current.decimals !== decimals)
      throw new Error("Asset metadata changed");
  }
  private async enter(
    tx: Tx,
    c: Command,
    kind: string,
  ): Promise<Operation | null> {
    identifier(c.id);
    this.validateIdentity(c.owner);
    this.validateIdentity(c.recipient);
    amount(c.amount);
    if (kind !== "withdraw" && c.fee && c.fee !== "0")
      throw new Fault("invalid_fee", "Only withdrawals may charge a fee.");
    const mode = await lockLedgerMode(tx);
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
      c.id,
    ]);
    const existing = await tx.query("SELECT * FROM operations WHERE id=$1", [
      c.id,
    ]);
    const fingerprint = operationFingerprint(kind, c);
    if (existing.rowCount) {
      if (existing.rows[0].fingerprint !== fingerprint)
        throw new Fault(
          "idempotency_conflict",
          "This identifier was already used for different data.",
          409,
        );
      return view(existing.rows[0]);
    }
    if (!mode || mode === "frozen")
      throw new Fault("frozen", "This ledger is frozen for migration.", 503);
    const asset = await tx.query(
      "SELECT mint FROM assets WHERE mint=$1 FOR UPDATE",
      [c.mint],
    );
    if (!asset.rowCount)
      throw new Fault("unsupported_asset", "This asset is not enabled.");
    for (const owner of [
      ...new Set([c.owner, c.recipient, this.treasury]),
    ].sort()) {
      await tx.query(
        "INSERT INTO balances(mint,owner) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [c.mint, owner],
      );
      await tx.query(
        "SELECT owner FROM balances WHERE mint=$1 AND owner=$2 FOR UPDATE",
        [c.mint, owner],
      );
    }
    await tx.query(
      "INSERT INTO operations(id,fingerprint,kind,mint,owner,recipient,amount,fee,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [
        c.id,
        fingerprint,
        kind,
        c.mint,
        c.owner,
        c.recipient,
        c.amount,
        c.fee ?? "0",
        "pending",
      ],
    );
    return null;
  }
  private async journal(
    tx: Tx,
    id: string,
    event: string,
    entries: Entry[],
  ): Promise<void> {
    balanced(entries);
    await tx.query(
      "INSERT INTO journal(event_id,operation_id,event_type,entries) VALUES($1,$2,$3,$4)",
      [`${id}:${event}`, id, event, JSON.stringify(entries)],
    );
  }
  private async fetch(tx: Tx, id: string): Promise<Operation> {
    return view(
      (await tx.query("SELECT * FROM operations WHERE id=$1", [id])).rows[0],
    );
  }
  async matchingOperation(
    tx: Tx,
    command: Command,
    type: "send" | "withdraw",
  ): Promise<Omit<Operation, "signature" | "settlementSignature"> | null> {
    const { rows: [row] } = await tx.query(
      `SELECT * FROM operations
        WHERE id=$1 AND kind=$2 AND mint=$3 AND owner=$4 AND recipient=$5 AND amount=$6 AND fee=$7`,
      [command.id, type, command.mint, command.owner, command.recipient, command.amount, command.fee ?? "0"],
    );
    if (!row) return null;
    const { signature: _signature, settlementSignature: _settlementSignature, ...operation } = view(row);
    return operation;
  }
  async deposit(
    c: Command,
    receipt: string,
    existingTx?: Tx,
  ): Promise<Operation> {
    // Only the finality observer calls this method; no HTTP credit endpoint exists.
    const work = async (tx: Tx) => {
      const previous = await this.enter(tx, c, "deposit");
      if (previous) return previous;
      await tx.query("UPDATE assets SET backing=backing+$2 WHERE mint=$1", [
        c.mint,
        c.amount,
      ]);
      await tx.query(
        "UPDATE balances SET available=available+$3 WHERE mint=$1 AND owner=$2",
        [c.mint, c.recipient, c.amount],
      );
      await tx.query(
        "UPDATE operations SET state='credited',source_receipt=$2 WHERE id=$1",
        [c.id, receipt],
      );
      await tx.query(
        "UPDATE operations SET wire_signature=(SELECT signature FROM pending_deposits WHERE receipt=$2) WHERE id=$1",
        [c.id, receipt],
      );
      await this.journal(tx, c.id, "credit", depositEntries(c));
      return this.fetch(tx, c.id);
    };
    return existingTx ? work(existingTx) : this.db.atomic(work);
  }
  async transfer(c: Command, tx?: Tx): Promise<Operation> {
    if (c.owner === c.recipient)
      throw new Fault("same_wallet", "Choose a different recipient wallet.");
    const work = async (q: Tx) => {
      const previous = await this.enter(q, c, "send");
      if (previous) return previous;
      const debit = await q.query(
        "UPDATE balances SET available=available-$3 WHERE mint=$1 AND owner=$2 AND available >= $3",
        [c.mint, c.owner, c.amount],
      );
      if (!debit.rowCount)
        throw new Fault("insufficient_funds", "Insufficient private balance.");
      await q.query(
        "UPDATE balances SET available=available+$3 WHERE mint=$1 AND owner=$2",
        [c.mint, c.recipient, c.amount],
      );
      await q.query("UPDATE operations SET state='confirmed' WHERE id=$1", [
        c.id,
      ]);
      await this.journal(q, c.id, "transfer", [
        { owner: c.owner, bucket: "available", delta: `-${c.amount}` },
        { owner: c.recipient, bucket: "available", delta: c.amount },
      ]);
      return this.fetch(q, c.id);
    };
    return tx ? work(tx) : this.db.atomic(work);
  }
  async withdraw(c: Command, tx?: Tx): Promise<Operation> {
    const fee = BigInt(c.fee ?? "0");
    if (fee < 0n || fee + amount(c.amount) > 18446744073709551615n)
      throw new Fault("invalid_fee", "Invalid withdrawal fee.");
    const total = (amount(c.amount) + fee).toString();
    const work = async (q: Tx) => {
      const previous = await this.enter(q, c, "withdraw");
      if (previous) return previous;
      const debit = await q.query(
        "UPDATE balances SET available=available-$3,reserved=reserved+$3 WHERE mint=$1 AND owner=$2 AND available >= $3",
        [c.mint, c.owner, total],
      );
      if (!debit.rowCount)
        throw new Fault(
          "insufficient_funds",
          "Insufficient private balance including the fee.",
        );
      await q.query("INSERT INTO payout_jobs(id,payout_id) VALUES($1,$2)", [
        c.id,
        createHash("sha256").update(`solana0:payout:v1:${c.id}`).digest(),
      ]);
      await this.journal(q, c.id, "reserve", [
        { owner: c.owner, bucket: "available", delta: `-${total}` },
        { owner: c.owner, bucket: "reserved", delta: total },
      ]);
      return this.fetch(q, c.id);
    };
    return tx ? work(tx) : this.db.atomic(work);
  }
  async settle(id: string, signature: string): Promise<Operation> {
    return this.db.atomic(async (tx) => {
      const r = await tx.query(
        "SELECT * FROM operations WHERE id=$1 FOR UPDATE",
        [id],
      );
      const o = r.rows[0];
      if (!o || o.kind !== "withdraw")
        throw new Fault("not_found", "Unknown withdrawal.", 404);
      if (o.state === "released") {
        if (o.settlement_signature !== signature)
          throw new Fault("settlement_conflict", "Settlement mismatch.", 409);
        return view(o);
      }
      if (o.state === "refunded")
        throw new Fault(
          "settlement_conflict",
          "A refunded withdrawal cannot settle.",
          409,
        );
      await tx.query("SELECT mint FROM assets WHERE mint=$1 FOR UPDATE", [
        o.mint,
      ]);
      const total = (BigInt(o.amount) + BigInt(o.fee)).toString();
      const b = await tx.query(
        "UPDATE balances SET reserved=reserved-$3 WHERE mint=$1 AND owner=$2 AND reserved >= $3",
        [o.mint, o.owner, total],
      );
      if (!b.rowCount) throw new Error("Reservation invariant violated");
      await tx.query(
        "UPDATE balances SET available=available+$3 WHERE mint=$1 AND owner=$2",
        [o.mint, this.treasury, o.fee],
      );
      await tx.query("UPDATE assets SET backing=backing-$2 WHERE mint=$1", [
        o.mint,
        o.amount,
      ]);
      await tx.query(
        "UPDATE operations SET state='released',settlement_signature=$2,reason=null,updated_at=now() WHERE id=$1",
        [id, signature],
      );
      await tx.query(
        "UPDATE payout_jobs SET phase='released',lease_owner=null,lease_until=null,updated_at=now() WHERE id=$1",
        [id],
      );
      await this.journal(tx, id, "settle", [
        { owner: o.owner, bucket: "reserved", delta: `-${total}` },
        { owner: this.treasury, bucket: "available", delta: o.fee },
        { owner: "@vault", bucket: "custody", delta: o.amount },
      ]);
      return this.fetch(tx, id);
    });
  }
  async refundUnsubmitted(id: string, reason?: string): Promise<Operation> {
    return this.db.atomic(async (tx) => {
      const r = await tx.query(
        "SELECT o.*,p.phase,p.signed_transaction FROM operations o JOIN payout_jobs p USING(id) WHERE id=$1 FOR UPDATE",
        [id],
      );
      const o = r.rows[0];
      if (!o) throw new Fault("not_found", "Unknown withdrawal.", 404);
      if (o.state === "refunded") return view(o);
      if (o.phase !== "reserved" || o.signed_transaction)
        throw new Fault(
          "uncertain_payout",
          "A potentially submitted payout must be reconciled, not refunded.",
          409,
        );
      const total = (BigInt(o.amount) + BigInt(o.fee)).toString();
      await tx.query(
        "UPDATE balances SET available=available+$3,reserved=reserved-$3 WHERE mint=$1 AND owner=$2",
        [o.mint, o.owner, total],
      );
      await tx.query(
        "UPDATE operations SET state='refunded',reason=COALESCE($2,reason),updated_at=now() WHERE id=$1",
        [id, reason ?? null],
      );
      await tx.query(
        "UPDATE payout_jobs SET phase='refunded',lease_owner=null,lease_until=null WHERE id=$1",
        [id],
      );
      await this.journal(tx, id, "refund", [
        { owner: o.owner, bucket: "reserved", delta: `-${total}` },
        { owner: o.owner, bucket: "available", delta: total },
      ]);
      return this.fetch(tx, id);
    });
  }
  async balance(
    owner: string,
    mint: string,
    tx?: Tx,
  ): Promise<{ privateAtoms: string; reservedAtoms: string }> {
    const r = await (tx ?? this.db.pool).query(
      "SELECT available,reserved FROM balances WHERE owner=$1 AND mint=$2",
      [owner, mint],
    );
    return {
      privateAtoms: r.rows[0]?.available ?? "0",
      reservedAtoms: r.rows[0]?.reserved ?? "0",
    };
  }
  async operations(owner: string, tx?: Tx): Promise<Operation[]> {
    // A single snapshot keeps deposits visible while they move to the ledger.
    const { rows } = await (tx ?? this.db.pool).query(
      `SELECT * FROM (
        (SELECT id, kind, mint, wire_signature, owner, recipient, amount, state, created_at,
                settlement_signature, reason, 0 AS activity_group
           FROM operations
          WHERE owner=$1 OR (kind='send' AND recipient=$1)
          ORDER BY created_at DESC LIMIT 50)
        UNION ALL
        (SELECT 'deposit:' || p.receipt, 'deposit', p.mint, p.signature, p.owner, p.owner, p.amount,
                CASE WHEN p.state='expired' THEN 'failed' ELSE p.state END, p.created_at,
                NULL, p.reason, 1
           FROM pending_deposits p
          WHERE p.owner=$1
            AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.source_receipt=p.receipt)
          ORDER BY p.created_at DESC LIMIT 50)
      ) AS activity
      ORDER BY date_trunc('milliseconds', created_at) DESC, activity_group, created_at DESC
      LIMIT 50`,
      [owner],
    );
    return rows.map(view);
  }
  async audit(): Promise<
    { mint: string; backing: string; liabilities: string; balanced: boolean }[]
  > {
    const r = await this.db.pool.query(
      "SELECT a.mint,a.backing,COALESCE(sum(b.available+b.reserved),0)::text liabilities FROM assets a LEFT JOIN balances b USING(mint) GROUP BY a.mint",
    );
    return r.rows.map((row) => ({
      ...row,
      balanced: row.backing === row.liabilities,
    }));
  }
}
