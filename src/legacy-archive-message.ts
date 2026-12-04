import { decode58 } from "./encoding.js";

const invalidBase58Character = /[^1-9A-HJ-NP-Za-km-z]/;

function demand(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error(`Invalid legacy archive compiled transaction: ${detail}.`);
}

function record(value: unknown, detail: string): Record<string, unknown> {
  demand(typeof value === "object" && value !== null && !Array.isArray(value), detail);
  return value as Record<string, unknown>;
}

function array(value: unknown, detail: string): unknown[] {
  demand(Array.isArray(value), detail);
  return value;
}

function unsigned(value: unknown, max: number, detail: string): number {
  demand(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max && !Object.is(value, -0), detail);
  return value;
}

function base58Bytes(value: unknown, length: 32 | 64, detail: string): string {
  const maxEncodedLength = length === 32 ? 44 : 88;
  demand(typeof value === "string" && value.length >= length && value.length <= maxEncodedLength &&
    !invalidBase58Character.test(value) && decode58(value, maxEncodedLength).length === length, detail);
  return value;
}

function messageHeader(value: unknown, staticCount: number) {
  const header = record(value, "missing message header");
  const numRequiredSignatures = unsigned(header.numRequiredSignatures, Math.min(staticCount, 255), "invalid signer count");
  demand(numRequiredSignatures > 0, "missing fee payer");
  const numReadonlySignedAccounts = unsigned(header.numReadonlySignedAccounts, numRequiredSignatures - 1,
    "invalid read-only signer count");
  const numReadonlyUnsignedAccounts = unsigned(header.numReadonlyUnsignedAccounts, staticCount - numRequiredSignatures,
    "invalid read-only unsigned account count");
  return { numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts };
}

function lookupTables(raw: unknown, version: "legacy" | 0 | 1) {
  if (version !== 0) {
    demand(raw === undefined || (version === "legacy" && Array.isArray(raw) && raw.length === 0),
      "unexpected address table lookups");
    return [];
  }
  const lookups = array(raw, "missing v0 address table lookups");
  demand(lookups.length <= 256, "too many address table lookups");
  return Array.from(lookups, (item) => {
    const lookup = record(item, "invalid address table lookup");
    const accountKey = base58Bytes(lookup.accountKey, 32, "invalid address lookup table key");
    const writable = array(lookup.writableIndexes, "missing writable lookup indices");
    const readonly = array(lookup.readonlyIndexes, "missing read-only lookup indices");
    demand(writable.length + readonly.length > 0 && writable.length + readonly.length <= 256,
      "invalid number of addresses in the table lookup");
    const writableIndexes = Array.from(writable, (index) => unsigned(index, 255, "invalid writable lookup index"));
    const readonlyIndexes = Array.from(readonly, (index) => unsigned(index, 255, "invalid read-only lookup index"));
    return { accountKey, writableIndexes, readonlyIndexes };
  });
}

function resolvedAddresses(raw: unknown, writableCount: number, readonlyCount: number) {
  if (raw === undefined) {
    demand(writableCount === 0 && readonlyCount === 0, "missing resolved lookup addresses");
    return { writable: [], readonly: [] };
  }
  const loaded = record(raw, "invalid resolved lookup addresses");
  const writable = array(loaded.writable, "missing resolved writable lookup addresses");
  const readonly = array(loaded.readonly, "missing resolved read-only lookup addresses");
  demand(writable.length === writableCount && readonly.length === readonlyCount,
    "resolved addresses do not match the message lookups");
  return {
    writable: Array.from(writable, (key) => base58Bytes(key, 32, "invalid writable lookup account key")),
    readonly: Array.from(readonly, (key) => base58Bytes(key, 32, "invalid read-only lookup account key")),
  };
}

/** Project the comparable contents of a full compiled RPC receipt at its already-validated version. */
export function legacyArchiveMessage(
  message: Record<string, unknown>,
  signatures: unknown[],
  version: "legacy" | 0 | 1,
  meta: Record<string, unknown>,
) {
  const staticKeys = array(message.accountKeys, "missing static account keys");
  demand(staticKeys.length > 0 && staticKeys.length <= 256, "invalid number of static account keys");
  const header = messageHeader(message.header, staticKeys.length);
  demand(signatures.length === header.numRequiredSignatures, "signature count does not match the message header");
  const accountKeys = Array.from(staticKeys, (key) => base58Bytes(key, 32, "invalid static account key"));
  const recentBlockhash = base58Bytes(message.recentBlockhash, 32, "missing or invalid recent blockhash");
  const addressTableLookups = lookupTables(message.addressTableLookups, version);
  const writableCount = addressTableLookups.reduce((count, lookup) => count + lookup.writableIndexes.length, 0);
  const readonlyCount = addressTableLookups.reduce((count, lookup) => count + lookup.readonlyIndexes.length, 0);
  const totalAccounts = accountKeys.length + writableCount + readonlyCount;
  demand(totalAccounts <= 256, "too many static and lookup account keys");
  const loadedAddresses = resolvedAddresses(meta.loadedAddresses, writableCount, readonlyCount);
  const instructions = Array.from(array(message.instructions, "missing top-level instructions"), (item) => {
    const { programIdIndex, accounts, data, stackHeight } = record(item, "invalid top-level instruction");
    // The top-level program must be static. Its instruction accounts may also use loaded keys.
    const program = unsigned(programIdIndex, accountKeys.length - 1, "invalid top-level program index");
    demand(program !== 0, "the fee payer cannot be the top-level program");
    demand(typeof data === "string" && !invalidBase58Character.test(data), "invalid base58 instruction data");
    demand(stackHeight === undefined || stackHeight === null || stackHeight === 1, "invalid top-level stack height");
    const indexes = Array.from(array(accounts, "missing top-level instruction accounts"),
      (index) => unsigned(index, totalAccounts - 1, "invalid top-level account index"));
    return { programIdIndex: program, accounts: indexes, data };
  });
  return {
    header, recentBlockhash, accountKeys, instructions, addressTableLookups, loadedAddresses,
    signatures: Array.from(signatures, (signature) => base58Bytes(signature, 64, "invalid transaction signature")),
  };
}
