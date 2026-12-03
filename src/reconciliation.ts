import type { Ledger } from "./ledger.js";

export async function reconcileCustody(
  ledger: Ledger,
  custody: (mint: string) => Promise<string>,
): Promise<boolean> {
  const audit = await ledger.audit();
  for (const row of audit) {
    if (!row.balanced) return false;
    // Unsolicited transfers are surplus, not customer credit. They must not
    // let a third party disable all writes by sending dust into the vault.
    if (BigInt(await custody(row.mint)) < BigInt(row.backing)) return false;
  }
  return true;
}
