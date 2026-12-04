import { PublicKey, SystemProgram } from "@solana/web3.js";
import { decode58 } from "./encoding.js";
import {
  type LegacyArchiveTransactionVersion,
  readLegacyArchiveTransactionVersion,
} from "./legacy-archive-transaction-version.js";

export type LegacyEscrowScope = {
  programId: string;
  instance: string;
  instanceSeed: string;
  mint: string;
};

type EventPosition = {
  signature: string;
  slot: number;
  transactionIndex: number;
  instructionIndex: number;
  innerIndex: number | null;
};

export type LegacyEscrowEvent = EventPosition & (
  | { kind: "deposit"; user: string; recipient: string; amount: string }
  | { kind: "gate"; depositsBlocked: boolean; withdrawalsBlocked: boolean }
);

type Instruction = {
  program: string;
  accounts: string[];
  data?: Buffer;
  stackHeight: number | null;
};

const eventTag = Buffer.from("e445a52e51cb9a1d", "hex");
const allowMint = 1;
const blockMint = 2;
const deposit = 6;

function demand(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(`Invalid legacy escrow evidence: ${reason}.`);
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
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function publicKey(value: unknown): string {
  demand(typeof value === "string" && value.length <= 44, "invalid account key");
  try {
    demand(new PublicKey(value).toBase58() === value, "noncanonical account key");
  } catch {
    throw new Error("Invalid legacy escrow evidence: invalid account key.");
  }
  return value;
}

function bytes(value: unknown, limit: number, reason: string): Buffer {
  demand(typeof value === "string", reason);
  try {
    return decode58(value, limit);
  } catch {
    throw new Error(`Invalid legacy escrow evidence: ${reason}.`);
  }
}

function accountKeys(
  message: Record<string, unknown>,
  meta: Record<string, unknown>,
  version: LegacyArchiveTransactionVersion,
): string[] {
  const keys = array(message.accountKeys, "missing compiled account keys").map(publicKey);
  const lookups = message.addressTableLookups === undefined && version !== 0
    ? []
    : array(message.addressTableLookups, "missing address table lookups");
  demand(version !== "legacy" || lookups.length === 0, "legacy message has address table lookups");
  let writableCount = 0;
  let readonlyCount = 0;
  for (const raw of lookups) {
    const lookup = object(raw, "invalid address table lookup");
    publicKey(lookup.accountKey);
    const writable = array(lookup.writableIndexes, "invalid writable lookup indexes");
    const readonly = array(lookup.readonlyIndexes, "invalid readonly lookup indexes");
    demand([...writable, ...readonly].every((index) => integer(index, 255)), "invalid address table index");
    writableCount += writable.length;
    readonlyCount += readonly.length;
  }
  if (meta.loadedAddresses === undefined) {
    demand(writableCount === 0 && readonlyCount === 0, "missing loaded addresses");
  } else {
    const loaded = object(meta.loadedAddresses, "invalid loaded addresses");
    const writable = array(loaded.writable, "missing writable loaded addresses").map(publicKey);
    const readonly = array(loaded.readonly, "missing readonly loaded addresses").map(publicKey);
    demand(writable.length === writableCount && readonly.length === readonlyCount, "loaded addresses do not match lookups");
    keys.push(...writable, ...readonly);
  }
  demand(keys.length > 0 && keys.length <= 256, "invalid compiled account key count");
  return keys;
}

function instruction(raw: unknown, keys: string[], escrowProgram: string): Instruction {
  const value = object(raw, "expected a compiled instruction");
  const key = (index: unknown) => {
    demand(integer(index) && index < keys.length, "instruction account is out of bounds");
    return keys[index]!;
  };
  const program = key(value.programIdIndex);
  const accounts = array(value.accounts, "missing compiled instruction accounts").map(key);
  const stackHeight = value.stackHeight ?? null;
  demand(
    stackHeight === null || (integer(stackHeight) && stackHeight > 0),
    "invalid instruction stack height",
  );
  // CPI payloads are bounded to 10,240 bytes, which fit in 14,000 base58 characters.
  const data = program === escrowProgram
    ? bytes(value.data, 14_000, "invalid escrow instruction data")
    : undefined;
  return { program, accounts, data, stackHeight };
}

function eventType(value: Instruction): number | undefined {
  return value.data?.subarray(0, eventTag.length).equals(eventTag)
    ? value.data[8]
    : undefined;
}

function childEvent(
  program: string,
  eventAuthority: string,
  type: number,
  child: Instruction,
  innerIndex: number | null,
  group: Instruction[],
): Instruction {
  let subtree = group;
  if (innerIndex !== null) {
    const depth = child.stackHeight;
    demand(depth !== null && depth >= 2, "missing stack height for escrow CPI");
    const descendants: Instruction[] = [];
    for (const item of group.slice(innerIndex + 1)) {
      demand(item.stackHeight !== null, "missing stack height in escrow CPI subtree");
      if (item.stackHeight <= depth) break;
      if (item.stackHeight === depth + 1) descendants.push(item);
    }
    subtree = descendants;
  }
  const events = subtree.filter((item) =>
    item.program === program &&
    eventType(item) === type &&
    (innerIndex !== null || item.stackHeight === null || item.stackHeight === 2),
  );
  demand(events.length === 1, "missing or ambiguous escrow self-CPI event");
  const event = events[0]!;
  demand(event.accounts.length === 1 && event.accounts[0] === eventAuthority, "wrong event authority");
  return event;
}

function pubkeyAt(data: Buffer, offset: number): string {
  return new PublicKey(data.subarray(offset, offset + 32)).toBase58();
}

function isBoolByte(value: number | undefined): boolean {
  return value === 0 || value === 1;
}

export function readLegacyEscrowTransaction(
  transaction: unknown,
  scope: LegacyEscrowScope,
) {
  const record = object(transaction, "missing block transaction");
  const meta = object(record.meta, "missing transaction metadata");
  demand(Object.hasOwn(meta, "err"), "missing transaction result");
  if (meta.err !== null) {
    demand(typeof meta.err === "string" || (meta.err && typeof meta.err === "object"), "invalid transaction result");
    return null;
  }
  const envelope = object(record.transaction, "missing transaction envelope");
  const message = object(envelope.message, "missing transaction message");
  const version = readLegacyArchiveTransactionVersion(record.version, message, meta);
  const keys = accountKeys(message, meta, version);
  if (!keys.includes(scope.programId) || !keys.includes(scope.instance) || !keys.includes(scope.mint))
    return null;
  const signature = array(envelope.signatures, "missing transaction signatures")[0];
  demand(
    typeof signature === "string" && bytes(signature, 88, "invalid transaction signature").length === 64,
    "invalid transaction signature",
  );
  const program = new PublicKey(scope.programId);
  const seed = new PublicKey(scope.instanceSeed);
  const [instance] = PublicKey.findProgramAddressSync(
    [Buffer.from("instance"), seed.toBuffer()],
    program,
  );
  demand(instance.toBase58() === scope.instance, "wrong escrow instance seed");
  const [allowedMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("allowed_mint"), instance.toBuffer(), new PublicKey(scope.mint).toBuffer()],
    program,
  );
  const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("event_authority")], program);
  const authority = eventAuthority.toBase58();

  const top = array(message.instructions, "missing top-level instructions").map((ix) =>
    instruction(ix, keys, scope.programId),
  );
  const groups = new Map<number, Instruction[]>();
  for (const raw of array(meta.innerInstructions, "missing inner instruction metadata")) {
    const group = object(raw, "invalid inner instruction group");
    demand(integer(group.index) && group.index < top.length && !groups.has(group.index), "invalid inner instruction group index");
    groups.set(group.index, array(group.instructions, "missing inner instructions")
      .map((ix) => instruction(ix, keys, scope.programId)));
  }
  return { signature, program, seed, instance, allowedMint, authority, top, groups };
}

