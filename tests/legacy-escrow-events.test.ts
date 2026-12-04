import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { readLegacyEscrowEvents } from "../src/legacy-escrow-events.js";
import { encode58 } from "../src/vault.js";

const key = (value: number) => new PublicKey(Buffer.alloc(32, value));
const program = key(7);
const seed = key(8);
const mint = key(9);
const user = key(10);
const recipient = key(11);
const payer = key(12);
const foreign = key(13);
const admin = key(14);
const signature = encode58(Buffer.alloc(64, 17));
const tag = Buffer.from("e445a52e51cb9a1d", "hex");
const [instance] = PublicKey.findProgramAddressSync(
  [Buffer.from("instance"), seed.toBuffer()],
  program,
);
const [allowedMint] = PublicKey.findProgramAddressSync(
  [Buffer.from("allowed_mint"), instance.toBuffer(), mint.toBuffer()],
  program,
);
const [authority] = PublicKey.findProgramAddressSync(
  [Buffer.from("event_authority")],
  program,
);
const scope = {
  programId: program.toBase58(),
  instance: instance.toBase58(),
  instanceSeed: seed.toBase58(),
  mint: mint.toBase58(),
};
const keys = [
  payer, user, instance, allowedMint, recipient, foreign, admin,
  SystemProgram.programId, program, authority, mint,
].map((value) => value.toBase58());

function compiled(
  programId: PublicKey,
  accounts: PublicKey[],
  data: Buffer,
  stackHeight: number | null,
) {
  const index = (value: PublicKey) => {
    const found = keys.indexOf(value.toBase58());
    assert.ok(found >= 0);
    return found;
  };
  return {
    programIdIndex: index(programId),
    accounts: accounts.map(index),
    data: data.length ? encode58(data) : "",
    stackHeight,
  };
}

type WireInstruction = ReturnType<typeof compiled>;

function amount(value: bigint) {
  const data = Buffer.alloc(8);
  data.writeBigUInt64LE(value);
  return data;
}

function depositInstruction(stackHeight: number | null = null) {
  return compiled(
    program,
    [
      payer, user, instance, mint, allowedMint, foreign, foreign,
      SystemProgram.programId, foreign, foreign, authority, program,
    ],
    Buffer.concat([Buffer.from([6]), amount(1000n), Buffer.from([1]), recipient.toBuffer()]),
    stackHeight,
  );
}

function depositEvent(
  credited: bigint,
  stackHeight: number | null = 2,
  destination = recipient,
) {
  return compiled(
    program,
    [authority],
    Buffer.concat([
      tag, Buffer.from([6]), seed.toBuffer(), user.toBuffer(),
      amount(credited), destination.toBuffer(), mint.toBuffer(),
    ]),
    stackHeight,
  );
}

function gateInstruction(type: 1 | 2, flags: Buffer) {
  const accounts = [payer, admin, instance, mint, allowedMint];
  if (type === 1) accounts.push(foreign, SystemProgram.programId, foreign, foreign);
  if (type === 2 && flags.length === 0) accounts.push(SystemProgram.programId);
  accounts.push(authority, program);
  return compiled(program, accounts, Buffer.concat([Buffer.from([type]), flags]), null);
}

function gateEvent(type: 1 | 2, data: Buffer) {
  return compiled(
    program,
    [authority],
    Buffer.concat([tag, Buffer.from([type]), seed.toBuffer(), mint.toBuffer(), data]),
    2,
  );
}

function blockRecord(top: WireInstruction[], groups: WireInstruction[][], v0 = false) {
  return {
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: v0 ? keys.slice(0, -2) : keys,
        instructions: top,
        ...(v0 ? {
          addressTableLookups: [{
            accountKey: foreign.toBase58(),
            writableIndexes: [2],
            readonlyIndexes: [8],
          }],
        } : {}),
      },
    },
    meta: {
      err: null,
      innerInstructions: groups.map((instructions, index) => ({ instructions, index })),
      ...(v0 ? {
        loadedAddresses: { writable: keys.slice(-2, -1), readonly: keys.slice(-1) },
      } : {}),
    },
    version: v0 ? 0 : "legacy",
  };
}

