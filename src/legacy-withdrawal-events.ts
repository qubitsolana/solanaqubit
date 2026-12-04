import { PublicKey, SystemProgram } from "@solana/web3.js";
import { decode58 } from "./encoding.js";
import { readLegacyArchiveTransactionVersion } from "./legacy-archive-transaction-version.js";
import { ASSOCIATED_PROGRAM, tokenAddress } from "./vault.js";

export type LegacyWithdrawalScope = {
  programId: string;
  mint: string;
  tokenProgram: string;
};

export type LegacyWithdrawalEvent = {
  signature: string;
  slot: number;
  transactionIndex: number;
  instructionIndex: number;
  innerIndex: number | null;
  initiator: string;
  recipient: string;
  amount: string;
};

type Instruction = {
  program: string;
  indexes: number[];
  accounts: string[];
  data: unknown;
  depth: number | null;
};

function demand(condition: unknown, reason: string): asserts condition {
  if (!condition) {
    throw new Error(`Invalid legacy withdrawal evidence: ${reason}.`);
  }
}

function object(value: unknown, reason: string): Record<string, unknown> {
  demand(value && typeof value === "object" && !Array.isArray(value), reason);
  return value as Record<string, unknown>;
}

function array(value: unknown, reason: string): unknown[] {
  demand(Array.isArray(value), reason);
  return value;
}

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= 0 && value <= max;
}

function publicKey(value: unknown): string {
  demand(typeof value === "string" && value.length <= 44, "invalid account key");
  try {
    demand(new PublicKey(value).toBase58() === value, "noncanonical account key");
  } catch {
    throw new Error("Invalid legacy withdrawal evidence: invalid account key.");
  }
  return value;
}

function bytes(value: unknown, limit: number, reason: string): Buffer {
  demand(typeof value === "string", reason);
  if (value === "") return Buffer.alloc(0);
  try {
    return decode58(value, limit);
  } catch {
    throw new Error(`Invalid legacy withdrawal evidence: ${reason}.`);
  }
}

function instruction(raw: unknown, keys: string[]): Instruction {
  const value = object(raw, "expected a compiled instruction");
  const index = (position: unknown) => {
    demand(integer(position) && position < keys.length, "invalid instruction account index");
    return position;
  };
  const program = keys[index(value.programIdIndex)]!;
  const indexes = array(value.accounts, "missing instruction accounts").map(index);
  const depth = value.stackHeight ?? null;
  demand(depth === null || (integer(depth) && depth > 0), "invalid instruction stack height");
  return {
    program,
    indexes,
    accounts: indexes.map((position) => keys[position]!),
    data: value.data,
    depth,
  };
}

function checkRepresentedBurn(
  withdraw: Instruction,
  innerIndex: number | null,
  group: Instruction[],
  tokenProgram: string,
  amount: bigint,
): Instruction {
  let subtree = group;
  if (innerIndex !== null) {
    const depth = withdraw.depth;
    demand(depth !== null && depth >= 2, "missing withdrawal CPI stack height");
    subtree = [];
    for (const candidate of group.slice(innerIndex + 1)) {
      demand(candidate.depth !== null, "missing stack height in withdrawal subtree");
      if (candidate.depth <= depth) break;
      if (candidate.depth === depth + 1) subtree.push(candidate);
    }
  }
  const burns = subtree.flatMap((candidate) => {
    if (candidate.program !== tokenProgram ||
        (innerIndex === null && candidate.depth !== null && candidate.depth !== 2))
      return [];
    const data = bytes(candidate.data, 1_700, "invalid token instruction data");
    return data[0] === 8 || data[0] === 15 ? [{ candidate, data }] : [];
  });
  demand(burns.length === 1, "missing or ambiguous token burn");
  const { candidate, data } = burns[0]!;
  const [user, mint, source] = withdraw.accounts;
  demand(
    candidate.accounts.length === 3 && candidate.accounts[0] === source &&
      candidate.accounts[1] === mint && candidate.accounts[2] === user &&
      data.length === 9 && data[0] === 8 && data.readBigUInt64LE(1) === amount,
    "token burn differs from the withdrawal",
  );
  return candidate;
}

