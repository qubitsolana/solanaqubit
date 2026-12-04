import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { decode58 } from "./encoding.js";
import { legacyArchiveExecution } from "./legacy-archive-execution.js";
import { archiveAddressReader, type ArchiveAddressReader, legacyArchiveMessage } from "./legacy-archive-message.js";
import { readLegacyArchiveTransactionVersion } from "./legacy-archive-transaction-version.js";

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

function isBase58Hash(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return decode58(value).length === 32;
  } catch {
    return false;
  }
}

function isAnchor(value: unknown): value is LegacyBlockAnchor {
  return isRecord(value) &&
    typeof value.slot === "number" && Number.isSafeInteger(value.slot) && value.slot >= 0 &&
    isBase58Hash(value.blockhash);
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

function normalizedOutcome(value: unknown): unknown {
  if (!isRecord(value) || Object.keys(value).length !== 1 ||
      !Array.isArray(value.InstructionError) || value.InstructionError.length !== 2) return value;
  const [index, error] = value.InstructionError;
  // The Solana SDK changed this error from a string payload to a unit variant.
  if (isRecord(error) && Object.keys(error).length === 1 && typeof error.BorshIoError === "string")
    return { InstructionError: [index, "BorshIoError"] };
  return value;
}

function transactionIdentity(value: unknown, readAddress: ArchiveAddressReader) {
  if (!isRecord(value) || !isRecord(value.transaction) || !isRecord(value.meta))
    throw new Error("Legacy archive requires full transactions and metadata.");
  const { err } = value.meta;
  if (err !== null &&
      !(typeof err === "string" && err.length > 0) &&
      !(isRecord(err) && Object.keys(err).length > 0))
    throw new Error("Legacy archive transaction is missing its final result.");
  const outcome = normalizedOutcome(err);
  const { status } = value.meta;
  if (status !== undefined && (!isRecord(status) || Object.keys(status).length !== 1 ||
      (err === null ? !Object.hasOwn(status, "Ok") || status.Ok !== null :
        !Object.hasOwn(status, "Err") || !isDeepStrictEqual(normalizedOutcome(status.Err), outcome))))
    throw new Error("Legacy archive transaction has contradictory finalized results.");

  const { message, signatures } = value.transaction;
  if (!isRecord(message) || !Array.isArray(message.accountKeys) || !message.accountKeys.length ||
      [...message.accountKeys].some((key) => typeof key !== "string") ||
      !Array.isArray(message.instructions))
    throw new Error("Legacy archive requires compiled getBlock transactions.");
  if (!Array.isArray(signatures) || typeof signatures[0] !== "string")
    throw new Error("Legacy archive transaction is missing a canonical first signature.");
  const version = readLegacyArchiveTransactionVersion(value.version, message, value.meta) ?? "legacy";
  const config = version === 1 ? message.transactionConfig as Record<string, unknown> : undefined;
  const budget = config ? [config.computeUnitLimit, config.heapSize, config.loadedAccountsDataSizeLimit,
    config.priorityFee === null ? null : String(config.priorityFee)] : undefined;
  const compiled = legacyArchiveMessage(message, signatures, version, value.meta, readAddress);
  const accountCount = compiled.accountKeys.length + compiled.loadedAddresses.writable.length + compiled.loadedAddresses.readonly.length;
  const execution = legacyArchiveExecution(value.meta, compiled.instructions.length, accountCount, readAddress);
  return { signature: compiled.signatures[0]!, version, budget, outcome, compiled, execution };
}

export type LegacyArchiveTransactionProjection = ReturnType<typeof transactionIdentity>;

/** Project one reviewed RPC transaction using the same fields as the paired archive check. */
export function projectLegacyArchiveTransaction(value: unknown): LegacyArchiveTransactionProjection {
  return transactionIdentity(value, archiveAddressReader());
}

/** Hash the canonical evidence for a successful offline provider reference. */
export function legacyArchiveTransactionSha256(view: LegacyArchiveTransactionProjection): string {
  if (view.outcome !== null) throw new Error("The archive reference transaction must have succeeded.");
  return createHash("sha256").update(JSON.stringify([
    "qubit-legacy-archive-probe-transaction-v1", view.version, view.budget ?? null, view.compiled, view.execution,
  ])).digest("hex");
}

function readTransaction(value: unknown, readAddress: ArchiveAddressReader, slot: number, index: number, side: "first" | "second") {
  try {
    return transactionIdentity(value, readAddress);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new Error(`${error.message} Archive slot ${slot}, transaction index ${index} from the ${side} reviewed provider.`, { cause: error });
  }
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

/** Compare full block coverage, compiled messages and custody execution details from two pinned archives. */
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
  if (!isBase58Hash(genesisHash) || !isAnchor(lower) || !isAnchor(upper) ||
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

    const readAddress = archiveAddressReader();
    for (const [index, transaction] of a.transactions.entries()) {
      const leftTransaction = readTransaction(transaction, readAddress, a.slot, index, "first");
      const rightTransaction = readTransaction(b.transactions[index], readAddress, a.slot, index, "second");
      const { signature, version, budget, outcome } = leftTransaction;
      if (signature !== rightTransaction.signature)
        throw new Error(`Legacy archives disagree on the block's transaction sequence at slot ${a.slot}, transaction index ${index}.`);
      if (version !== rightTransaction.version || !isDeepStrictEqual(budget, rightTransaction.budget))
        throw new Error(`Legacy archives disagree on the transaction format or inline configuration at slot ${a.slot}, transaction index ${index}.`);
      if (!isDeepStrictEqual(outcome, rightTransaction.outcome))
        throw new Error(`Legacy archives disagree on the finalized transaction outcome at slot ${a.slot}, transaction index ${index}.`);
      if (!isDeepStrictEqual(leftTransaction.compiled, rightTransaction.compiled))
        throw new Error(`Legacy archives disagree on the compiled transaction message or resolved accounts at slot ${a.slot}, transaction index ${index}.`);
      if (!isDeepStrictEqual(leftTransaction.execution, rightTransaction.execution))
        throw new Error(`Legacy archives disagree on custody execution metadata at slot ${a.slot}, transaction index ${index}.`);
      if (seen.has(signature))
        throw new Error(`Legacy archive repeats a transaction signature at slot ${a.slot}, transaction index ${index}.`);
      seen.add(signature);
    }
    previous = a;
  }

  if (previous.slot !== upper.slot || previous.blockhash !== upper.blockhash)
    throw new Error("Legacy archives do not reach the finalized upper anchor.");
}
