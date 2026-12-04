import { createHash } from "node:crypto";
import { verifyWallet } from "./auth.js";
import { digest, Fault } from "./domain.js";
import { signatureBytes } from "./encoding.js";
import {
  type LegacyPaymentImportDigests,
  type LegacyPaymentMigrationEvidence,
  type LegacyPaymentMigrationReview,
  legacyPaymentImportApprovalMessage,
  legacyPaymentMigrationPolicy,
  verifyLegacyPaymentImportEvidence,
  verifyLegacyPaymentMigration,
  verifyLegacyPaymentReceivingCustody,
} from "./legacy-payment-migration.js";
import type { LegacyReceivingCustodyEvidence } from "./legacy-receiving-custody.js";
import {
  type Snapshot, migrationReceiverSha256, snapshotMessage, summarizeMigrationSnapshotBalances,
  validateMigrationSnapshot, validateSource,
} from "./migration.js";

const format = "qubit-legacy-activation-import-v1";

export type LegacyActivationImportReference = Pick<LegacyPaymentImportDigests,
  "paymentSha256" | "inventorySha256" | "custodySha256"> & {
  format: typeof format;
  approvalSignature: string;
  transferSha256: string;
  receivingVault: LegacyReceivingCustodyEvidence;
};

export type LegacyActivationImportInput = LegacyPaymentMigrationEvidence | LegacyActivationImportReference;

type ResolvedImport = {
  imported: ReturnType<typeof verifyLegacyPaymentMigration>;
  opening: LegacyReceivingCustodyEvidence["opening"];
  approvalSignature?: string;
};

function verifiedApproval(approver: string, message: string, signature: string): string {
  if (typeof signature !== "string" || !verifyWallet(approver, message, signature))
    throw new Fault("invalid_approval", "The legacy custody approval signature is invalid.", 401);
  return signatureBytes(signature).toString("base64");
}

/** Verify historical evidence once before collecting time-limited activation observations. */
export function prepareLegacyActivationImportReference(
  snapshot: Snapshot, review: LegacyPaymentMigrationReview, evidence: LegacyPaymentMigrationEvidence, approvalSignature: string,
): LegacyActivationImportReference {
  const { imported, transferSha256 } = verifyLegacyPaymentImportEvidence(snapshot, review, evidence);
  return {
    format,
    approvalSignature: verifiedApproval(imported.policy.approver, imported.approvalMessage, approvalSignature),
    paymentSha256: imported.paymentSha256,
    inventorySha256: imported.inventorySha256,
    custodySha256: imported.custodySha256,
    transferSha256,
    receivingVault: evidence.receivingVault,
  };
}

/** Authenticate the original import approval and recheck the historical custody banks it commits to. */
export function resolveLegacyActivationImport(
  snapshot: Snapshot, review: LegacyPaymentMigrationReview, evidence: LegacyActivationImportInput,
): ResolvedImport {
  if (!evidence || typeof evidence !== "object")
    throw new Fault("invalid_activation_import", "Provide full import evidence or a signed activation import reference.");
  if (!("format" in evidence)) return {
    imported: verifyLegacyPaymentMigration(snapshot, review, evidence), opening: evidence.receivingVault.opening,
  };

  const { paymentSha256, inventorySha256, custodySha256, transferSha256, receivingVault } = evidence;
  if (evidence.format !== format || !receivingVault || ![paymentSha256, inventorySha256, custodySha256, transferSha256]
    .every((value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)))
    throw new Fault("invalid_activation_import", "Provide a valid signed activation import reference.");

  validateMigrationSnapshot(snapshot);
  validateSource(snapshot.source);
  const policy = legacyPaymentMigrationPolicy(review);
  if (snapshot.source.ledgerId !== policy.sourceLedgerId || snapshot.source.checkpoint !== policy.sourceCheckpoint ||
      migrationReceiverSha256(snapshot.receiver) !== policy.receiverManifestSha256)
    throw new Fault("activation_import_mismatch", "The snapshot differs from the reviewed import checkpoint or receiver.", 409);
  const { totals } = summarizeMigrationSnapshotBalances(snapshot);
  const liabilities = Array.from(totals, ([mint, atoms]) => ({ mint, closingAtoms: atoms.toString() }));
  const received = verifyLegacyPaymentReceivingCustody(review, liabilities, receivingVault);
  const proof = {
    paymentSha256, inventorySha256, custodySha256,
    receivingTransferSha256: digest([transferSha256, received.receivingCustodySha256]),
    snapshotSha256: createHash("sha256").update(snapshotMessage(snapshot)).digest("hex"),
  };
  const approvalMessage = legacyPaymentImportApprovalMessage(policy, proof);
  return {
    imported: { policy, ...proof, approvalMessage, mints: liabilities.map(({ mint, closingAtoms }) => ({ mint, atoms: closingAtoms })) },
    opening: receivingVault.opening,
    approvalSignature: verifiedApproval(policy.approver, approvalMessage, evidence.approvalSignature),
  };
}
