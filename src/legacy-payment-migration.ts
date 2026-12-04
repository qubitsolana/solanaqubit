import { createHash } from "node:crypto";
import { digest, wallet } from "./domain.js";
import {
  type LegacyCustodyTransferEvidence,
  type LegacyCustodyTransferReview,
  verifyLegacyCustodyTransfer,
} from "./legacy-custody-transfer.js";
import {
  type LegacyEscrowCustodyEvidence,
  type LegacyEscrowCustodyReview,
  reconcileLegacyEscrowCustody,
} from "./legacy-escrow-custody.js";
import {
  type LegacyReceivingCustodyBinding,
  type LegacyReceivingCustodyEvidence,
  verifyLegacyReceivingCustody,
} from "./legacy-receiving-custody.js";
import {
  type LegacySourceBalanceEvidence,
  type LegacySourceBalanceReview,
  reconcileLegacySourceBalances,
} from "./legacy-source-balance.js";
import {
  type LegacyWithdrawalCutoverEvidence,
  type LegacyWithdrawalCutoverReview,
  verifyLegacyWithdrawalCutover,
} from "./legacy-withdrawal-cutover.js";
import {
  migrationReceiverSha256,
  type Snapshot,
  snapshotMessage,
  validateSource,
} from "./migration.js";

export type LegacyPaymentMigrationReview = {
  approver: string;
  payment: LegacyWithdrawalCutoverReview;
  source: LegacySourceBalanceReview;
  custody: LegacyEscrowCustodyReview;
  transfer: LegacyCustodyTransferReview;
  receivingVault: LegacyReceivingCustodyBinding["vaultReview"];
  sourceProgram: LegacyReceivingCustodyBinding["sourceProgramReview"];
};

export type LegacyPaymentMigrationEvidence = {
  payment: LegacyWithdrawalCutoverEvidence;
  source: LegacySourceBalanceEvidence;
  custody: LegacyEscrowCustodyEvidence;
  transfer: LegacyCustodyTransferEvidence;
  receivingVault: LegacyReceivingCustodyEvidence;
};

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, entry]) => [key, sortedKeys(entry)]));
}

export function legacyPaymentMigrationPolicy(review: LegacyPaymentMigrationReview) {
  const { source, receiver } = review.source;
  const receiverManifestSha256 = migrationReceiverSha256(receiver);
  validateSource(source);
  if (source.ledgerId === receiver.ledgerId)
    throw new Error("Use a separate receiving ledger for the legacy payment import.");
  return {
    receivingLedgerId: receiver.ledgerId,
    sourceLedgerId: source.ledgerId,
    sourceCheckpoint: source.checkpoint,
    receiverManifestSha256,
    sourceReviewSha256: digest(sortedKeys({ payment: review.payment, source: review.source })),
    custodyReviewSha256: digest(sortedKeys({
      custody: review.custody, transfer: review.transfer, receivingVault: review.receivingVault,
      sourceProgram: review.sourceProgram,
    })),
    approver: wallet(review.approver),
  };
}

export type LegacyPaymentImportDigests = {
  paymentSha256: string;
  inventorySha256: string;
  custodySha256: string;
  receivingTransferSha256: string;
  snapshotSha256: string;
};

export function legacyPaymentImportApprovalMessage(
  policy: ReturnType<typeof legacyPaymentMigrationPolicy>,
  { paymentSha256, inventorySha256, custodySha256, receivingTransferSha256, snapshotSha256 }: LegacyPaymentImportDigests,
): string {
  return "Solana Qubit legacy receiving payment migration v1\n" + JSON.stringify({
    policy, paymentSha256, inventorySha256, custodySha256, receivingTransferSha256, snapshotSha256,
  });
}

export function verifyLegacyEscrowMigration(
  snapshot: Snapshot,
  review: LegacyPaymentMigrationReview,
  evidence: Omit<LegacyPaymentMigrationEvidence, "receivingVault">,
) {
  const policy = legacyPaymentMigrationPolicy(review);
  const cutoff = verifyLegacyWithdrawalCutover(review.payment, evidence.payment, { alignCustodyWindow: true });
  const inventory = reconcileLegacySourceBalances(review.payment, review.source, evidence.source, snapshot);
  const custody = reconcileLegacyEscrowCustody(review.payment, cutoff, inventory, review.custody, evidence.custody);
  const transfer = verifyLegacyCustodyTransfer(review.payment, review.source.receiver, custody,
    review.transfer, evidence.transfer);
  return { policy, cutoff, inventory, custody, transfer };
}

export function assertSharedLegacyEscrowCutoffBank(
  escrowClosing: LegacyEscrowCustodyEvidence["closing"],
  receivingOpening: LegacyReceivingCustodyEvidence["opening"],
): void {
  if (escrowClosing.genesisHash !== receivingOpening.genesisHash ||
      escrowClosing.tip.slot !== receivingOpening.tip.slot ||
      escrowClosing.tip.blockhash !== receivingOpening.tip.blockhash)
    throw new Error("The paired custody observations disagree on the exact escrow cutoff bank.");
  const opening = new Map(receivingOpening.accounts.map((account) => [account.address, account]));
  for (const row of escrowClosing.accounts) {
    const common = opening.get(row.address);
    if (!common || common.owner !== row.owner || common.lamports !== row.lamports ||
        common.executable !== row.executable || common.data !== row.data)
      throw new Error("The paired custody observations disagree on the exact escrow cutoff bank.");
  }
}

export function verifyLegacyPaymentReceivingCustody(
  review: LegacyPaymentMigrationReview,
  liabilities: LegacyReceivingCustodyBinding["liabilities"],
  evidence: LegacyReceivingCustodyEvidence,
) {
  return verifyLegacyReceivingCustody({
    payment: review.payment,
    receiver: review.source.receiver,
    through: review.transfer.through,
    custodyReview: review.custody,
    liabilities,
    vaultReview: review.receivingVault,
    sourceProgramReview: review.sourceProgram,
  }, evidence);
}

export function verifyLegacyPaymentImportEvidence(
  snapshot: Snapshot,
  review: LegacyPaymentMigrationReview,
  evidence: LegacyPaymentMigrationEvidence,
) {
  const { policy, cutoff, inventory, custody, transfer } = verifyLegacyEscrowMigration(snapshot, review, evidence);
  assertSharedLegacyEscrowCutoffBank(evidence.custody.closing, evidence.receivingVault.opening);
  const received = verifyLegacyPaymentReceivingCustody(review, custody.mints, evidence.receivingVault);
  const proof = {
    paymentSha256: cutoff.evidenceSha256,
    inventorySha256: inventory.inventorySha256,
    custodySha256: custody.custodySha256,
    receivingTransferSha256: digest([transfer.transferSha256, received.receivingCustodySha256]),
    snapshotSha256: createHash("sha256").update(snapshotMessage(snapshot)).digest("hex"),
  };
  const imported = {
    policy,
    ...proof,
    approvalMessage: legacyPaymentImportApprovalMessage(policy, proof),
    mints: custody.mints.map(({ mint, closingAtoms }) => ({ mint, atoms: closingAtoms })),
  };
  return { imported, transferSha256: transfer.transferSha256 };
}

export function verifyLegacyPaymentMigration(
  snapshot: Snapshot,
  review: LegacyPaymentMigrationReview,
  evidence: LegacyPaymentMigrationEvidence,
) {
  return verifyLegacyPaymentImportEvidence(snapshot, review, evidence).imported;
}
