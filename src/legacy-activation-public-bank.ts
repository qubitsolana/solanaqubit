import { verifyWallet } from "./auth.js";
import { digest } from "./domain.js";
import { type LegacyCustodyTransferEvidence, verifyLegacyCustodyQuietInterval } from "./legacy-custody-transfer.js";
import {
  legacyPaymentMigrationPolicy,
  type LegacyPaymentMigrationReview,
  type verifyLegacyPaymentMigration,
} from "./legacy-payment-migration.js";
import {
  type LegacyReceivingCustodyEvidence,
  verifyLegacyReceivingCustody,
} from "./legacy-receiving-custody.js";

type VerifiedImport = ReturnType<typeof verifyLegacyPaymentMigration>;
type Bank = LegacyReceivingCustodyEvidence["closing"];
type Witnesses = LegacyReceivingCustodyEvidence["attestations"];

export type LegacyActivationPublicBinding = {
  review: LegacyPaymentMigrationReview;
  imported: VerifiedImport;
  opening: Bank;
};

export type LegacyActivationPublicEvidence = {
  closing: Bank;
  archives: LegacyCustodyTransferEvidence["archives"];
  custodyAttestations: Witnesses;
  freshnessAttestations: Witnesses;
  observedAtMs: number;
};

type Freshness = { notBeforeMs: number; nowMs: number; maxAgeMs: number };

function verifyBanks(binding: LegacyActivationPublicBinding, evidence: LegacyActivationPublicEvidence) {
  const { review, imported, opening } = binding;
  const { receiver } = review.source;
  if (JSON.stringify(imported.policy) !== JSON.stringify(legacyPaymentMigrationPolicy(review)) ||
      ![imported.snapshotSha256, imported.receivingTransferSha256].every((x) => /^[a-f0-9]{64}$/.test(x)))
    throw new Error("The activation bank must extend the exact reviewed receiving import.");
  const through = evidence.closing.tip;
  const quiet = verifyLegacyCustodyQuietInterval(review.payment, receiver, review.transfer.through, through, evidence.archives);
  const held = verifyLegacyReceivingCustody({
    payment: review.payment, receiver, through, custodyReview: review.custody,
    liabilities: imported.mints.map(({ mint, atoms }) => ({ mint, closingAtoms: atoms })),
    vaultReview: review.receivingVault, sourceProgramReview: review.sourceProgram,
  }, { opening, closing: evidence.closing, attestations: evidence.custodyAttestations });
  if (!Number.isSafeInteger(evidence.observedAtMs) || evidence.observedAtMs <= 0)
    throw new Error("Supply the public observation timestamp in milliseconds.");
  const publicBankSha256 = digest({
    migrationId: imported.snapshotSha256,
    receiver: receiver.ledgerId,
    transferSha256: imported.receivingTransferSha256,
    through: [through.slot, through.blockhash],
    quiet,
    custody: held.receivingCustodySha256,
    observedAtMs: evidence.observedAtMs,
  });
  return { publicBankSha256, observedAtMs: evidence.observedAtMs, through };
}

function observationMessage(publicBankSha256: string, observer: string) {
  return "Solana Qubit paused receiver activation observation v1\n" + JSON.stringify({ observer, publicBankSha256 });
}

export function legacyActivationPublicObservationMessage(
  binding: LegacyActivationPublicBinding, evidence: LegacyActivationPublicEvidence, observer: string,
): string {
  const verified = verifyBanks(binding, evidence);
  return observationMessage(verified.publicBankSha256, observer);
}

export function verifyLegacyActivationPublicBank(
  binding: LegacyActivationPublicBinding, evidence: LegacyActivationPublicEvidence, freshness: Freshness,
) {
  const { notBeforeMs, nowMs, maxAgeMs } = freshness;
  if (![notBeforeMs, nowMs, maxAgeMs, evidence.observedAtMs].every(Number.isSafeInteger) ||
      notBeforeMs <= 0 || maxAgeMs <= 0 || evidence.observedAtMs < notBeforeMs ||
      evidence.observedAtMs > nowMs || nowMs - evidence.observedAtMs > maxAgeMs)
    throw new Error("The finalized public activation observation is outside its trusted freshness window.");
  const verified = verifyBanks(binding, evidence);
  const { observers } = binding.review.custody;
  if (!Array.isArray(evidence.freshnessAttestations) || evidence.freshnessAttestations.length !== observers.length)
    throw new Error("Supply both reviewed public activation attestations.");
  for (const { name, signer } of observers) {
    const signed = evidence.freshnessAttestations.find((entry) => entry?.observer === name);
    if (!signed || !verifyWallet(signer, observationMessage(verified.publicBankSha256, name), signed.signature))
      throw new Error("The public activation observation is missing a valid freshness signature.");
  }
  return verified;
}
