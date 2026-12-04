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

type LegacySourceEvent = {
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
  return new Error(`Invalid legacy private mint evidence. ${reason}`);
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

export function legacyDepositEventId(event: LegacySourceEvent): string {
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

function relevantInstructions(
  outer: Instruction[],
  inner: unknown,
  accounts: string[],
  instructionLengthLimit: number,
) {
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
      const memo = decode58(instruction.data, instructionLengthLimit).toString("utf8");
      if (memo.startsWith(depositMemo) || memo.startsWith(remintMemo))
        markers.push({ instruction, memo });
    } else if (tokenPrograms.has(instruction.program)) {
      const data = decode58(instruction.data, instructionLengthLimit);
      // MintToChecked is also a mint. Count it even when it is not the
      // single plain MintTo produced by the reviewed legacy builder.
      if (data[0] === 7 || data[0] === 14) mints.push({ instruction, data });
    }
  }
  return { markers, mints };
}

function verifyMintHelpers(
  outer: Instruction[],
  accounts: string[],
  mintTo: Instruction,
  expected: LegacyDepositCreditExpectation,
  remint?: { initiator: string; ata: string },
): void {
  // The legacy private chain may omit inner execution metadata. Its reviewed
  // ATA helper and deposit-only configuration helper cannot issue another mint.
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
      ixAccounts[4] === systemProgram && ixAccounts[5] === expected.tokenProgram &&
      (!remint || (ixAccounts[0] === expected.mintAuthority &&
        ixAccounts[1] === remint.ata && ixAccounts[2] === remint.initiator))
    ) continue;
    if (
      !remint && instruction.program === WITHDRAW_CONFIG_PROGRAM && data.length === 58 && data[0] === 1 &&
      ixAccounts.length === 4 && ixAccounts[1] === expected.channelMint &&
      ixAccounts[3] === systemProgram
    ) continue;
    throw invalidEvidence(remint
      ? "An unreviewed remint instruction is present."
      : "An unreviewed instruction has no recorded inner execution.");
  }
}

function readCompiledMintEvidence(
  result: Record<string, unknown>,
  meta: Record<string, unknown>,
  instructionLengthLimit = 180,
) {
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
  const { markers, mints } = relevantInstructions(outer, meta.innerInstructions, accounts, instructionLengthLimit);
  return { accounts, signerCount, signatures, outer, markers, mints };
}

function requireSingleMint(mints: ReturnType<typeof relevantInstructions>["mints"]) {
  const mint = mints[0];
  if (mints.length !== 1 || !mint?.instruction.outer ||
      mint.data.length !== 9 || mint.data[0] !== 7)
    throw invalidEvidence("Expected exactly one top-level MintTo.");
  return mint;
}

/** Enumerate remint evidence in a successful, full compiled private block transaction. */
export function readLegacyMintSourceEvent(transaction: unknown, reviewedMints?: ReadonlySet<string>) {
  const result = object(transaction);
  const meta = object(result.meta);
  const { err } = meta;
  if (err !== null) {
    if ((typeof err === "string" && err.length > 0) ||
        (err && typeof err === "object" && !Array.isArray(err) && Object.keys(err).length > 0))
      return undefined;
    throw invalidEvidence("The private transaction has no final result.");
  }

  // Other private transactions can have valid memo and token instructions
  // longer than those in the reviewed mint builders.
  const { accounts, signatures, markers, mints, signerCount } = readCompiledMintEvidence(result, meta, 14_000);
  if (!markers.length) {
    if (reviewedMints && mints.some(({ instruction }) =>
      reviewedMints.has(accounts[instruction.accounts[0]!]!)))
      throw invalidEvidence("Unmarked issuance to a reviewed mint requires separate supply reconciliation.");
    return undefined;
  }
  if (markers.length !== 1)
    throw invalidEvidence("Ambiguous deposit or remint markers.");
  const marker = markers[0]!;
  const kind = marker.memo.startsWith(remintMemo) ? "remint" : "deposit";
  const prefix = kind === "remint" ? remintMemo : depositMemo;
  const sourceEventId = marker.memo.slice(prefix.length);
  if (!marker.instruction.outer || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sourceEventId) ||
      decode58(sourceEventId).length !== 32)
    throw invalidEvidence(`Expected a canonical top-level ${kind} marker.`);
  const mint = requireSingleMint(mints);
  const [mintIndex, destinationIndex, authority] = mint.instruction.accounts;
  if (mint.instruction.accounts.length !== 3 || authority === undefined ||
      authority >= signerCount || mint.data.readBigUInt64LE(1) === 0n)
    throw invalidEvidence("The marked credit does not contain an authorized MintTo.");
  return {
    kind,
    sourceEventId,
    signature: signatures[0]!,
    tokenProgram: mint.instruction.program,
    mint: accounts[mintIndex!]!,
    destination: accounts[destinationIndex!]!,
    authority: accounts[authority]!,
    amount: mint.data.readBigUInt64LE(1).toString(),
  };
}

function verifyLegacyMintCredit(
  source: LegacySourceEvent & { amount: string },
  beneficiary: string,
  kind: "deposit" | "withdrawal",
  evidence: LegacyCreditEvidence,
  expected: LegacyDepositCreditExpectation,
): string {
  signature(source.signature);
  const eventId = legacyDepositEventId(source);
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

  const { accounts, signerCount, signatures, outer, markers, mints } =
    readCompiledMintEvidence(result, meta);
  const isRemint = kind === "withdrawal";
  const memo = isRemint ? remintMemo : depositMemo;
  if (markers.length !== 1 || !markers[0]!.instruction.outer ||
      markers[0]!.memo !== `${memo}${eventId}`)
    throw invalidEvidence(`Expected exactly one top-level memo for the source ${kind}.`);

  const mint = requireSingleMint(mints);
  const [mintIndex, destinationIndex, authorityIndex] = mint.instruction.accounts;
  const recipientAta = tokenAddress(
    new PublicKey(beneficiary),
    new PublicKey(expected.channelMint),
    new PublicKey(expected.tokenProgram),
  ).toBase58();
  if (mint.instruction.program !== expected.tokenProgram ||
      mint.instruction.accounts.length !== 3 ||
      mintIndex === undefined || accounts[mintIndex] !== expected.channelMint ||
      destinationIndex === undefined || accounts[destinationIndex] !== recipientAta ||
      authorityIndex === undefined || authorityIndex >= signerCount ||
      accounts[authorityIndex] !== expected.mintAuthority ||
      mint.data.readBigUInt64LE(1) !== amount(source.amount))
    throw invalidEvidence(isRemint
      ? "The MintTo differs from the reviewed withdrawal remint."
      : "The MintTo differs from the reviewed deposit credit.");

  if (isRemint || meta.innerInstructions == null)
    verifyMintHelpers(outer, accounts, mint.instruction, expected, isRemint
      ? { initiator: beneficiary, ata: recipientAta }
      : undefined);
  return signatures[0]!;
}

export function verifyLegacyDepositCredit(
  deposit: LegacySourceEvent & { recipient: string; amount: string },
  evidence: LegacyCreditEvidence,
  expected: LegacyDepositCreditExpectation,
): string {
  return verifyLegacyMintCredit(deposit, deposit.recipient, "deposit", evidence, expected);
}

export function verifyLegacyWithdrawalRemint(
  withdrawal: LegacySourceEvent & { initiator: string; amount: string },
  evidence: LegacyCreditEvidence,
  expected: LegacyDepositCreditExpectation,
): string {
  return verifyLegacyMintCredit(withdrawal, withdrawal.initiator, "withdrawal", evidence, expected);
}
