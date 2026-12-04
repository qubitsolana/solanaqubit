import { verifyWallet } from "./auth.js";
import { amount, digest, wallet } from "./domain.js";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import { address, validSlot } from "./legacy-mint-gate.js";
import {
  legacyPaymentMigrationPolicy,
  type LegacyPaymentMigrationReview,
  type verifyLegacyPaymentMigration,
} from "./legacy-payment-migration.js";

type VerifiedImport = ReturnType<typeof verifyLegacyPaymentMigration>;

export type LegacyActivationSourceFenceBinding = {
  review: LegacyPaymentMigrationReview;
  imported: Pick<VerifiedImport, "policy" | "snapshotSha256" | "inventorySha256" | "receivingTransferSha256">;
};

export type LegacyActivationSourceFenceObservation = {
  sourceLedgerId: string;
  sourceCheckpoint: string;
  deploymentId: string;
  sourceReleaseSha256: string;
  genesisHash: string;
  writerEpoch: string;
  tip: LegacyBlockAnchor;
  inventorySha256: string;
  observedAtMs: number;
  mutationsRevoked: boolean;
  ingressStopped: boolean;
  priorWritersTerminated: boolean;
  inFlightClaims: number;
  inFlightPayouts: number;
};

export type LegacyActivationSourceFenceEvidence = {
  observation: LegacyActivationSourceFenceObservation;
  attestations: readonly { observer: string; signature: string }[];
};

export type LegacyActivationSourceFenceFreshness = {
  notBeforeMs: number;
  nowMs: number;
  maxAgeMs: number;
};

const sha256 = /^[a-f0-9]{64}$/;
const deploymentId = /^[a-f0-9]{32}$/;
const observerName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const validMilliseconds = (value: number) => Number.isSafeInteger(value) && value >= 0;

function sourceFenceStatement(
  binding: LegacyActivationSourceFenceBinding,
  observation: LegacyActivationSourceFenceObservation,
) {
  const { review, imported } = binding;
  const policy = legacyPaymentMigrationPolicy(review);
  if (!imported?.policy || Object.entries(policy).some(([key, value]) =>
    imported.policy[key as keyof typeof policy] !== value) ||
      ![imported.snapshotSha256, imported.inventorySha256, imported.receivingTransferSha256]
        .every((value) => typeof value === "string" && sha256.test(value)))
    throw new Error("Pin the source fence to the verified receiving import and its exact review.");

  const { genesisHash, upper: tip } = review.payment.channelArchive;
  const { sourceReleaseSha256, writerEpoch } = review.source;
  if (typeof review.source.deploymentId !== "string" || !deploymentId.test(review.source.deploymentId) ||
      typeof sourceReleaseSha256 !== "string" || !sha256.test(sourceReleaseSha256) || !validSlot(tip?.slot))
    throw new Error("Pin the imported source deployment, release and committed tip.");
  amount(writerEpoch);
  address(genesisHash);
  address(tip.blockhash);

  const fence = {
    sourceLedgerId: policy.sourceLedgerId,
    sourceCheckpoint: policy.sourceCheckpoint,
    deploymentId: review.source.deploymentId,
    sourceReleaseSha256,
    genesisHash,
    writerEpoch,
    inventorySha256: imported.inventorySha256,
  };
  if (!observation || Object.entries(fence).some(([key, value]) =>
    observation[key as keyof typeof fence] !== value) ||
      observation.tip?.slot !== tip.slot || observation.tip?.blockhash !== tip.blockhash)
    throw new Error("The source observation differs from the imported fence, committed tip or frozen inventory.");

  const { observedAtMs, mutationsRevoked, ingressStopped, priorWritersTerminated, inFlightClaims, inFlightPayouts } = observation;
  if (!validMilliseconds(observedAtMs))
    throw new Error("Supply the source fence observation time in Unix milliseconds.");
  if (mutationsRevoked !== true || ingressStopped !== true || priorWritersTerminated !== true ||
      inFlightClaims !== 0 || inFlightPayouts !== 0)
    throw new Error("Confirm durable mutation revocation, stopped ingress, terminated writers and zero in-flight payments.");

  return {
    policy,
    migrationId: imported.snapshotSha256,
    receivingTransferSha256: imported.receivingTransferSha256,
    fence: { ...fence, tip: { slot: tip.slot, blockhash: tip.blockhash } },
    observedAtMs,
    retirement: { mutationsRevoked, ingressStopped, priorWritersTerminated, inFlightClaims, inFlightPayouts },
  };
}

function observationMessage(statement: ReturnType<typeof sourceFenceStatement>, observer: string): string {
  if (typeof observer !== "string" || !observerName.test(observer)) throw new Error("Invalid source fence observer name.");
  return "Solana Qubit legacy source fence observation v1\n" + JSON.stringify({ observer, statement });
}

/** Sign after independently checking that the imported source is still fenced and unchanged. */
export function legacyActivationSourceFenceObservationMessage(
  binding: LegacyActivationSourceFenceBinding,
  observation: LegacyActivationSourceFenceObservation,
  observer: string,
): string {
  return observationMessage(sourceFenceStatement(binding, observation), observer);
}

/** Verify the pinned observers' operational attestations for the isolated coordinator. */
export function verifyLegacyActivationSourceFence(
  binding: LegacyActivationSourceFenceBinding,
  evidence: LegacyActivationSourceFenceEvidence,
  freshness: LegacyActivationSourceFenceFreshness,
) {
  const statement = sourceFenceStatement(binding, evidence.observation);
  const { notBeforeMs, nowMs, maxAgeMs } = freshness;
  const { observedAtMs } = statement;
  if (![notBeforeMs, nowMs, maxAgeMs].every(validMilliseconds) || maxAgeMs === 0 ||
      observedAtMs < notBeforeMs || nowMs < observedAtMs || nowMs - observedAtMs > maxAgeMs)
    throw new Error("The source fence observation falls outside the trusted activation freshness window.");

  const { observers } = binding.review.source;
  if (!Array.isArray(observers) || observers.length !== 2 ||
      new Set(observers.map(({ name }) => name)).size !== 2 ||
      new Set(observers.map(({ signer }) => wallet(signer))).size !== 2 ||
      !Array.isArray(evidence.attestations) || evidence.attestations.length !== 2)
    throw new Error("Pin two distinct source fence observers and signing keys.");
  for (const { name, signer } of observers) {
    const signature = evidence.attestations.find((entry) => entry?.observer === name)?.signature;
    if (!signature || !verifyWallet(signer, observationMessage(statement, name), signature))
      throw new Error("The source fence evidence is missing a valid observer signature.");
  }

  return {
    observedAtMs,
    sourceFenceSha256: digest({ statement, observers: [...observers]
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      .map(({ name, signer }) => [name, signer]) }),
  };
}
