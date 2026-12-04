import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { readLegacyWithdrawalEvents } from "../src/legacy-withdrawal-events.js";
import {
  ASSOCIATED_PROGRAM, encode58, TOKEN_PROGRAM, tokenAddress,
} from "../src/vault.js";

const key = (value: number) => new PublicKey(Buffer.alloc(32, value));
const program = key(7);
const mint = key(8);
const recipient = key(9);
const treasury = key(10);
const foreign = key(11);
const payer = Keypair.fromSeed(Buffer.alloc(32, 21)).publicKey;
const user = Keypair.fromSeed(Buffer.alloc(32, 22)).publicKey;
const token2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const [config] = PublicKey.findProgramAddressSync(
  [Buffer.from("withdraw_config"), mint.toBuffer()],
  program,
);
const signature = encode58(Buffer.alloc(64, 17));
const signer = encode58(Buffer.alloc(64, 18));
const position = { signature, slot: 808, transactionIndex: 6 };

function u64(value: bigint): Buffer {
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(value);
  return result;
}

function fixture(tokenProgram = token2022) {
  const source = tokenAddress(user, mint, tokenProgram);
  const keys = [
    payer, user, source, mint, config, treasury, tokenProgram,
    ASSOCIATED_PROGRAM, program, foreign, SystemProgram.programId,
  ].map((value) => value.toBase58());
  const scope = {
    programId: program.toBase58(),
    mint: mint.toBase58(),
    tokenProgram: tokenProgram.toBase58(),
  };
  function compiled(
    programId: PublicKey,
    accounts: PublicKey[],
    data: Buffer,
    stackHeight: number | null = null,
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
  function withdrawal(
    amount: bigint,
    destination?: PublicKey,
    historical = false,
    stackHeight: number | null = null,
  ) {
    const accounts = [user, mint, source, tokenProgram, ASSOCIATED_PROGRAM];
    if (!historical) accounts.push(config, treasury);
    const option = destination
      ? Buffer.concat([Buffer.from([1]), destination.toBuffer()])
      : Buffer.from([0]);
    return compiled(
      program,
      accounts,
      Buffer.concat([Buffer.from([0]), u64(amount), option]),
      stackHeight,
    );
  }
  type Wire = ReturnType<typeof compiled>;
  function tx(
    instructions: Wire[],
    groups: Wire[][] | null = null,
    version: "legacy" | 0 | 1 = "legacy",
  ) {
    return {
      version,
      transaction: {
        signatures: [signature, signer],
        message: {
          header: {
            numRequiredSignatures: 2,
            numReadonlySignedAccounts: 1,
            numReadonlyUnsignedAccounts: 5,
          },
          accountKeys: keys,
          recentBlockhash: key(19).toBase58(),
          instructions,
          ...(version === 0 ? { addressTableLookups: [] } : {}),
          ...(version === 1 ? {
            transactionConfig: {
              computeUnitLimit: 1_400_000,
              heapSize: null,
              loadedAccountsDataSizeLimit: null,
              priorityFee: null,
            },
          } : {}),
        },
      },
      meta: {
        err: null,
        status: { Ok: null },
        loadedAddresses: { writable: [], readonly: [] },
        innerInstructions: groups?.map((instructions, index) => ({ index, instructions })) ?? null,
      },
    };
  }
  const burn = (value: bigint, depth: number) =>
    compiled(tokenProgram, [source, mint, user], Buffer.concat([Buffer.from([8]), u64(value)]), depth);
  return { scope, source, compiled, withdrawal, tx, burn };
}

test("decodes a historical fee-free withdrawal without private CPI metadata", () => {
  const f = fixture(TOKEN_PROGRAM);
  const exact = 9_007_199_254_740_993n;
  assert.deepEqual(
    readLegacyWithdrawalEvents(f.tx([f.withdrawal(exact, undefined, true)]), 808, 6, f.scope),
    [{
      ...position, instructionIndex: 0, innerIndex: null,
      initiator: user.toBase58(), recipient: user.toBase58(), amount: exact.toString(),
    }],
  );
});

test("decodes the modern private version-1 withdrawal and exact destination", () => {
  const f = fixture();
  const withdrawal = f.withdrawal(100n, recipient);
  const expected = [{
    ...position, instructionIndex: 0, innerIndex: null,
    initiator: user.toBase58(), recipient: recipient.toBase58(), amount: "100",
  }];
  for (const groups of [null, [[f.burn(100n, 2)]]]) {
    const tx = f.tx([withdrawal], groups, 1);
    assert.deepEqual(readLegacyWithdrawalEvents(tx, 808, 6, f.scope), expected);
  }
});

test("rejects malformed v1 withdrawal configuration and lookup accounts", () => {
  const f = fixture();
  const tx = f.tx([f.withdrawal(100n)], null, 1);
  const { transactionConfig, ...message } = tx.transaction.message;
  const withMessage = (fields: Record<string, unknown>) => ({
    ...tx, transaction: { ...tx.transaction, message: { ...message, ...fields } },
  });
  for (const fields of [
    {},
    { transactionConfig: { ...transactionConfig, computeUnitLimit: "1400000" } },
    { transactionConfig: { ...transactionConfig, heapSize: -1 } },
    { transactionConfig: { ...transactionConfig, extraField: null } },
  ]) {
    assert.throws(() => readLegacyWithdrawalEvents(withMessage(fields), 808, 6, f.scope), /config/i);
  }
  assert.throws(
    () => readLegacyWithdrawalEvents(withMessage({ transactionConfig, addressTableLookups: [] }), 808, 6, f.scope),
    /lookup/i,
  );
  const loaded = { ...tx, meta: { ...tx.meta, loadedAddresses: { writable: [foreign.toBase58()], readonly: [] } } };
  assert.throws(() => readLegacyWithdrawalEvents(loaded, 808, 6, f.scope), /loaded/i);
});

test("private v0 withdrawals still reject otherwise valid lookup metadata", () => {
  const f = fixture();
  const tx = f.tx([f.withdrawal(100n)], [[f.burn(100n, 2)]], 0);
  const lookup = { accountKey: foreign.toBase58(), writableIndexes: [], readonlyIndexes: [0] };
  const loadedAddresses = { writable: [], readonly: [recipient.toBase58()] };
  const message = { ...tx.transaction.message, addressTableLookups: [lookup] };
  const withLookup = { ...tx, transaction: { ...tx.transaction, message }, meta: { ...tx.meta, loadedAddresses } };
  assert.throws(() => readLegacyWithdrawalEvents(withLookup, 808, 6, f.scope), /private transaction has address table lookups/);
});

test("checks the recorded principal burn and leaves the fee transfer out of the amount", () => {
  const f = fixture();
  const withdraw = f.withdrawal(100n);
  const fee = f.compiled(
    token2022,
    [f.source, treasury, user],
    Buffer.concat([Buffer.from([3]), u64(6n)]),
    2,
  );
  const tx = f.tx([withdraw], [[fee, f.burn(100n, 2)]], 0);
  const events = readLegacyWithdrawalEvents(tx, 808, 6, f.scope);
  assert.equal(events[0]?.amount, "100");
  assert.throws(
    () => readLegacyWithdrawalEvents(f.tx([withdraw], [[fee, f.burn(106n, 2)]]), 808, 6, f.scope),
    /token burn differs/,
  );
  assert.throws(
    () => readLegacyWithdrawalEvents(f.tx([withdraw], [[]]), 808, 6, f.scope),
    /missing or ambiguous token burn/,
  );
});

test("uses the withdrawal invocation index for a represented CPI", () => {
  const f = fixture();
  const parent = f.compiled(foreign, [program, mint], Buffer.alloc(0));
  const preceding = f.compiled(foreign, [], Buffer.alloc(0), 2);
  const child = f.withdrawal(50n, recipient, false, 2);
  const tx = f.tx([parent], [[preceding, child, f.burn(50n, 3)]]);
  assert.deepEqual(readLegacyWithdrawalEvents(tx, 808, 6, f.scope), [{
    ...position, instructionIndex: 0, innerIndex: 1,
    initiator: user.toBase58(), recipient: recipient.toBase58(), amount: "50",
  }]);
  assert.throws(
    () => readLegacyWithdrawalEvents(f.tx([parent]), 808, 6, f.scope),
    /missing CPI evidence/,
  );
});

test("rejects an unpaired recorded burn even without the withdrawal program", () => {
  const f = fixture();
  const other = f.compiled(foreign, [mint, token2022, f.source, user], Buffer.alloc(0));
  const burn = f.burn(50n, 2);
  const checked = {
    ...burn,
    data: encode58(Buffer.concat([Buffer.from([15]), u64(50n), Buffer.from([6])])),
  };
  for (const unpaired of [burn, checked]) {
    const tx = f.tx([other], [[unpaired]]);
    tx.transaction.message.accountKeys = tx.transaction.message.accountKeys.map(
      (account) => account === f.scope.programId ? key(20).toBase58() : account,
    );
    assert.throws(
      () => readLegacyWithdrawalEvents(tx, 808, 6, f.scope),
      /recorded scoped token burn has no withdrawal/,
    );
  }
  const valid = f.withdrawal(50n);
  assert.throws(
    () => readLegacyWithdrawalEvents(f.tx([valid, other], [[burn], [burn]]), 808, 6, f.scope),
    /recorded scoped token burn has no withdrawal/,
  );
});

test("rejects malformed principal, unauthorized initiators and unaudited burn routes", () => {
  const f = fixture();
  const valid = f.withdrawal(45n);
  const zero = f.withdrawal(0n);
  const wrongAta = { ...valid, accounts: valid.accounts.map((index, i) => i === 2 ? 5 : index) };
  const wrongOption = {
    ...valid, data: encode58(Buffer.concat([Buffer.from([0]), u64(45n), Buffer.from([2])])),
  };
  const unknown = { ...valid, data: encode58(Buffer.from([93])) };
  const confidential = { ...valid, data: encode58(Buffer.concat([Buffer.from([2]), u64(45n), Buffer.from([0])])) };
  for (const [bad, error] of [
    [zero, /must be positive/],
    [wrongAta, /source is not/],
    [wrongOption, /destination encoding/],
    [unknown, /unrecognized scoped/],
    [confidential, /confidential withdrawal/],
    [f.burn(45n, 1), /direct burn/],
  ] as const) {
    assert.throws(() => readLegacyWithdrawalEvents(f.tx([bad]), 808, 6, f.scope), error);
  }
  const unsigned = f.tx([valid]);
  unsigned.transaction.message.header.numRequiredSignatures = 1;
  unsigned.transaction.message.header.numReadonlySignedAccounts = 0;
  unsigned.transaction.signatures.length = 1;
  assert.throws(
    () => readLegacyWithdrawalEvents(unsigned, 808, 6, f.scope),
    /initiator is not a static transaction signer/,
  );
});

test("ignores failed transactions and valid non-burning configuration instructions", () => {
  const f = fixture();
  const configuration = f.compiled(
    program,
    [user, mint, config, SystemProgram.programId],
    Buffer.concat([Buffer.from([1]), Buffer.alloc(57)]),
  );
  assert.deepEqual(readLegacyWithdrawalEvents(f.tx([configuration]), 808, 6, f.scope), []);
  assert.deepEqual(
    readLegacyWithdrawalEvents({ meta: { err: { InstructionError: [0, "Custom"] } } }, 808, 6, f.scope),
    [],
  );
  assert.throws(
    () => readLegacyWithdrawalEvents({ meta: {} }, 808, 6, f.scope),
    /missing transaction result/,
  );
});
