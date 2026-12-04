import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { readLegacyReleaseEvents } from "../src/legacy-release-proof.js";
import { ASSOCIATED_PROGRAM, encode58, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

const memoProgram = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const token2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const amount = 9_007_199_254_740_997n;
const nonce = 9_007_199_254_740_999n;

function fixture(tokenProgram = TOKEN_PROGRAM) {
  const [program, seed, mint, operator, payer, initiator, recipient, wrapper] =
    Array.from({ length: 8 }, () => Keypair.generate().publicKey) as
      [PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey, PublicKey];
  const pda = (name: string, ...keys: PublicKey[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(name), ...keys.map((key) => key.toBuffer())], program)[0];
  const instance = pda("instance", seed);
  const bitmap = pda("withdrawal_bitmap", instance);
  const eventAuthority = pda("event_authority");
  const userAta = tokenAddress(recipient, mint, tokenProgram);
  const vaultAta = tokenAddress(instance, mint, tokenProgram);
  const releaseAccounts = [
    payer, operator, instance, bitmap, pda("operator", instance, operator),
    mint, pda("allowed_mint", instance, mint), userAta, vaultAta, tokenProgram,
    ASSOCIATED_PROGRAM, eventAuthority, program, new PublicKey(memoProgram),
    pda("allowed_wallet", instance, recipient), pda("allowed_wallet", instance, initiator),
  ];
  const scope = {
    programId: program.toBase58(),
    instance: instance.toBase58(),
    instanceSeed: seed.toBase58(),
    mint: mint.toBase58(),
    tokenProgram: tokenProgram.toBase58(),
  };
  const accountKeys: string[] = [];
  const accountIndex = (key: PublicKey) => {
    const address = key.toBase58();
    const index = accountKeys.indexOf(address);
    return index >= 0 ? index : accountKeys.push(address) - 1;
  };
  function ix(programKey: PublicKey, accounts: PublicKey[], data: Buffer, stackHeight: number | null) {
    return {
      programIdIndex: accountIndex(programKey),
      accounts: accounts.map(accountIndex),
      data: encode58(data),
      stackHeight,
    };
  }
  const makeRelease = (released: bigint, releaseNonce: bigint, depth: number) => {
    const data = Buffer.alloc(81);
    data[0] = 7;
    data.writeBigUInt64LE(released, 1);
    recipient.toBuffer().copy(data, 9);
    data.writeBigUInt64LE(releaseNonce, 41);
    initiator.toBuffer().copy(data, 49);
    const event = Buffer.alloc(145);
    event.writeBigUInt64LE(0x1d9acb512ea545e4n);
    event[8] = 7;
    seed.toBuffer().copy(event, 9);
    operator.toBuffer().copy(event, 41);
    event.writeBigUInt64LE(released, 73);
    recipient.toBuffer().copy(event, 81);
    mint.toBuffer().copy(event, 113);
    return {
      release: ix(program, releaseAccounts, data, depth),
      debit: ix(tokenProgram, [vaultAta, mint, userAta, instance], Buffer.from([12]), depth + 1),
      event: ix(program, [eventAuthority], event, depth + 1),
      data,
      eventData: event,
    };
  };
  const first = makeRelease(amount, nonce, 1);
  const signature = encode58(Buffer.alloc(64, 3));
  const transaction = {
    transaction: {
      signatures: [signature],
      message: { accountKeys, instructions: [first.release] },
    },
    meta: {
      err: null as unknown,
      innerInstructions: [{ index: 0, instructions: [first.debit, first.event] }],
    },
  };
  const expected = {
    signature,
    slot: 65,
    transactionIndex: 4,
    instructionIndex: 0,
    innerIndex: null,
    nonce: nonce.toString(),
    initiator: initiator.toBase58(),
    recipient: recipient.toBase58(),
    amount: amount.toString(),
  };
  const read = () => readLegacyReleaseEvents(transaction, 65, 4, scope);
  return { first, transaction, expected, read, scope, ix, makeRelease, wrapper, accountIndex };
}

test("reads an authenticated modern release without losing u64 precision", () => {
  const f = fixture();
  assert.deepEqual(f.read(), [f.expected]);
  assert.notEqual(f.expected.initiator, f.expected.recipient);
});

test("release amount is the authenticated escrow debit on a transfer-fee mint", () => {
  const f = fixture(token2022);
  const meta = {
    ...f.transaction.meta,
    preTokenBalances: [
      { accountIndex: f.first.release.accounts[8], uiTokenAmount: { amount: amount.toString() } },
      { accountIndex: f.first.release.accounts[7], uiTokenAmount: { amount: "0" } },
    ],
    postTokenBalances: [
      { accountIndex: f.first.release.accounts[8], uiTokenAmount: { amount: "0" } },
      { accountIndex: f.first.release.accounts[7], uiTokenAmount: { amount: String(amount - 10n) } },
    ],
  };
  assert.deepEqual(readLegacyReleaseEvents({ ...f.transaction, meta }, 65, 4, f.scope), [f.expected]);
  f.first.eventData.writeBigUInt64LE(amount - 10n, 73);
  f.first.event.data = encode58(f.first.eventData);
  assert.throws(f.read, /ReleaseFundsEvent differs/);
});

test("uses flattened CPI position and pairs only a release's own direct event", () => {
  const f = fixture();
  f.transaction.transaction.message.instructions = [f.ix(f.wrapper, [], Buffer.from([3]), 1)];
  const a = f.makeRelease(amount, nonce, 2);
  const b = f.makeRelease(100n, nonce + 1n, 2);
  f.transaction.meta.innerInstructions[0]!.instructions =
    [a.release, a.debit, a.event, b.release, b.debit, b.event];
  assert.deepEqual(f.read(), [
    { ...f.expected, innerIndex: 0 },
    { ...f.expected, innerIndex: 3, nonce: String(nonce + 1n), amount: "100" },
  ]);
  a.event.stackHeight = 2;
  assert.throws(f.read, /escrow self-CPI event/);
});

test("rejects a mismatched bitmap, mint token program, or self-CPI authority", () => {
  const f = fixture();
  const bitmapIndex = f.first.release.accounts[3]!;
  const foreign = f.accountIndex(Keypair.generate().publicKey);
  f.first.release.accounts[3] = foreign;
  assert.throws(f.read, /accounts differ/);
  f.first.release.accounts[3] = bitmapIndex;
  const tokenIndex = f.first.release.accounts[9]!;
  f.first.release.accounts[9] = foreign;
  assert.throws(f.read, /accounts differ/);
  f.first.release.accounts[9] = tokenIndex;
  f.first.event.accounts[0] = foreign;
  assert.throws(f.read, /wrong event authority/);
});

test("ignores failed or unrelated releases and rejects unsupported relevant evidence", () => {
  const f = fixture();
  assert.deepEqual(
    readLegacyReleaseEvents(f.transaction, 65, 4, { ...f.scope, mint: Keypair.generate().publicKey.toBase58() }),
    [],
  );
  f.transaction.meta.err = { InstructionError: [0, "InvalidArgument"] };
  assert.deepEqual(f.read(), []);
  f.transaction.meta.err = null;
  const modern = f.first.release.data;
  f.first.release.data = encode58(f.first.data.subarray(0, 49));
  assert.throws(f.read, /historical or malformed ReleaseFunds/);
  f.first.release.data = encode58(Buffer.from([14]));
  assert.throws(f.read, /confidential release/);
  f.first.release.data = modern;
  f.first.event.stackHeight = null;
  assert.throws(f.read, /invalid release CPI stack height/);
});

test("rejects a duplicated or unpaired release event", () => {
  const f = fixture();
  const inner = f.transaction.meta.innerInstructions[0]!.instructions;
  inner.push(f.first.event);
  assert.throws(f.read, /ambiguous escrow self-CPI event/);
  inner.pop();
  f.transaction.transaction.message.instructions = [f.ix(f.wrapper, [], Buffer.from([1]), 1)];
  assert.throws(f.read, /unpaired release self-CPI event/);
});
