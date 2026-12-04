import { test } from "node:test";
import assert from "node:assert/strict";
import {
  verifyLegacyCutoverArchive,
  type LegacyArchiveWitness,
} from "../src/legacy-cutover-archive.js";

const hash = (digit: string) => "1".repeat(31) + digit;
const signature = (digit: string) => "1".repeat(63) + digit;
const genesisHash = hash("2");
const lower = { slot: 10, blockhash: hash("3") };
const upper = { slot: 21, blockhash: hash("6") };
const expected = { providers: ["Archive A", "Archive B"] as const, genesisHash, lower, upper };

function transaction(digit: string, err: unknown = null) {
  return {
    version: "legacy",
    transaction: {
      signatures: [signature(digit)],
      message: {
        accountKeys: [hash("7")],
        header: {
          numRequiredSignatures: 1,
          numReadonlySignedAccounts: 0,
          numReadonlyUnsignedAccounts: 0,
        },
        instructions: [],
        recentBlockhash: lower.blockhash,
      },
    },
    meta: { err, innerInstructions: [] },
  };
}

function archives(): [LegacyArchiveWitness, LegacyArchiveWitness] {
  const blocks = [
    {
      slot: 12, blockhash: hash("4"), parentSlot: 10, previousBlockhash: lower.blockhash,
      transactions: [transaction("2"), transaction("3", { InstructionError: [0, "InvalidArgument"] })],
    },
    {
      slot: 16, blockhash: hash("5"), parentSlot: 12, previousBlockhash: hash("4"),
      transactions: [],
    },
    {
      ...upper, parentSlot: 16, previousBlockhash: hash("5"),
      transactions: [transaction("4")],
    },
  ];
  return [
    { provider: expected.providers[0], genesisHash, blocks },
    { provider: expected.providers[1], genesisHash, blocks: structuredClone(blocks) },
  ];
}

function versionOneTransaction(priorityFee: number | string = 1_000, computeUnitLimit = 160_000) {
  const legacy = transaction("2");
  return {
    ...legacy,
    version: 1,
    transaction: {
      ...legacy.transaction,
      message: {
        ...legacy.transaction.message,
        transactionConfig: { computeUnitLimit, heapSize: null, loadedAccountsDataSizeLimit: 262_144, priorityFee },
      },
    },
  };
}

function verifyPair(left: unknown, right: unknown) {
  const [a, b] = archives();
  a.blocks[0]!.transactions[0] = left;
  b.blocks[0]!.transactions[0] = right;
  verifyLegacyCutoverArchive([a, b], expected);
}

test("both archives cover the exact anchored interval, including proved skips and an empty block", () => {
  const [a, b] = archives();
  assert.doesNotThrow(() => verifyLegacyCutoverArchive([b, a], expected));
});

test("archive verification requires the independently pinned providers and exact genesis", () => {
  const [a, b] = archives();
  assert.throws(() => verifyLegacyCutoverArchive([a, a], expected), /pinned provider/);
  assert.throws(
    () => verifyLegacyCutoverArchive([a, b], { ...expected, providers: ["Archive A", "archive a"] }),
    /distinct pinned providers/,
  );
  assert.throws(
    () => verifyLegacyCutoverArchive([a, { ...b, genesisHash: hash("9") }], expected),
    /pinned provider or genesis/,
  );
  assert.throws(
    () => verifyLegacyCutoverArchive([a, b], { ...expected, genesisHash: "not-base58" }),
    /valid advancing finalized anchors/,
  );
});

test("missing, stale, noncanonical, and contradictory block coverage fails closed", () => {
  const [a, b] = archives();
  assert.throws(() => verifyLegacyCutoverArchive([
    { ...a, blocks: [] }, { ...b, blocks: [] },
  ], expected), /does not cover/);
  assert.throws(() => verifyLegacyCutoverArchive([
    { ...a, blocks: a.blocks.slice(1) },
    { ...b, blocks: b.blocks.slice(1) },
  ], expected), /finalized parent chain/);
  assert.throws(() => verifyLegacyCutoverArchive([
    { ...a, blocks: a.blocks.slice(0, -1) },
    { ...b, blocks: b.blocks.slice(0, -1) },
  ], expected), /upper anchor/);
  assert.throws(() => verifyLegacyCutoverArchive([
    a, { ...b, blocks: b.blocks.slice(0, -1) },
  ], expected), /disagree on finalized block coverage/);
  assert.throws(() => verifyLegacyCutoverArchive([a, b], {
    ...expected, upper: { ...upper, blockhash: hash("9") },
  }), /upper anchor/);
  assert.throws(() => verifyLegacyCutoverArchive([a, b], {
    ...expected, lower: { ...lower, blockhash: "1" + lower.blockhash },
  }), /valid advancing finalized anchors/);
  assert.throws(() => verifyLegacyCutoverArchive([a, b], {
    ...expected, lower: upper,
  }), /valid advancing finalized anchors/);

  b.blocks[0]!.blockhash = hash("8");
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /disagree on finalized block headers/);
  a.blocks[0]!.previousBlockhash = hash("9");
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /finalized parent chain/);
});

