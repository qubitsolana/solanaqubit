import { decode58 } from "./encoding.js";
import {
  type LegacyBlockAnchor,
  legacyArchiveTransactionSha256,
  projectLegacyArchiveTransaction,
} from "./legacy-cutover-archive.js";
import { validSlot } from "./legacy-mint-gate.js";
import type { LegacyPaymentMigrationReview } from "./legacy-payment-migration.js";
import {
  type LegacyArchiveScope,
  normalizeLegacyRpcArchives,
  readLegacyRpcArchiveBlock,
  rpcResult,
} from "./legacy-rpc-archive.js";
import { legacyArchiveCaptureRequests } from "./legacy-rpc-capture-requests.js";
import { deriveLegacyArchiveCaptureScope } from "./legacy-rpc-evidence-plan.js";
import {
  type ArchiveProbeChain,
  type ArchiveProbeKind,
  archiveProbeKinds,
  assertArchiveProbeCapability,
} from "./legacy-rpc-probe-capabilities.js";

export type { ArchiveProbeChain } from "./legacy-rpc-probe-capabilities.js";

export type ArchiveProbeReference = {
  kind: ArchiveProbeKind;
  lower: LegacyBlockAnchor;
  upper: LegacyBlockAnchor;
  signature: string;
  transactionSha256: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSlot(value: unknown): value is number {
  return typeof value === "number" && validSlot(value) && !Object.is(value, -0);
}

function isBase58Bytes(value: unknown, length: 32 | 64): value is string {
  if (typeof value !== "string") return false;
  try {
    return decode58(value, length === 32 ? 44 : 88).length === length;
  } catch {
    return false;
  }
}

function anchor(value: unknown): LegacyBlockAnchor {
  if (!isRecord(value) || !isSlot(value.slot) || !isBase58Bytes(value.blockhash, 32))
    throw new Error("Pin a canonical finalized archive reference checkpoint.");
  return { slot: value.slot, blockhash: value.blockhash };
}

function assertAdvancing(lower: LegacyBlockAnchor, upper: LegacyBlockAnchor): void {
  if (upper.slot <= lower.slot || upper.blockhash === lower.blockhash)
    throw new Error("Pin the reference block and its earlier finalized parent.");
}

function reviewedArchive(review: LegacyPaymentMigrationReview, chain: ArchiveProbeChain): LegacyArchiveScope {
  if (chain !== "public" && chain !== "private") throw new Error("Select the public or private reviewed archive.");
  const scope = deriveLegacyArchiveCaptureScope(review, chain === "public" ? "public-cutoff" : "private-cutoff");
  if (chain === "public" && scope.genesisHash !== review.source.receiver.genesisHash)
    throw new Error("The public probe and receiving vault must share the reviewed genesis.");
  if (chain === "private" && (scope.genesisHash !== review.payment.deposit.channel.genesisHash ||
      scope.genesisHash === review.payment.deposit.archive.genesisHash))
    throw new Error("The private probe must use the distinct reviewed deposit credit genesis.");
  return scope;
}

function referenceBlocks(scope: LegacyArchiveScope, references: readonly Pick<ArchiveProbeReference, "lower" | "upper">[]) {
  const blocks = new Map<number, LegacyArchiveScope>();
  const knownHashes = new Map<number, string>([
    [scope.lower.slot, scope.lower.blockhash], [scope.upper.slot, scope.upper.blockhash],
  ]);
  for (const { lower, upper } of references) {
    assertAdvancing(lower, upper);
    for (const checkpoint of [lower, upper]) {
      const knownHash = knownHashes.get(checkpoint.slot);
      if (knownHash !== undefined && knownHash !== checkpoint.blockhash)
        throw new Error("Archive references disagree on the finalized block anchors.");
      knownHashes.set(checkpoint.slot, checkpoint.blockhash);
    }
    const knownBlock = blocks.get(upper.slot);
    if (knownBlock && knownBlock.lower.slot !== lower.slot)
      throw new Error("Archive references disagree on a finalized block's parent.");
    blocks.set(upper.slot, { ...scope, lower, upper });
  }
  const knownSlots = [...knownHashes.keys()];
  for (const { lower, upper } of blocks.values()) {
    if (knownSlots.some((slot) => slot > lower.slot && slot < upper.slot))
      throw new Error("An archive reference skips a separately reviewed finalized block.");
  }
  return blocks;
}

function pinnedReferences(chain: ArchiveProbeChain, references: unknown): ArchiveProbeReference[] {
  const kinds = archiveProbeKinds(chain);
  if (!Array.isArray(references) || references.length !== kinds.length)
    throw new Error("Pin one reference for each required archive probe kind.");
  const byKind = new Map<ArchiveProbeKind, ArchiveProbeReference>();
  for (const raw of references) {
    if (!isRecord(raw)) throw new Error("Pin a reviewed archive reference.");
    const kind = kinds.find((candidate) => raw.kind === candidate);
    if (!kind || byKind.has(kind))
      throw new Error("Pin one reference for each required archive probe kind.");
    const { signature, transactionSha256 } = raw;
    if (!isBase58Bytes(signature, 64) || typeof transactionSha256 !== "string" ||
        transactionSha256.length !== 64 || /[^0-9a-f]/.test(transactionSha256))
      throw new Error("Pin a canonical first transaction signature and SHA-256 reference digest.");
    byKind.set(kind, { kind, lower: anchor(raw.lower), upper: anchor(raw.upper), signature, transactionSha256 });
  }
  return kinds.map((kind) => byKind.get(kind)!);
}

type RawProviderCapture = { provider: string; genesis: unknown; blocks: Map<number, unknown> };

function providerCaptures(scope: LegacyArchiveScope, expected: ReadonlyMap<number, LegacyArchiveScope>, captures: unknown) {
  if (!Array.isArray(captures) || captures.length !== 2)
    throw new Error("Provide exactly two raw archive probe captures.");
  const providers = new Map<string, RawProviderCapture>();
  for (const raw of captures) {
    if (!isRecord(raw) || typeof raw.provider !== "string" || !scope.providers.includes(raw.provider) ||
        providers.has(raw.provider))
      throw new Error("Provide one capture from each reviewed archive provider.");
    if (!Array.isArray(raw.blocks) || raw.blocks.length !== expected.size)
      throw new Error("Supply the exact set of pinned archive probe blocks.");
    const blocks = new Map<number, unknown>();
    for (const block of raw.blocks) {
      if (!isRecord(block) || !isSlot(block.id) || !expected.has(block.id) || blocks.has(block.id))
        throw new Error("Supply each pinned archive probe block exactly once.");
      blocks.set(block.id, block);
    }
    providers.set(raw.provider, { provider: raw.provider, genesis: raw.genesis, blocks });
  }
  return scope.providers.map((provider) => providers.get(provider)!);
}

function projectedReference(transactions: readonly unknown[], signature: string) {
  const matches = transactions.filter((entry) => isRecord(entry) && isRecord(entry.transaction) &&
    Array.isArray(entry.transaction.signatures) && entry.transaction.signatures[0] === signature);
  if (matches.length !== 1)
    throw new Error("The reference signature must occur exactly once as a first signature in its pinned block.");
  const raw = matches[0];
  return { raw, projection: projectLegacyArchiveTransaction(raw) };
}

/** Prepare only the reviewed, distinct reference block requests. */
export function archiveProbePlan(review: LegacyPaymentMigrationReview, chain: ArchiveProbeChain, references: unknown) {
  const scope = reviewedArchive(review, chain);
  const blocks = referenceBlocks(scope, pinnedReferences(chain, references));
  const requests = Array.from(blocks.values(), (block) => legacyArchiveCaptureRequests(block).upperBlock);
  return {
    chain, providers: scope.providers, genesisHash: scope.genesisHash,
    genesis: legacyArchiveCaptureRequests(scope).genesis,
    blocks: requests.sort((left, right) => left.id - right.id),
  };
}

/** Derive a pin from a locally supplied reference receipt selected and trusted by the reviewer. */
export function deriveArchiveProbeReference(
  review: LegacyPaymentMigrationReview,
  chain: ArchiveProbeChain,
  kind: ArchiveProbeKind,
  signature: string,
  source: unknown,
): ArchiveProbeReference {
  const scope = reviewedArchive(review, chain);
  if (!archiveProbeKinds(chain).some((candidate) => candidate === kind) || !isBase58Bytes(signature, 64))
    throw new Error("Choose a required archive probe kind and a canonical first signature.");
  if (!isRecord(source) || rpcResult(source.genesis, "genesis") !== scope.genesisHash)
    throw new Error("The trusted reference capture differs from the reviewed genesis.");
  const block = readLegacyRpcArchiveBlock(source.block);
  const lower = anchor({ slot: block.parentSlot, blockhash: block.previousBlockhash });
  const upper = anchor({ slot: block.slot, blockhash: block.blockhash });
  referenceBlocks(scope, [{ lower, upper }]);
  const { raw, projection } = projectedReference(block.transactions, signature);
  assertArchiveProbeCapability(kind, projection, raw, review.payment.deposit.mints);
  return { kind, lower, upper, signature, transactionSha256: legacyArchiveTransactionSha256(projection) };
}

/** Resolve each required reference against two paired archive receipts. */
export function verifyArchiveProbes(
  review: LegacyPaymentMigrationReview,
  chain: ArchiveProbeChain,
  references: unknown,
  captures: unknown,
) {
  const scope = reviewedArchive(review, chain);
  const pins = pinnedReferences(chain, references);
  const blocks = referenceBlocks(scope, pins);
  const providers = providerCaptures(scope, blocks, captures);
  const verified = new Map<number, readonly unknown[]>();
  for (const [slot, blockScope] of blocks) {
    const [witness] = normalizeLegacyRpcArchives(blockScope, providers.map((capture) => ({
      provider: capture.provider, genesis: capture.genesis, blocks: [capture.blocks.get(slot)],
    })));
    verified.set(slot, witness.blocks[0]!.transactions);
  }
  const checks = pins.map(({ kind, upper, signature, transactionSha256 }) => {
    const { raw, projection } = projectedReference(verified.get(upper.slot)!, signature);
    if (legacyArchiveTransactionSha256(projection) !== transactionSha256)
      throw new Error("The captured transaction differs from the reviewed reference digest.");
    assertArchiveProbeCapability(kind, projection, raw, review.payment.deposit.mints);
    return { kind, slot: upper.slot, transactionSha256 };
  });
  return { chain, providers: scope.providers, checks };
}
