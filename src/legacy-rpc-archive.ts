import {
  type LegacyArchiveBlock,
  type LegacyArchiveWitness,
  verifyLegacyCutoverArchive,
} from "./legacy-cutover-archive.js";

export type LegacyArchiveScope = Parameters<typeof verifyLegacyCutoverArchive>[1];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rpcResponse(envelope: unknown, expectedId?: string | number) {
  if (!isRecord(envelope) || !Object.hasOwn(envelope, "jsonrpc") || envelope.jsonrpc !== "2.0" ||
      !Object.hasOwn(envelope, "id"))
    throw new Error("Expected a JSON-RPC 2.0 response envelope.");
  const { id, result } = envelope;
  if ((typeof id !== "string" && !(typeof id === "number" && Number.isSafeInteger(id))) ||
      (expectedId !== undefined && expectedId !== id))
    throw new Error("JSON-RPC response ID does not match the capture request.");
  if (Object.hasOwn(envelope, "error") || !Object.hasOwn(envelope, "result") || result === null || result === undefined)
    throw new Error("JSON-RPC response must contain a successful non-null result.");
  return { id, result };
}

export function rpcResult(envelope: unknown, expectedId?: string | number): unknown {
  return rpcResponse(envelope, expectedId).result;
}

export function readLegacyRpcArchiveBlock(envelope: unknown): LegacyArchiveBlock {
  const { id: slot, result } = rpcResponse(envelope);
  if (typeof slot !== "number" || slot < 0)
    throw new Error("A getBlock response ID must be the requested numeric slot.");
  if (!isRecord(result) || (Object.hasOwn(result, "slot") && result.slot !== slot) ||
      typeof result.blockhash !== "string" || typeof result.previousBlockhash !== "string" ||
      typeof result.parentSlot !== "number" || !Number.isSafeInteger(result.parentSlot) || result.parentSlot < 0)
    throw new Error("Expected the getBlock header for the captured slot.");
  const { blockhash, previousBlockhash, parentSlot, transactions } = result;
  if (!Array.isArray(transactions))
    throw new Error("Expected getBlock with full transactions and metadata.");
  return { slot, blockhash, previousBlockhash, parentSlot, transactions };
}

function archiveWitness(capture: unknown): LegacyArchiveWitness {
  if (!isRecord(capture) || typeof capture.provider !== "string" || !Array.isArray(capture.blocks))
    throw new Error("Expected a provider label and its raw archive responses.");
  const genesisHash = rpcResult(capture.genesis, "genesis");
  if (typeof genesisHash !== "string")
    throw new Error("Expected a getGenesisHash response containing a genesis hash.");
  const blocks = capture.blocks.map(readLegacyRpcArchiveBlock).sort((left, right) => left.slot - right.slot);
  return { provider: capture.provider, genesisHash, blocks };
}

/** Normalize complete archived responses for the already-reviewed interval and provider labels. */
export function normalizeLegacyRpcArchives(
  scope: LegacyArchiveScope,
  captures: unknown,
): [LegacyArchiveWitness, LegacyArchiveWitness] {
  if (!Array.isArray(captures) || captures.length !== 2)
    throw new Error("Provide exactly two raw archive captures.");
  const first = archiveWitness(captures[0]);
  const second = archiveWitness(captures[1]);
  verifyLegacyCutoverArchive([first, second], scope);
  return first.provider === scope.providers[0] ? [first, second] : [second, first];
}