test("extracts net deposit credit and modern, historical and reopened mint gates", () => {
  const modern = Buffer.from([1, 0]);
  const historical = Buffer.alloc(0);
  const transactions = blockRecord(
    [depositInstruction(), gateInstruction(2, modern), gateInstruction(2, historical), gateInstruction(1, Buffer.from([9]))],
    [[depositEvent(970n)], [gateEvent(2, modern)], [gateEvent(2, historical)], [gateEvent(1, Buffer.alloc(26))]],
    true,
  );
  const position = { signature, slot: 800, transactionIndex: 5, innerIndex: null };
  assert.deepEqual(readLegacyEscrowEvents(transactions, 800, 5, scope), [
    {
      ...position, instructionIndex: 0, kind: "deposit",
      user: user.toBase58(), recipient: recipient.toBase58(), amount: "970",
    },
    {
      ...position, instructionIndex: 1, kind: "gate",
      depositsBlocked: true, withdrawalsBlocked: false,
    },
    {
      ...position, instructionIndex: 2, kind: "gate",
      depositsBlocked: true, withdrawalsBlocked: true,
    },
    {
      ...position, instructionIndex: 3, kind: "gate",
      depositsBlocked: false, withdrawalsBlocked: false,
    },
  ]);
});

test("keys a CPI deposit by the absolute position of its invocation, not the event", () => {
  const outer = compiled(foreign, [], Buffer.alloc(0), null);
  const sibling = compiled(foreign, [], Buffer.alloc(0), 2);
  const transaction = blockRecord([outer, outer], [
    [],
    [depositInstruction(2), depositEvent(901n, 3), sibling, depositInstruction(2), depositEvent(902n, 3)],
  ]);
  const events = readLegacyEscrowEvents(transaction, 800, 5, scope);
  assert.deepEqual(
    events.map(({ kind, instructionIndex, innerIndex, ...payment }) => ({
      kind, instructionIndex, innerIndex, amount: "amount" in payment ? payment.amount : null,
    })),
    [
      { kind: "deposit", instructionIndex: 1, innerIndex: 0, amount: "901" },
      { kind: "deposit", instructionIndex: 1, innerIndex: 3, amount: "902" },
    ],
  );
});

test("fails closed on incomplete, ambiguous or inconsistent deposit evidence", () => {
  const deposit = depositInstruction();
  const event = depositEvent(970n);
  const outer = compiled(foreign, [], Buffer.alloc(0), null);
  const badWitnesses = [
    { tx: blockRecord([deposit], [[]]), reason: /missing or ambiguous/ },
    { tx: blockRecord([deposit], [[event, event]]), reason: /missing or ambiguous/ },
    { tx: blockRecord([deposit], [[depositEvent(1001n)]]), reason: /differs/ },
    { tx: blockRecord([deposit], [[depositEvent(970n, 2, user)]]), reason: /differs/ },
    { tx: blockRecord([deposit], [[{ ...event, accounts: [0] }]]), reason: /wrong event authority/ },
    { tx: blockRecord([outer], [[event]]), reason: /unpaired/ },
    { tx: blockRecord([outer], [[depositInstruction(null), depositEvent(970n, null)]]), reason: /missing stack height/ },
    { tx: blockRecord([gateInstruction(2, Buffer.from([1, 0]))], [[gateEvent(2, Buffer.from([0, 0]))]]), reason: /gates differ/ },
  ];
  for (const { tx, reason } of badWitnesses)
    assert.throws(() => readLegacyEscrowEvents(tx, 800, 5, scope), reason);
  const loaded = blockRecord([deposit], [[event]], true);
  delete loaded.meta.loadedAddresses;
  assert.throws(() => readLegacyEscrowEvents(loaded, 800, 5, scope), /missing loaded addresses/);
});

test("ignores a failed transaction and rejects unsupported confidential activity only in scope", () => {
  assert.deepEqual(
    readLegacyEscrowEvents({ meta: { err: { InstructionError: [0, "Custom"] } } }, 800, 5, scope),
    [],
  );
  assert.throws(
    () => readLegacyEscrowEvents({ meta: {} }, 800, 5, scope),
    /missing transaction result/,
  );
  const confidential = compiled(program, [payer, user, instance, mint], Buffer.from([13]), null);
  assert.throws(
    () => readLegacyEscrowEvents(blockRecord([confidential], [[]]), 800, 5, scope),
    /confidential escrow activity/,
  );
  const differentMint = compiled(program, [payer, user, instance, foreign], Buffer.from([13]), null);
  assert.deepEqual(readLegacyEscrowEvents(blockRecord([differentMint], [[]]), 800, 5, scope), []);
});