/**
 * Reads compiled JSON transactions from an independently verified private-chain
 * block. For a pinned legacy writer that records null innerInstructions, a
 * successful known withdrawal supplies its principal from the instruction.
 * The caller reconciles any supply changes that the writer did not record.
 */
export function readLegacyWithdrawalEvents(
  transaction: unknown,
  slot: number,
  transactionIndex: number,
  scope: LegacyWithdrawalScope,
): LegacyWithdrawalEvent[] {
  demand(integer(slot) && integer(transactionIndex), "invalid block coordinate");
  const record = object(transaction, "missing block transaction");
  const meta = object(record.meta, "missing transaction metadata");
  demand(Object.hasOwn(meta, "err"), "missing transaction result");
  if (meta.err !== null) {
    demand(typeof meta.err === "string" || (meta.err && typeof meta.err === "object"), "invalid transaction result");
    return [];
  }
  if (meta.status !== undefined) {
    const status = object(meta.status, "invalid execution status");
    demand(Object.hasOwn(status, "Ok") && status.Ok === null && !Object.hasOwn(status, "Err"), "contradictory execution status");
  }
  const envelope = object(record.transaction, "missing transaction envelope");
  const message = object(envelope.message, "missing compiled message");
  readLegacyArchiveTransactionVersion(record.version, message, meta);
  // The private withdrawal writer uses only static account keys, including on v0.
  if (message.addressTableLookups != null)
    demand(array(message.addressTableLookups, "invalid address table lookups").length === 0, "private transaction has address table lookups");
  if (meta.loadedAddresses != null) {
    const loaded = object(meta.loadedAddresses, "invalid loaded addresses");
    demand(
      array(loaded.writable, "invalid loaded writable addresses").length === 0 &&
        array(loaded.readonly, "invalid loaded readonly addresses").length === 0,
      "private transaction has loaded addresses",
    );
  }
  const keys = array(message.accountKeys, "missing static account keys").map(publicKey);
  demand(keys.length > 0 && keys.length <= 256, "invalid static account key count");
  const program = publicKey(scope.programId);
  const mint = publicKey(scope.mint);
  const tokenProgram = publicKey(scope.tokenProgram);
  if (!keys.includes(mint)) return [];

  const top = array(message.instructions, "missing top-level instructions")
    .map((raw) => instruction(raw, keys));
  // Direct token burns change supply without creating a withdrawal to pay.
  for (const ix of top) {
    if (ix.program === tokenProgram && ix.accounts[1] === mint) {
      const data = bytes(ix.data, 5_600, "invalid token instruction data");
      demand(data[0] !== 8 && data[0] !== 15, "direct burn requires separate supply reconciliation");
    }
  }
  const recordsInner = meta.innerInstructions != null;
  const groups = new Map<number, Instruction[]>();
  if (recordsInner) {
    for (const raw of array(meta.innerInstructions, "invalid private inner instructions")) {
      const group = object(raw, "invalid inner instruction group");
      demand(integer(group.index) && group.index < top.length && !groups.has(group.index), "invalid inner instruction group index");
      groups.set(group.index, array(group.instructions, "missing inner instructions")
        .map((item) => instruction(item, keys)));
    }
  }
  const scopedBurns = [...groups.values()].flat().filter((ix) => {
    if (ix.program !== tokenProgram || ix.accounts[1] !== mint) return false;
    const data = bytes(ix.data, 1_700, "invalid token instruction data");
    return data[0] === 8 || data[0] === 15;
  });
  if (!keys.includes(program)) {
    demand(scopedBurns.length === 0, "recorded scoped token burn has no withdrawal");
    return [];
  }
  demand(Object.hasOwn(meta, "innerInstructions"), "missing private inner instruction field");

  const header = object(message.header, "missing signer header");
  const signerCount = header.numRequiredSignatures;
  demand(integer(signerCount, keys.length) && signerCount > 0, "invalid signer count");
  const required = signerCount;
  demand(
    integer(header.numReadonlySignedAccounts, required - 1) &&
      integer(header.numReadonlyUnsignedAccounts, keys.length - required),
    "invalid signer header",
  );
  const signatures = array(envelope.signatures, "missing transaction signatures");
  demand(signatures.length === required, "signature count differs from signer header");
  for (const signature of signatures) {
    const decoded = bytes(signature, 88, "invalid transaction signature");
    demand(decoded.length === 64 && decoded.some((value) => value !== 0), "invalid transaction signature");
  }
  const signature = signatures[0] as string;

  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdraw_config"), new PublicKey(mint).toBuffer()],
    new PublicKey(program),
  );
  const events: LegacyWithdrawalEvent[] = [];
  const pairedBurns = new Set<Instruction>();
  function read(
    ix: Instruction,
    instructionIndex: number,
    innerIndex: number | null,
    group: Instruction[],
  ) {
    if (ix.program !== program) return;
    const data = bytes(ix.data, 5_600, "invalid withdrawal instruction data");
    const discriminator = data[0];
    demand(
      discriminator === 0 || discriminator === 1 || discriminator === 2 ||
        !ix.accounts.includes(mint),
      "unrecognized scoped withdrawal instruction",
    );
    demand(ix.accounts.length >= 2, "missing withdrawal mint account");
    if (ix.accounts[1] !== mint) return;
    // The only non-burning instruction sets the config used by later burns.
    if (discriminator === 1) {
      demand(
        ix.accounts.length === 4 && ix.accounts[2] === config.toBase58() &&
          ix.accounts[3] === SystemProgram.programId.toBase58() &&
          (data.length === 57 || (data.length === 58 && (data[57] === 0 || data[57] === 1))),
        "invalid withdraw configuration instruction",
      );
      return;
    }
    demand(discriminator !== 2, "confidential withdrawal requires separate release reconciliation");
    demand(
      ix.accounts.length === 5 ||
        (ix.accounts.length === 7 && ix.accounts[5] === config.toBase58()),
      "invalid withdrawal account layout",
    );
    const initiator = ix.accounts[0]!;
    demand(
      ix.indexes[0]! < required && PublicKey.isOnCurve(new PublicKey(initiator).toBytes()),
      "withdrawal initiator is not a static transaction signer",
    );
    demand(
      ix.accounts[3] === tokenProgram && ix.accounts[4] === ASSOCIATED_PROGRAM.toBase58() &&
        ix.accounts[2] === tokenAddress(new PublicKey(initiator), new PublicKey(mint), new PublicKey(tokenProgram)).toBase58(),
      "withdrawal source is not the initiator's expected token account",
    );
    const option = data[9];
    demand(
      (data.length === 10 && option === 0) || (data.length === 42 && option === 1),
      "invalid withdrawal amount or destination encoding",
    );
    const amount = data.readBigUInt64LE(1);
    demand(amount > 0n, "withdrawal amount must be positive");
    if (recordsInner) {
      const burn = checkRepresentedBurn(ix, innerIndex, group, tokenProgram, amount);
      demand(!pairedBurns.has(burn), "recorded token burn matches multiple withdrawals");
      pairedBurns.add(burn);
    }
    const recipient = option === 1 ? new PublicKey(data.subarray(10)).toBase58() : initiator;
    events.push({
      signature, slot, transactionIndex, instructionIndex, innerIndex,
      initiator, recipient, amount: amount.toString(),
    });
  }
  for (const [instructionIndex, ix] of top.entries()) {
    if (!recordsInner && ix.program !== program)
      demand(
        !(ix.accounts.includes(program) && ix.accounts.includes(mint)),
        "missing CPI evidence for a possible scoped withdrawal",
      );
    const group = groups.get(instructionIndex) ?? [];
    read(ix, instructionIndex, null, group);
    for (const [innerIndex, child] of group.entries()) read(child, instructionIndex, innerIndex, group);
  }
  demand(scopedBurns.every((burn) => pairedBurns.has(burn)), "recorded scoped token burn has no withdrawal");
  return events;
}
