import { createHash } from "node:crypto";
import { ComputeBudgetProgram, PublicKey, SystemProgram } from "@solana/web3.js";
import { amount } from "./domain.js";
import { decode58 } from "./encoding.js";
import { ASSOCIATED_PROGRAM, encode58, tokenAddress, TOKEN_PROGRAM } from "./vault.js";

const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const WITHDRAW_CONFIG_PROGRAM = "J231K9UEpS4y4KAPwGc4gsMNCjKFRMYcQBcjVW7vBhVi";
const associatedProgram = ASSOCIATED_PROGRAM.toBase58();
const computeBudgetProgram = ComputeBudgetProgram.programId.toBase58();
const systemProgram = SystemProgram.programId.toBase58();
const tokenPrograms = new Set([TOKEN_PROGRAM.toBase58(), TOKEN_2022_PROGRAM]);
const depositMemo = "private_channel:mint-idempotency:";
const remintMemo = "private_channel:remint:";

type LegacyDepositEvent = {
  signature: string;
  instructionIndex: number;
  innerIndex: number | null;
};

export type LegacyCreditEvidence = {
  sourceEventId: string;
  slot: number;
  transaction: unknown;
};

export type LegacyDepositCreditExpectation = {
  channelMint: string;
  mintAuthority: string;
  tokenProgram: string;
};

function invalidEvidence(reason: string): Error {
  return new Error(`Invalid legacy deposit credit. ${reason}`);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalidEvidence("Expected a compiled transaction result.");
  return value as Record<string, unknown>;
}

function keys(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((key) =>
    typeof key !== "string" || new PublicKey(key).toBase58() !== key))
    throw invalidEvidence("Expected canonical compiled account keys.");
  return value;
}

function index(value: unknown, limit: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= limit)
    throw invalidEvidence("Invalid instruction or account index.");
  return value;
}

function signature(value: unknown): string {
  if (typeof value !== "string" || value.length > 88 || decode58(value).length !== 64)
    throw invalidEvidence("Expected a canonical Solana signature.");
  return value;
}

export function legacyDepositEventId(event: LegacyDepositEvent): string {
  if (typeof event.signature !== "string" || !event.signature)
    throw invalidEvidence("A source signature is required.");
  const position = Buffer.alloc(8);
  // The legacy memo hashes UTF-8 signature text, with signed i32 LE
  // instruction indices and -1 for a top-level instruction.
  position.writeInt32LE(index(event.instructionIndex, 2 ** 31), 0);
  position.writeInt32LE(event.innerIndex === null ? -1 : index(event.innerIndex, 2 ** 31), 4);
  const digest = createHash("sha256").update(event.signature, "utf8").update(position).digest();
  return encode58(digest);
}

type Instruction = {
  outer: boolean;
  program: string;
  accounts: number[];
  data: string;
};

function instructions(value: unknown, accounts: string[], outer: boolean): Instruction[] {
  if (!Array.isArray(value))
    throw invalidEvidence("Expected recorded compiled instructions.");
  return value.map((item: unknown) => {
    const instruction = object(item);
    if (typeof instruction.data !== "string" || !Array.isArray(instruction.accounts))
      throw invalidEvidence("Expected compiled instruction bytes and account indices.");
    return {
      outer,
      program: accounts[index(instruction.programIdIndex, accounts.length)]!,
      accounts: instruction.accounts.map((account: unknown) => index(account, accounts.length)),
      data: instruction.data,
    };
  });
}

function relevantInstructions(outer: Instruction[], inner: unknown, accounts: string[]) {
  if (inner != null && !Array.isArray(inner))
    throw invalidEvidence("Invalid recorded inner instructions.");
  const compiled = [...outer];
  const innerIndices = new Set<number>();
  for (const item of inner ?? []) {
    const group = object(item);
    const groupIndex = index(group.index, outer.length);
    if (innerIndices.has(groupIndex))
      throw invalidEvidence("Duplicate inner instruction group.");
    innerIndices.add(groupIndex);
    compiled.push(...instructions(group.instructions, accounts, false));
  }

  const markers: { instruction: Instruction; memo: string }[] = [];
  const mints: { instruction: Instruction; data: Buffer }[] = [];
  for (const instruction of compiled) {
    if (!instruction.data) continue;
    if (instruction.program === MEMO_PROGRAM) {
      const memo = decode58(instruction.data).toString("utf8");
      if (memo.startsWith(depositMemo) || memo.startsWith(remintMemo))
        markers.push({ instruction, memo });
    } else if (tokenPrograms.has(instruction.program)) {
      const data = decode58(instruction.data);
      // MintToChecked is also a mint. Count it even when it is not the
      // single plain MintTo produced by the reviewed legacy builder.
      if (data[0] === 7 || data[0] === 14) mints.push({ instruction, data });
    }
  }
  return { markers, mints };
}

