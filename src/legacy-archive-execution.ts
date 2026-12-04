import { MAX_AMOUNT } from "./domain.js";
import { decode58 } from "./encoding.js";

const maxU8 = 0xff;
const maxU32 = 0xffff_ffff;
const nonBase58 = /[^1-9A-HJ-NP-Za-km-z]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unsigned(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max && !Object.is(value, -0);
}

function lookupIndex(value: unknown, count: number): value is number {
  return unsigned(value, maxU8) && value < count;
}

function innerInstruction(raw: unknown, accountCount: number) {
  if (!isRecord(raw) || !lookupIndex(raw.programIdIndex, accountCount) || !Array.isArray(raw.accounts) ||
      [...raw.accounts].some((index) => !lookupIndex(index, accountCount)) ||
      typeof raw.data !== "string" || nonBase58.test(raw.data))
    throw new Error("Invalid compiled inner instruction in legacy archive execution metadata.");
  const stackHeight = raw.stackHeight ?? null;
  if (stackHeight !== null && (!unsigned(stackHeight, maxU32) || stackHeight === 0))
    throw new Error("Invalid inner instruction stack height in legacy archive execution metadata.");
  return { programIdIndex: raw.programIdIndex, accounts: raw.accounts as number[], data: raw.data, stackHeight };
}

function innerGroups(value: unknown, instructionCount: number, accountCount: number) {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new Error("Invalid inner instruction groups in legacy archive execution metadata.");
  const seen = new Set<number>();
  return [...value].map((group) => {
    if (!isRecord(group) || !lookupIndex(group.index, instructionCount) || !Array.isArray(group.instructions))
      throw new Error("Invalid inner instruction group in legacy archive execution metadata.");
    if (seen.has(group.index))
      throw new Error("Duplicate inner instruction group index in legacy archive execution metadata.");
    seen.add(group.index);
    return { index: group.index, instructions: [...group.instructions].map((item) => innerInstruction(item, accountCount)) };
  }).sort((left, right) => left.index - right.index);
}

function tokenBalanceKey(value: unknown): string {
  if (typeof value !== "string" || value.length < 32 || value.length > 44 ||
      nonBase58.test(value) || decode58(value, 44).length !== 32)
    throw new Error("Invalid token balance address in legacy archive execution metadata.");
  return value;
}

function tokenBalances(value: unknown, accountCount: number) {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new Error("Invalid token balances in legacy archive execution metadata.");
  const seen = new Set<number>();
  return [...value].map((row) => {
    if (!isRecord(row) || !lookupIndex(row.accountIndex, accountCount) || !isRecord(row.uiTokenAmount))
      throw new Error("Invalid token balance row in legacy archive execution metadata.");
    if (seen.has(row.accountIndex))
      throw new Error("Duplicate token balance account index in legacy archive execution metadata.");
    const { amount, decimals } = row.uiTokenAmount;
    if (typeof amount !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(amount) || BigInt(amount) > MAX_AMOUNT ||
        !unsigned(decimals, maxU8))
      throw new Error("Invalid token amount or decimals in legacy archive execution metadata.");
    seen.add(row.accountIndex);
    return {
      accountIndex: row.accountIndex, mint: tokenBalanceKey(row.mint), amount, decimals,
      owner: row.owner == null ? null : tokenBalanceKey(row.owner),
      programId: row.programId == null ? null : tokenBalanceKey(row.programId),
    };
  }).sort((left, right) => left.accountIndex - right.accountIndex);
}

/** Compare the recorded execution fields consumed by the legacy migration verifiers. */
export function legacyArchiveExecution(meta: Record<string, unknown>, instructionCount: number, accountCount: number) {
  if (!unsigned(instructionCount, Number.MAX_SAFE_INTEGER) || !unsigned(accountCount, maxU8 + 1))
    throw new Error("Invalid compiled message bounds for legacy archive execution metadata.");
  return {
    innerInstructions: innerGroups(meta.innerInstructions, instructionCount, accountCount),
    preTokenBalances: tokenBalances(meta.preTokenBalances, accountCount),
    postTokenBalances: tokenBalances(meta.postTokenBalances, accountCount),
  };
}
