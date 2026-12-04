import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  type LegacyActivationSourceFenceBinding,
  type LegacyActivationSourceFenceEvidence,
  type LegacyActivationSourceFenceObservation,
  legacyActivationSourceFenceObservationMessage,
  verifyLegacyActivationSourceFence,
} from "../src/legacy-activation-source-fence.js";
import {
  legacyPaymentMigrationPolicy,
  type LegacyPaymentMigrationReview,
} from "../src/legacy-payment-migration.js";
import { TOKEN_PROGRAM } from "../src/vault.js";
import { signed } from "./support.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte)).toBase58();
const signer = (byte: number) => Keypair.fromSeed(Buffer.alloc(32, byte));
const hash = (byte: string) => byte.repeat(64);
const importedAt = 1_753_000_000_000;
const observedAtMs = importedAt + 500;
const freshness = { notBeforeMs: importedAt, nowMs: importedAt + 1_000, maxAgeMs: 1_000 };

function sourceFenceFixture() {
  const observerKeys = [signer(185), signer(186)] as const;
  const observers = [
    { name: "source-observer-1", signer: observerKeys[0].publicKey.toBase58() },
    { name: "source-observer-2", signer: observerKeys[1].publicKey.toBase58() },
  ] as const;
  const genesisHash = key(187);
  const tip = { slot: 38, blockhash: key(188) };
  const publicGenesis = key(189);
  const escrowThrough = { slot: 39, blockhash: key(190) };
  const transferThrough = { slot: 41, blockhash: key(191) };
  const mint = key(192);
  const channelMint = key(196);
  const tokenProgram = TOKEN_PROGRAM.toBase58();
  const position = { signature: key(197), slot: 38, transactionIndex: 0, instructionIndex: 0, innerIndex: null };
  const review: LegacyPaymentMigrationReview = {
    approver: signer(193).publicKey.toBase58(),
    source: {
      source: {
        ledgerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        checkpoint: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      },
      receiver: {
        ledgerId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        genesisHash: publicGenesis, programId: key(194), configId: key(195), releaseSha256: hash("c"),
        assets: [{ mint, decimals: 6 }],
      },
      deploymentId: "1".repeat(32), writerEpoch: "9", sourceReleaseSha256: hash("a"), observers,
      mintProfiles: [{ channelMint, freezeAuthority: null, permanentDelegate: null,
        treasuryOwner: signer(211).publicKey.toBase58() }],
    },
    payment: {
      deposit: {
        escrow: { programId: key(196), instance: key(197), instanceSeed: key(198), releaseSha256: hash("b") },
        archive: {
          providers: ["public-left", "public-right"], genesisHash: publicGenesis,
          lower: { slot: 37, blockhash: key(199) }, upper: escrowThrough,
        },
        channel: { provider: "private-left", genesisHash, through: tip },
        mints: [{ mint, channelMint, mintAuthority: key(198), escrowTokenProgram: tokenProgram,
          tokenProgram, escrowDecimals: 6, pause: position }],
      },
      escrowThrough,
      escrowPriorNonceCeiling: "0",
      channelArchive: { providers: ["private-left", "private-right"], genesisHash,
        lower: { slot: 35, blockhash: key(200) }, upper: tip },
      withdrawalProgram: { programId: key(201), releaseSha256: hash("d") },
      releasePauses: [{ mint, pause: { ...position, slot: escrowThrough.slot } }], nonces: [],
    },
    custody: { observers, mints: [{ mint, freezeAuthority: null, openingSupplyAtoms: "0" }] },
    transfer: { through: transferThrough, admin: key(202), operator: key(203), payments: [] },
    receivingVault: { binaryByteLength: 10, admin: key(204), operator: key(205) },
    sourceProgram: { binaryByteLength: 10, upgradeAuthority: null },
  };
  const binding: LegacyActivationSourceFenceBinding = {
    review,
    imported: {
      policy: legacyPaymentMigrationPolicy(review),
      snapshotSha256: hash("e"), inventorySha256: hash("f"), receivingTransferSha256: hash("3"),
    },
  };
  const observation: LegacyActivationSourceFenceObservation = {
    sourceLedgerId: review.source.source.ledgerId,
    sourceCheckpoint: review.source.source.checkpoint,
    deploymentId: review.source.deploymentId,
    sourceReleaseSha256: review.source.sourceReleaseSha256,
    genesisHash,
    writerEpoch: review.source.writerEpoch,
    tip,
    inventorySha256: binding.imported.inventorySha256,
    observedAtMs,
    mutationsRevoked: true, ingressStopped: true, priorWritersTerminated: true,
    inFlightClaims: 0, inFlightPayouts: 0,
  };
  const evidence: LegacyActivationSourceFenceEvidence = {
    observation,
    attestations: observers.map(({ name }, index) => ({
      observer: name,
      signature: signed(observerKeys[index]!, legacyActivationSourceFenceObservationMessage(binding, observation, name)),
    })),
  };
  return { binding, evidence };
}