function verifyUnrecordedInstructions(
  outer: Instruction[],
  accounts: string[],
  mintTo: Instruction,
  expected: LegacyDepositCreditExpectation,
): void {
  // The legacy private chain does not record inner instructions by default.
  // In that case accept only the reviewed builder's instructions. Its
  // idempotent ATA creation can initialize an account, and SetWithdrawConfig
  // can create its configuration, but neither can issue a second mint.
  for (const instruction of outer) {
    if (
      instruction === mintTo ||
      instruction.program === MEMO_PROGRAM ||
      instruction.program === computeBudgetProgram
    ) continue;
    const ixAccounts = instruction.accounts.map((account) => accounts[account]);
    const data = instruction.data ? decode58(instruction.data) : Buffer.alloc(0);
    if (
      instruction.program === associatedProgram && data.length === 1 && data[0] === 1 &&
      ixAccounts.length === 6 && ixAccounts[3] === expected.channelMint &&
      ixAccounts[4] === systemProgram && ixAccounts[5] === expected.tokenProgram
    ) continue;
    if (
      instruction.program === WITHDRAW_CONFIG_PROGRAM && data.length === 58 && data[0] === 1 &&
      ixAccounts.length === 4 && ixAccounts[1] === expected.channelMint &&
      ixAccounts[3] === systemProgram
    ) continue;
    throw invalidEvidence("An unreviewed instruction has no recorded inner execution.");
  }
}

export function verifyLegacyDepositCredit(
  deposit: LegacyDepositEvent & { recipient: string; amount: string },
  evidence: LegacyCreditEvidence,
  expected: LegacyDepositCreditExpectation,
): string {
  signature(deposit.signature);
  const eventId = legacyDepositEventId(deposit);
  if (evidence.sourceEventId !== eventId)
    throw invalidEvidence("The credit belongs to a different source event.");
  if (!tokenPrograms.has(expected.tokenProgram))
    throw invalidEvidence("The reviewed token program is unsupported.");
  if (!Number.isSafeInteger(evidence.slot) || evidence.slot < 0)
    throw invalidEvidence("Expected a finalized credit slot.");

  const result = object(evidence.transaction);
  if (result.slot !== undefined && result.slot !== evidence.slot)
    throw invalidEvidence("The transaction slot does not match the observation.");
  const meta = object(result.meta);
  if (meta.err !== null)
    throw invalidEvidence("The private transaction did not succeed.");

  const transaction = object(result.transaction);
  const message = object(transaction.message);
  const staticKeys = keys(message.accountKeys);
  const header = object(message.header);
  const signerCount = index(header.numRequiredSignatures, staticKeys.length + 1);
  if (signerCount < 1 ||
      !Array.isArray(transaction.signatures) ||
      transaction.signatures.length !== signerCount)
    throw invalidEvidence("The compiled signer list is invalid.");
  const signatures = transaction.signatures.map(signature);
  const loaded = meta.loadedAddresses === undefined ? undefined : object(meta.loadedAddresses);
  const accounts = loaded
    ? [...staticKeys, ...keys(loaded.writable), ...keys(loaded.readonly)]
    : staticKeys;
  if (new Set(accounts).size !== accounts.length || accounts.length > 256)
    throw invalidEvidence("The compiled account list is invalid.");

  const outer = instructions(message.instructions, accounts, true);
  const { markers, mints } = relevantInstructions(outer, meta.innerInstructions, accounts);
  if (markers.length !== 1 || !markers[0]!.instruction.outer ||
      markers[0]!.memo !== `${depositMemo}${eventId}`)
    throw invalidEvidence("Expected exactly one top-level memo for the source deposit.");
  if (mints.length !== 1 || !mints[0]!.instruction.outer ||
      mints[0]!.data.length !== 9 || mints[0]!.data[0] !== 7)
    throw invalidEvidence("Expected exactly one top-level MintTo.");

  const mint = mints[0]!;
  const [mintIndex, destinationIndex, authorityIndex] = mint.instruction.accounts;
  const recipientAta = tokenAddress(
    new PublicKey(deposit.recipient),
    new PublicKey(expected.channelMint),
    new PublicKey(expected.tokenProgram),
  ).toBase58();
  if (mint.instruction.program !== expected.tokenProgram ||
      mint.instruction.accounts.length !== 3 ||
      mintIndex === undefined || accounts[mintIndex] !== expected.channelMint ||
      destinationIndex === undefined || accounts[destinationIndex] !== recipientAta ||
      authorityIndex === undefined || authorityIndex >= signerCount ||
      accounts[authorityIndex] !== expected.mintAuthority ||
      mint.data.readBigUInt64LE(1) !== amount(deposit.amount))
    throw invalidEvidence("The MintTo differs from the reviewed deposit credit.");

  if (meta.innerInstructions == null)
    verifyUnrecordedInstructions(outer, accounts, mint.instruction, expected);
  return signatures[0]!;
}
