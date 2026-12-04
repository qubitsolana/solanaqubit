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

function projectedTransaction() {
  const balance = (accountIndex: number, amount: string) => ({
    accountIndex, mint: hash("J"), owner: hash("K"), programId: hash("L"),
    uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: "0" },
  });
  return {
    version: 0,
    transaction: {
      signatures: [signature("2"), signature("7"), signature("8")],
      message: {
        accountKeys: [hash("7"), hash("8"), hash("9"), hash("A"), hash("B")],
        header: {
          numRequiredSignatures: 3,
          numReadonlySignedAccounts: 1,
          numReadonlyUnsignedAccounts: 2,
        },
        recentBlockhash: lower.blockhash,
        addressTableLookups: [{ accountKey: hash("C"), writableIndexes: [1, 2], readonlyIndexes: [3, 4] }],
        instructions: [
          { programIdIndex: 3, accounts: [0, 5, 7], data: "2" },
          { programIdIndex: 4, accounts: [1, 6, 8], data: "3" },
        ],
      },
    },
    meta: {
      err: null,
      loadedAddresses: { writable: [hash("D"), hash("E")], readonly: [hash("F"), hash("G")] },
      innerInstructions: [
        { index: 0, instructions: [
          { programIdIndex: 4, accounts: [5, 6], data: "4", stackHeight: 2 },
          { programIdIndex: 3, accounts: [5, 7], data: "5", stackHeight: 3 },
        ] },
        { index: 1, instructions: [{ programIdIndex: 3, accounts: [6, 8], data: "6", stackHeight: 2 }] },
      ],
      preTokenBalances: [balance(5, "9007199254740993"), balance(6, "0")],
      postTokenBalances: [balance(5, "9007199254740992"), balance(6, "1")],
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

test("archive errors report coordinates without accepting a checked address as a signature", () => {
  const [left, right] = archives();
  const first = transaction("2");
  const second = transaction("3");
  second.transaction.signatures[0] = first.transaction.message.accountKeys[0]!;
  left.blocks[0]!.transactions = [first, second];
  right.blocks[0]!.transactions = structuredClone(left.blocks[0]!.transactions);
  assert.throws(() => verifyLegacyCutoverArchive([left, right], expected),
    /canonical first signature.*Archive slot 12, transaction index 1/);

  const changed = transaction("2");
  changed.transaction.message.recentBlockhash = hash("9");
  assert.throws(() => verifyPair(first, changed), /compiled transaction message.*slot 12, transaction index 0/);
});

type ProjectedTransaction = ReturnType<typeof projectedTransaction>;
type ProjectionMutation = (receipt: ProjectedTransaction) => void;

function expectProjectionDifference(mutations: [string, ProjectionMutation][]) {
  const left = projectedTransaction();
  for (const [label, mutate] of mutations) {
    const right = structuredClone(left);
    mutate(right);
    assert.throws(() => verifyPair(left, right), /disagree/, label);
  }
}

test("the first signature cannot conceal different signed messages or address resolution", () => {
  expectProjectionDifference([
    ["signed permissions", ({ transaction }) => { transaction.message.header.numReadonlySignedAccounts = 2; }],
    ["unsigned permissions", ({ transaction }) => { transaction.message.header.numReadonlyUnsignedAccounts = 1; }],
    ["recent blockhash", ({ transaction }) => { transaction.message.recentBlockhash = upper.blockhash; }],
    ["secondary signature", ({ transaction }) => { transaction.signatures[1] = signature("9"); }],
    ["ordered signatures", ({ transaction: { signatures } }) => {
      [signatures[1], signatures[2]] = [signatures[2]!, signatures[1]!];
    }],
    ["ordered static addresses", ({ transaction: { message: { accountKeys } } }) => {
      [accountKeys[3], accountKeys[4]] = [accountKeys[4]!, accountKeys[3]!];
    }],
    ["lookup table address", ({ transaction }) => { transaction.message.addressTableLookups[0]!.accountKey = hash("H"); }],
    ["lookup indexes", ({ transaction }) => { transaction.message.addressTableLookups[0]!.writableIndexes.reverse(); }],
    ["ordered writable loaded addresses", ({ meta }) => { meta.loadedAddresses.writable.reverse(); }],
    ["ordered readonly loaded addresses", ({ meta }) => { meta.loadedAddresses.readonly.reverse(); }],
    ["instruction program", ({ transaction }) => { transaction.message.instructions[0]!.programIdIndex = 4; }],
    ["instruction account order", ({ transaction }) => { transaction.message.instructions[0]!.accounts.reverse(); }],
    ["instruction bytes", ({ transaction }) => { transaction.message.instructions[0]!.data = "7"; }],
    ["instruction order", ({ transaction }) => { transaction.message.instructions.reverse(); }],
  ]);
});

test("archive agreement covers CPI sequence, stack depth and exact token state", () => {
  expectProjectionDifference([
    ["CPI program", ({ meta }) => { meta.innerInstructions[0]!.instructions[0]!.programIdIndex = 3; }],
    ["CPI account order", ({ meta }) => { meta.innerInstructions[0]!.instructions[0]!.accounts.reverse(); }],
    ["CPI bytes", ({ meta }) => { meta.innerInstructions[0]!.instructions[0]!.data = "8"; }],
    ["CPI sequence", ({ meta }) => { meta.innerInstructions[0]!.instructions.reverse(); }],
    ["CPI stack height", ({ meta }) => { meta.innerInstructions[0]!.instructions[1]!.stackHeight = 2; }],
    ["pre-balance base units", ({ meta }) => { meta.preTokenBalances[0]!.uiTokenAmount.amount = "9007199254740994"; }],
    ["post-balance base units", ({ meta }) => { meta.postTokenBalances[0]!.uiTokenAmount.amount = "9007199254740993"; }],
    ["token decimals", ({ meta }) => { meta.preTokenBalances[0]!.uiTokenAmount.decimals = 5; }],
    ["balance mint", ({ meta }) => { meta.preTokenBalances[0]!.mint = hash("M"); }],
    ["balance owner", ({ meta }) => { meta.postTokenBalances[0]!.owner = hash("N"); }],
    ["balance token program", ({ meta }) => { meta.postTokenBalances[0]!.programId = hash("P"); }],
    ["missing balance row", ({ meta }) => { meta.postTokenBalances.pop(); }],
  ]);
});

test("display fields and the storage order of indexed execution records may differ between providers", () => {
  const left = projectedTransaction();
  const right = structuredClone(left);
  const message = {
    ...right.transaction.message,
    instructions: right.transaction.message.instructions.map((ix) => ({ ...ix, stackHeight: 1 })),
  };
  for (const row of right.meta.preTokenBalances) row.uiTokenAmount.uiAmountString = "presentation only";
  right.meta.innerInstructions.reverse();
  right.meta.preTokenBalances.reverse();
  right.meta.postTokenBalances.reverse();
  assert.doesNotThrow(() => verifyPair(left, {
    ...right,
    transaction: { ...right.transaction, message },
    meta: { ...right.meta, logMessages: ["provider display log"], rewards: [{ rewardType: "fee" }] },
  }));
});

test("undefined and null CPI evidence agree, but neither establishes an empty CPI trace", () => {
  const receipt = projectedTransaction();
  const { innerInstructions, ...meta } = receipt.meta;
  const absent = { ...receipt, meta };
  const unavailable = { ...receipt, meta: { ...meta, innerInstructions: null } };
  const empty = { ...receipt, meta: { ...meta, innerInstructions: [] } };
  assert.doesNotThrow(() => verifyPair(absent, unavailable));
  assert.throws(() => verifyPair(absent, empty), /disagree/);
  assert.throws(() => verifyPair(unavailable, empty), /disagree/);
});