test("verifies the exact source fence and canonicalizes independent witness ordering", () => {
  const { binding, evidence } = sourceFenceFixture();
  const result = verifyLegacyActivationSourceFence(binding, evidence, freshness);
  assert.equal(result.observedAtMs, observedAtMs);
  assert.match(result.sourceFenceSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(verifyLegacyActivationSourceFence(binding, {
    ...evidence, attestations: [...evidence.attestations].reverse(),
  }, freshness), result);
});

test("rejects a changed source identity, committed anchor or normalized inventory", () => {
  const { binding, evidence } = sourceFenceFixture();
  const check = (overrides: Partial<LegacyActivationSourceFenceObservation>) =>
    verifyLegacyActivationSourceFence(binding, { ...evidence, observation: { ...evidence.observation, ...overrides } }, freshness);
  for (const overrides of [
    { tip: { ...evidence.observation.tip, blockhash: key(206) } },
    { tip: { ...evidence.observation.tip, slot: evidence.observation.tip.slot + 1 } },
    { writerEpoch: "10" }, { deploymentId: "2".repeat(32) }, { inventorySha256: hash("0") },
    { genesisHash: key(207) }, { sourceCheckpoint: binding.review.source.source.ledgerId },
  ]) assert.throws(() => check(overrides), /differs from the imported fence/);
});

test("requires each durable retirement control and zero outstanding payments", () => {
  const { binding, evidence } = sourceFenceFixture();
  for (const overrides of [
    { mutationsRevoked: false }, { ingressStopped: false }, { priorWritersTerminated: false },
    { inFlightClaims: 1 }, { inFlightPayouts: 1 },
  ]) {
    assert.throws(() => verifyLegacyActivationSourceFence(binding, {
      ...evidence, observation: { ...evidence.observation, ...overrides },
    }, freshness), /durable mutation revocation/);
  }
});

test("uses the trusted caller clock and rejects a past import window or rolled-back time", () => {
  const { binding, evidence } = sourceFenceFixture();
  for (const window of [
    { ...freshness, notBeforeMs: observedAtMs + 1 },
    { ...freshness, nowMs: observedAtMs - 1 },
    { ...freshness, nowMs: observedAtMs + freshness.maxAgeMs + 1 },
    { ...freshness, nowMs: Number.MAX_SAFE_INTEGER + 1 },
    { ...freshness, maxAgeMs: 0 },
  ]) assert.throws(() => verifyLegacyActivationSourceFence(binding, evidence, window), /freshness window/);
  assert.throws(() => verifyLegacyActivationSourceFence(binding, {
    ...evidence, observation: { ...evidence.observation, observedAtMs: observedAtMs + 1 },
  }, freshness), /valid observer signature/);
});

test("rejects signatures from an unpinned or repeated witness", () => {
  const { binding, evidence } = sourceFenceFixture();
  const other = signer(208);
  const witness = evidence.attestations[0]!;
  const forged = signed(other, legacyActivationSourceFenceObservationMessage(binding, evidence.observation, witness.observer));
  for (const attestations of [
    [{ ...witness, signature: forged }, evidence.attestations[1]!],
    [witness, witness],
  ]) assert.throws(() => verifyLegacyActivationSourceFence(binding, { ...evidence, attestations }, freshness), /valid observer signature/);
  assert.throws(() => verifyLegacyActivationSourceFence(binding, { ...evidence, attestations: [witness] }, freshness),
    /two distinct source fence observers/);
});

test("binds observations to the exact immutable import receipt and observer policy", () => {
  const { binding, evidence } = sourceFenceFixture();
  for (const overrides of [{ snapshotSha256: hash("6") }, { receivingTransferSha256: hash("7") }]) {
    assert.throws(() => verifyLegacyActivationSourceFence({
      ...binding, imported: { ...binding.imported, ...overrides },
    }, evidence, freshness), /valid observer signature/);
  }
  const review = structuredClone(binding.review);
  review.source.receiver.ledgerId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  assert.throws(() => verifyLegacyActivationSourceFence({ ...binding, review }, evidence, freshness), /exact review/);
  assert.throws(() => verifyLegacyActivationSourceFence({
    review, imported: { ...binding.imported, policy: legacyPaymentMigrationPolicy(review) },
  }, evidence, freshness), /valid observer signature/);
});
