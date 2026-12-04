import { decode58 } from "./encoding.js";

export type LegacyBlockAnchor = { slot: number; blockhash: string };
export type LegacyArchiveBlock = LegacyBlockAnchor & {
  parentSlot: number;
  previousBlockhash: string;
  transactions: unknown[];
};
export type LegacyArchiveWitness = {
  provider: string;
  genesisHash: string;
  blocks: LegacyArchiveBlock[];
};

type ArchiveExpectation = {
  providers: readonly [string, string];
  genesisHash: string;
  lower: LegacyBlockAnchor;
  upper: LegacyBlockAnchor;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBase58Bytes(value: unknown, length: 32 | 64): value is string {
  if (typeof value !== "string") return false;
  try {
    return decode58(value).length === length;
  } catch {
    return false;
  }
}

function isAnchor(value: unknown): value is LegacyBlockAnchor {
  return isRecord(value) &&
    typeof value.slot === "number" && Number.isSafeInteger(value.slot) && value.slot >= 0 &&
    isBase58Bytes(value.blockhash, 32);
}

function readBlock(
  block: LegacyArchiveBlock | undefined,
  previous: LegacyBlockAnchor,
  upper: LegacyBlockAnchor,
): LegacyArchiveBlock {
  if (!isAnchor(block) || block.slot <= previous.slot || block.slot > upper.slot ||
      block.parentSlot !== previous.slot || block.previousBlockhash !== previous.blockhash)
    throw new Error("Legacy archive blocks do not continue the finalized parent chain.");
  if (!Array.isArray(block.transactions))
    throw new Error("Legacy archive block must contain its full transaction list.");
  return block;
}

function firstSignature(value: unknown): string {
  if (!isRecord(value) || !isRecord(value.transaction) || !isRecord(value.meta))
    throw new Error("Legacy archive requires full transactions and metadata.");
  const { err } = value.meta;
  if (err !== null &&
      !(typeof err === "string" && err.length > 0) &&
      !(isRecord(err) && Object.keys(err).length > 0))
    throw new Error("Legacy archive transaction is missing its final result.");

  const { message, signatures } = value.transaction;
  if (!isRecord(message) || !Array.isArray(message.accountKeys) || !message.accountKeys.length ||
      [...message.accountKeys].some((key) => typeof key !== "string") ||
      !Array.isArray(message.instructions))
    throw new Error("Legacy archive requires compiled getBlock transactions.");
  if (!Array.isArray(signatures) || !isBase58Bytes(signatures[0], 64))
    throw new Error("Legacy archive transaction is missing a canonical first signature.");
  return signatures[0];
}

function pinnedWitness(
  witnesses: readonly LegacyArchiveWitness[],
  provider: string,
  genesisHash: string,
): LegacyArchiveWitness {
  const witness = witnesses.find((entry) => entry?.provider === provider);
  if (!witness || witness.genesisHash !== genesisHash)
    throw new Error("Legacy archive witness differs from the pinned provider or genesis.");
  if (!Array.isArray(witness.blocks) || !witness.blocks.length)
    throw new Error("Legacy archive witness does not cover the requested range.");
  return witness;
}

/** Compare full block coverage in (lower, upper] from two pinned archives. */
export function verifyLegacyCutoverArchive(
  witnesses: readonly [LegacyArchiveWitness, LegacyArchiveWitness],
  expected: ArchiveExpectation,
): void {
  const { providers, genesisHash, lower, upper } = expected;
  if (!Array.isArray(providers) || providers.length !== 2 ||
      [...providers].some((name) => typeof name !== "string" || name.length === 0 || name.trim() !== name) ||
      providers[0].toLowerCase() === providers[1].toLowerCase() ||
      !Array.isArray(witnesses) || witnesses.length !== 2)
    throw new Error("Legacy archive requires two distinct pinned providers.");
  if (!isBase58Bytes(genesisHash, 32) || !isAnchor(lower) || !isAnchor(upper) ||
      lower.slot >= upper.slot)
    throw new Error("Legacy archive requires valid advancing finalized anchors.");

  const left = pinnedWitness(witnesses, providers[0], genesisHash);
  const right = pinnedWitness(witnesses, providers[1], genesisHash);
  if (left.blocks.length !== right.blocks.length)
    throw new Error("Legacy archives disagree on finalized block coverage.");

  let previous = lower;
  const seen = new Set<string>();
  for (let i = 0; i < left.blocks.length; i++) {
    const a = readBlock(left.blocks[i], previous, upper);
    const b = readBlock(right.blocks[i], previous, upper);
    if (a.slot !== b.slot || a.blockhash !== b.blockhash)
      throw new Error("Legacy archives disagree on finalized block headers.");
    if (a.transactions.length !== b.transactions.length)
      throw new Error("Legacy archives disagree on the block's transaction sequence.");

    for (const [index, transaction] of a.transactions.entries()) {
      const signature = firstSignature(transaction);
      if (signature !== firstSignature(b.transactions[index]))
        throw new Error("Legacy archives disagree on the block's transaction sequence.");
      if (seen.has(signature))
        throw new Error("Legacy archive repeats a transaction signature.");
      seen.add(signature);
    }
    previous = a;
  }

  if (previous.slot !== upper.slot || previous.blockhash !== upper.blockhash)
    throw new Error("Legacy archives do not reach the finalized upper anchor.");
}