test("ordered first signatures and full transaction records are mandatory", () => {
  const [a, b] = archives();
  b.blocks[0]!.transactions.reverse();
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /transaction sequence/);
  b.blocks[0]!.transactions.reverse();

  const [block] = a.blocks;
  assert.ok(block);
  const replaceFirst = (replacement: unknown) => {
    block.transactions[0] = replacement;
    b.blocks[0]!.transactions[0] = replacement;
  };
  const complete = transaction("2");
  replaceFirst({ ...complete, meta: null });
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /full transactions and metadata/);
  replaceFirst({ ...complete, meta: {} });
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /missing its final result/);
  replaceFirst({ ...complete, transaction: { ...complete.transaction, signatures: [] } });
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /canonical first signature/);
  replaceFirst({ ...complete, transaction: { ...complete.transaction, signatures: [hash("2")] } });
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /canonical first signature/);
  replaceFirst({
    ...complete,
    transaction: { ...complete.transaction, message: { accountKeys: [{ pubkey: hash("7") }], instructions: [] } },
  });
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /compiled getBlock/);
  replaceFirst(transaction("4"));
  assert.throws(() => verifyLegacyCutoverArchive([a, b], expected), /repeats a transaction signature/);
});

test("paired archives agree on v1 inline configuration across exact fee representations", () => {
  assert.doesNotThrow(() => verifyPair(versionOneTransaction(), versionOneTransaction()));
  assert.doesNotThrow(() => verifyPair(versionOneTransaction(1_000), versionOneTransaction("1000")));
  assert.doesNotThrow(() => verifyPair(versionOneTransaction("9007199254740993"), versionOneTransaction("9007199254740993")));
});

test("a matching signature cannot conceal a stale version label or divergent v1 configuration", () => {
  const legacy = transaction("2");
  const reportedAsV0 = {
    ...legacy,
    version: 0,
    transaction: {
      ...legacy.transaction,
      message: { ...legacy.transaction.message, addressTableLookups: [] },
    },
  };
  assert.throws(() => verifyPair(versionOneTransaction(), reportedAsV0), /disagree/);
  assert.throws(() => verifyPair(versionOneTransaction(1_000, 160_000), versionOneTransaction(1_000, 160_001)), /disagree/);
  assert.throws(() => verifyPair(versionOneTransaction("9007199254740992"), versionOneTransaction("9007199254740993")), /disagree/);
});

test("paired archives reject different execution outcomes for the same signature", () => {
  const instructionFailure = transaction("2", { InstructionError: [0, "InvalidArgument"] });
  assert.doesNotThrow(() => verifyPair(instructionFailure, structuredClone(instructionFailure)));
  assert.throws(() => verifyPair(transaction("2"), instructionFailure), /disagree/);
  assert.throws(() => verifyPair(instructionFailure, transaction("2", { InstructionError: [0, { Custom: 17 }] })), /disagree/);
});

test("paired archives accept historical Borsh errors and validate the optional status field", () => {
  const old = { InstructionError: [0, { BorshIoError: "Unknown" }] };
  const current = { InstructionError: [0, "BorshIoError"] };
  const oldReceipt = transaction("2", old);
  const currentReceipt = transaction("2", current);
  assert.doesNotThrow(() => verifyPair(oldReceipt, currentReceipt));
  assert.doesNotThrow(() => verifyPair({ ...oldReceipt, meta: { ...oldReceipt.meta, status: { Err: current } } }, currentReceipt));
  assert.throws(() => verifyPair({ ...oldReceipt, meta: { ...oldReceipt.meta, status: { Ok: null } } }, currentReceipt),
    /contradictory finalized results/);
  assert.throws(() => verifyPair({ ...oldReceipt, meta: { ...oldReceipt.meta, status: { Err: "AccountNotFound" } } }, currentReceipt),
    /contradictory finalized results/);
});

test("older receipts without a version agree with explicitly legacy receipts", () => {
  const explicit = transaction("2");
  const { version, ...historical } = explicit;
  assert.doesNotThrow(() => verifyPair(explicit, historical));
});
