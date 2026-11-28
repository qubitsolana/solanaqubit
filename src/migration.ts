import { createHash } from "node:crypto";
import { Database } from "./database.js";
import { Ledger } from "./ledger.js";
import { Fault, amount, wallet } from "./domain.js";
import { verifyWallet } from "./auth.js";

export type Snapshot = {
  format: "zer0-snapshot-v1";
  source: string;
  createdAt: string;
  pendingWithdrawals: 0;
  balances: { owner: string; mint: string; available: string }[];
};
export function snapshotMessage(snapshot: Snapshot): string {
  const rows = [...snapshot.balances].sort((a, b) =>
    `${a.mint}:${a.owner}` < `${b.mint}:${b.owner}`
      ? -1
      : `${a.mint}:${a.owner}` > `${b.mint}:${b.owner}`
        ? 1
        : 0,
  );
  return (
    "Solana zer0 migration approval\n" +
    JSON.stringify({
      format: snapshot.format,
      source: snapshot.source,
      createdAt: snapshot.createdAt,
      pendingWithdrawals: snapshot.pendingWithdrawals,
      balances: rows.map((x) => ({
        owner: x.owner,
        mint: x.mint,
        available: x.available,
      })),
    })
  );
}
export async function exportFrozen(
  db: Database,
  source: string,
): Promise<Snapshot> {
  return db.atomic(async (tx) => {
    const mode = (
      await tx.query(
        "SELECT mode FROM deployment_state WHERE singleton FOR UPDATE",
      )
    ).rows[0]?.mode;
    if (mode !== "frozen")
      throw new Fault(
        "migration_not_frozen",
        "Freeze writes before exporting.",
        409,
      );
    const pending = (
      await tx.query(
        "SELECT count(*)::int n FROM payout_jobs WHERE phase NOT IN ('released','refunded')",
      )
    ).rows[0].n;
    const rows = await tx.query(
      "SELECT owner,mint,available,reserved FROM balances ORDER BY mint,owner",
    );
    if (pending || rows.rows.some((r) => r.reserved !== "0"))
      throw new Fault(
        "pending_payouts",
        "Resolve every outstanding payout before migration.",
        409,
      );
    return {
      format: "zer0-snapshot-v1",
      source,
      createdAt: new Date().toISOString(),
      pendingWithdrawals: 0,
      balances: rows.rows
        .filter((r) => r.available !== "0")
        .map(({ owner, mint, available }) => ({ owner, mint, available })),
    };
  });
}
export async function importApproved(
  ledger: Ledger,
  snapshot: Snapshot,
  signature: string,
  approver: string,
  backing: (mint: string) => Promise<string>,
): Promise<string> {
  wallet(approver);
  if (
    snapshot.format !== "zer0-snapshot-v1" ||
    snapshot.pendingWithdrawals !== 0 ||
    !Array.isArray(snapshot.balances) ||
    snapshot.balances.length > 100000 ||
    !snapshot.source ||
    !Number.isFinite(Date.parse(snapshot.createdAt))
  )
    throw new Fault("invalid_snapshot", "Invalid migration snapshot.");
  const message = snapshotMessage(snapshot);
  if (!verifyWallet(approver, message, signature))
    throw new Fault(
      "invalid_approval",
      "The migration approval signature is invalid.",
      401,
    );
  const id = createHash("sha256").update(message).digest("hex");
  const totals = new Map<string, bigint>(),
    seen = new Set<string>();
  for (const row of snapshot.balances) {
    wallet(row.owner);
    const n = amount(row.available);
    const key = `${row.mint}:${row.owner}`;
    if (seen.has(key))
      throw new Fault(
        "duplicate_balance",
        "Duplicate wallet/asset in snapshot.",
      );
    seen.add(key);
    totals.set(row.mint, (totals.get(row.mint) ?? 0n) + n);
  }
  // Actual new-vault custody must already equal the complete approved liabilities.
  // This function never moves funds and never enables public writes.
  for (const [mint, total] of totals)
    if (BigInt(await backing(mint)) !== total)
      throw new Fault(
        "backing_mismatch",
        "New-vault custody does not match the snapshot.",
        409,
      );
  await ledger.db.atomic(async (tx) => {
    const state = (
      await tx.query(
        "SELECT * FROM deployment_state WHERE singleton FOR UPDATE",
      )
    ).rows[0];
    if (state.migration_id === id) return;
    if (state.mode !== "isolated" || state.migration_id)
      throw new Fault(
        "migration_state",
        "Import requires an unused isolated ledger.",
        409,
      );
    if (
      (await tx.query("SELECT count(*)::int n FROM operations")).rows[0].n !== 0
    )
      throw new Fault(
        "ledger_not_empty",
        "Import requires an empty ledger.",
        409,
      );
    for (let i = 0; i < snapshot.balances.length; i++) {
      const row = snapshot.balances[i]!;
      await ledger.deposit(
        {
          id: `migration:${id}:${i}`,
          owner: row.owner,
          recipient: row.owner,
          mint: row.mint,
          amount: row.available,
        },
        `migration:${id}:${i}`,
        tx,
      );
    }
    await tx.query(
      "UPDATE deployment_state SET mode='frozen',migration_id=$1 WHERE singleton",
      [id],
    );
  });
  return id;
}