/**
 * Parse an encoding=json, transactionDetails=full getBlock transaction.
 * The caller supplies the independently verified finalized block slot.
 */
export function readLegacyEscrowEvents(
  transaction: unknown,
  slot: number,
  transactionIndex: number,
  scope: LegacyEscrowScope,
): LegacyEscrowEvent[] {
  demand(integer(slot) && integer(transactionIndex), "invalid block coordinate");
  const decoded = readLegacyEscrowTransaction(transaction, scope);
  if (!decoded) return [];
  const { signature, seed, allowedMint, authority, top, groups } = decoded;
  const accepted: LegacyEscrowEvent[] = [];
  const consumed = new Set<Instruction>();
  function read(
    ix: Instruction,
    instructionIndex: number,
    innerIndex: number | null,
    group: Instruction[],
  ) {
    const type = ix.data?.[0];
    if (type !== allowMint && type !== blockMint && type !== deposit &&
        !(type !== undefined && type >= 12 && type <= 17)) return;
    demand(ix.accounts.length >= 3, "missing escrow instance account");
    if (ix.accounts[2] !== scope.instance) return;
    // Confidential release uses mint account 5. Apply/move use 4.
    const mintIndex = type === 14 ? 5 : type >= 15 ? 4 : 3;
    demand(ix.accounts.length > mintIndex, "missing escrow mint account");
    if (ix.accounts[mintIndex] !== scope.mint) return;
    demand(type <= deposit, "confidential escrow activity requires a separate reconciliation");
    demand(ix.accounts[4] === allowedMint.toBase58(), "wrong allowed-mint account");
    const data = ix.data!;
    const historicalBlock = type === blockMint && data.length === 1;
    const eventIndex = type === deposit ? 10 : type === allowMint ? 9 : historicalBlock ? 6 : 5;
    demand(
      ix.accounts[eventIndex] === authority && ix.accounts[eventIndex + 1] === scope.programId,
      "wrong escrow event accounts",
    );
    if (historicalBlock)
      demand(ix.accounts[5] === SystemProgram.programId.toBase58(), "wrong historical BlockMint layout");
    const evidence = childEvent(scope.programId, authority, type, ix, innerIndex, group);
    demand(!consumed.has(evidence), "escrow event is shared by multiple instructions");
    consumed.add(evidence);
    const event = evidence.data!;
    demand(event.length >= 41 && event.subarray(9, 41).equals(seed.toBuffer()), "event instance seed differs");
    const position = { signature, slot, transactionIndex, instructionIndex, innerIndex } as EventPosition;

    if (type === deposit) {
      const recipientTag = data[9];
      demand(data.length >= 10 && isBoolByte(recipientTag), "invalid public deposit arguments");
      if (recipientTag === 1) demand(data.length >= 42, "missing deposit recipient");
      const user = ix.accounts[1]!;
      const recipient = recipientTag === 1 ? pubkeyAt(data, 10) : user;
      demand(event.length === 145, "invalid DepositEvent layout");
      const amount = event.readBigUInt64LE(73);
      demand(
        pubkeyAt(event, 41) === user && pubkeyAt(event, 81) === recipient &&
          pubkeyAt(event, 113) === scope.mint && amount > 0n && amount <= data.readBigUInt64LE(1),
        "DepositEvent differs from its source instruction",
      );
      accepted.push({ ...position, kind: "deposit", user, recipient, amount: amount.toString() });
      return;
    }

    demand(event.length >= 73 && pubkeyAt(event, 41) === scope.mint, "gate event mint differs");
    if (type === allowMint) {
      demand(data.length >= 2 && event.length >= 74, "invalid AllowMint layout");
      demand(event[98] === undefined || event[98] === 0, "confidential mint requires a separate reconciliation");
      accepted.push({ ...position, kind: "gate", depositsBlocked: false, withdrawalsBlocked: false });
      return;
    }
    if (historicalBlock) {
      demand(event.length === 73, "invalid historical BlockMint event layout");
      accepted.push({ ...position, kind: "gate", depositsBlocked: true, withdrawalsBlocked: true });
      return;
    }
    demand(
      data.length === 3 && isBoolByte(data[1]) && isBoolByte(data[2]) &&
        event.length === 75 && event[73] === data[1] && event[74] === data[2],
      "BlockMint gates differ from the emitted event",
    );
    accepted.push({ ...position, kind: "gate", depositsBlocked: data[1] === 1, withdrawalsBlocked: data[2] === 1 });
  }
  for (const [instructionIndex, ix] of top.entries()) {
    const group = groups.get(instructionIndex) ?? [];
    read(ix, instructionIndex, null, group);
    for (const [innerIndex, child] of group.entries()) read(child, instructionIndex, innerIndex, group);
  }
  for (const group of groups.values()) {
    for (const ix of group) {
      const type = eventType(ix);
      const mintAt = type === deposit ? 113 : type === 13 ? 105 : 41;
      if (type !== allowMint && type !== blockMint && type !== deposit && type !== 13) continue;
      if (ix.data!.subarray(9, 41).equals(seed.toBuffer()) &&
          ix.data!.length >= mintAt + 32 && pubkeyAt(ix.data!, mintAt) === scope.mint)
        demand(consumed.has(ix), "unpaired escrow self-CPI event");
    }
  }
  return accepted;
}

export { childEvent, demand, eventType, integer, pubkeyAt };
export type { Instruction as LegacyEscrowInstruction };
