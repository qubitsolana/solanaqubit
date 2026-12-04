import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { readLegacyEscrowEvents } from "../src/legacy-escrow-events.js";
import { encode58 } from "../src/vault.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));
const payer = key(41);
const admin = key(42);
const program = key(43);
const seed = key(44);
const mint = key(45);
const recentBlockhash = key(46);
const [instance] = PublicKey.findProgramAddressSync([Buffer.from("instance"), seed.toBuffer()], program);
const [mintGate] = PublicKey.findProgramAddressSync([Buffer.from("allowed_mint"), instance.toBuffer(), mint.toBuffer()], program);
const [authority] = PublicKey.findProgramAddressSync([Buffer.from("event_authority")], program);
const scope = {
  programId: program.toBase58(), instance: instance.toBase58(), instanceSeed: seed.toBase58(), mint: mint.toBase58(),
};
const signature = encode58(Buffer.alloc(64, 47));

function v1MintGate() {
  const flagBytes = Buffer.from([1, 0]);
  return {
    version: 1,
    transaction: {
      signatures: [signature, encode58(Buffer.alloc(64, 48))],
      message: {
        accountKeys: [payer, admin, instance, mintGate, mint, authority, program].map((account) => account.toBase58()),
        header: { numRequiredSignatures: 2, numReadonlySignedAccounts: 1, numReadonlyUnsignedAccounts: 3 },
        recentBlockhash: recentBlockhash.toBase58(),
        transactionConfig: {
          computeUnitLimit: 160_000, heapSize: null, loadedAccountsDataSizeLimit: 262_144, priorityFee: 5_000,
        },
        instructions: [{
          programIdIndex: 6, accounts: [0, 1, 2, 4, 3, 5, 6],
          data: encode58(Buffer.concat([Buffer.from([2]), flagBytes])), stackHeight: 1,
        }],
      },
    },
    meta: {
      err: null, loadedAddresses: { writable: [] as string[], readonly: [] as string[] },
      innerInstructions: [{ index: 0, instructions: [{
        programIdIndex: 6, accounts: [5], stackHeight: 2,
        data: encode58(Buffer.concat([Buffer.from("e445a52e51cb9a1d02", "hex"), seed.toBuffer(), mint.toBuffer(), flagBytes])),
      }] }],
    },
  };
}

test("v1 compiled escrow receipts use static keys for the scoped instruction and its inner event", () => {
  assert.deepEqual(readLegacyEscrowEvents(v1MintGate(), 21, 4, scope), [{
    kind: "gate", depositsBlocked: true, withdrawalsBlocked: false, signature, slot: 21,
    transactionIndex: 4, instructionIndex: 0, innerIndex: null,
  }]);
});

test("v1 escrow receipts reject missing, contradictory, or imprecise inline configuration", () => {
  const receipt = v1MintGate();
  const { transactionConfig, ...message } = receipt.transaction.message;
  const read = (fields: Record<string, unknown>, version = 1) => readLegacyEscrowEvents(
    { ...receipt, version, transaction: { ...receipt.transaction, message: fields } }, 21, 4, scope,
  );
  assert.throws(() => read(message), /complete v1 inline transaction config/);
  assert.throws(() => read({ ...message, transactionConfig: { ...transactionConfig, computeUnitLimit: 0x1_0000_0000 } }), /exact unsigned integers/);
  assert.throws(() => read({ ...message, transactionConfig: { ...transactionConfig, priorityFee: 2 ** 53 } }), /exact unsigned integers/);
  assert.throws(() => read({ ...message, transactionConfig: { ...transactionConfig, priorityFee: "18446744073709551616" } }), /exact unsigned integers/);
  assert.throws(() => read({ ...message, transactionConfig: { ...transactionConfig, priorityFee: "05000" } }), /exact unsigned integers/);
  assert.throws(() => read({ ...message, transactionConfig: { ...transactionConfig, extra: null } }), /complete v1 inline transaction config/);
  assert.throws(() => read({ ...message, transactionConfig }, 0), /only valid on v1/);
  assert.throws(() => read({ ...message, transactionConfig }, 2), /unsupported legacy archive transaction version/i);
  assert.deepEqual(read({ ...message, transactionConfig: { ...transactionConfig, priorityFee: "18446744073709551615" } }),
    read(receipt.transaction.message));
});

test("v1 escrow receipts reject lookup declarations and injected loaded keys", () => {
  const receipt = v1MintGate();
  const { message } = receipt.transaction;
  assert.throws(() => readLegacyEscrowEvents({
    ...receipt, transaction: { ...receipt.transaction, message: { ...message, addressTableLookups: [] } },
  }, 21, 4, scope), /omit address table lookups/);
  receipt.meta.loadedAddresses.readonly.push(key(49).toBase58());
  assert.throws(() => readLegacyEscrowEvents(receipt, 21, 4, scope), /cannot have loaded addresses/);
});
