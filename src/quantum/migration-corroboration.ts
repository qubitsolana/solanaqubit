import { isDeepStrictEqual } from "node:util";
import { FinalizedMigrationAttemptFailed, type MigrationTransactionCustody } from "./migration-transaction-custody.js";

function rpcOrigin(connection: object): string | undefined {
  const endpoint = "rpcEndpoint" in connection ? connection.rpcEndpoint : undefined;
  return typeof endpoint === "string" ? new URL(endpoint).origin : undefined;
}

export function requireIndependentMigrationWitness<T extends object>(primary: T, witness?: T): T {
  const primaryOrigin = rpcOrigin(primary);
  if (!witness || witness === primary || (primaryOrigin !== undefined && rpcOrigin(witness) === primaryOrigin))
    throw new Error("An independent finalized RPC witness is required for this rehearsal.");
  return witness;
}

/** Compare custody evidence that each endpoint verified independently. */
export async function corroborateMigrationTransaction(
  primary: Promise<MigrationTransactionCustody | null>,
  witness: Promise<MigrationTransactionCustody | null>,
): Promise<{ transaction: MigrationTransactionCustody; corroboratedSlot: number } | null> {
  const [first, second] = await Promise.allSettled([primary, witness]);
  for (const observation of [first, second]) {
    if (observation.status === "rejected" && !(observation.reason instanceof FinalizedMigrationAttemptFailed))
      throw observation.reason;
  }
  if (first.status === "rejected" && second.status === "rejected") throw first.reason;

  const primaryProof = first.status === "fulfilled" ? first.value : null;
  const witnessProof = second.status === "fulfilled" ? second.value : null;
  if (!primaryProof && !witnessProof) return null;
  if (!primaryProof || !witnessProof)
    throw new Error("The RPCs did not corroborate the finalized migration transaction.");

  const { receiptSlot: primarySlot, ...primaryEvidence } = primaryProof;
  const { receiptSlot: witnessSlot, ...witnessEvidence } = witnessProof;
  if (!isDeepStrictEqual(primaryEvidence, witnessEvidence))
    throw new Error("The RPCs disagree on finalized migration transaction evidence.");

  return {
    transaction: { ...primaryEvidence, receiptSlot: Math.min(primarySlot, witnessSlot) },
    corroboratedSlot: Math.max(primarySlot, witnessSlot),
  };
}
