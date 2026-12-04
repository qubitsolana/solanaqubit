import assert from "node:assert/strict";
import { test } from "node:test";
import { corroborateMigrationTransaction } from "../src/quantum/migration-corroboration.js";
import { FinalizedMigrationAttemptFailed, type MigrationTransactionCustody } from "../src/quantum/migration-transaction-custody.js";

const proof: MigrationTransactionCustody = {
  signature: "fixture-signature", transactionSlot: 104, receiptSlot: 109,
  genesisHash: "fixture-genesis", planHash: "fixture-plan", receiptAddress: "fixture-receipt", asset: "fixture-token",
  source: { address: "fixture-source", beforeAtoms: "9007199254740994", afterAtoms: "1" },
  successor: { address: "fixture-successor", beforeAtoms: "2", afterAtoms: "9007199254740995" },
};

test("transaction corroboration keeps the lower receipt floor and records the higher observed slot", async () => {
  const witness = { ...proof, receiptSlot: 107 };
  const expected = { transaction: { ...proof, receiptSlot: 107 }, corroboratedSlot: 109 };
  assert.deepEqual(await corroborateMigrationTransaction(Promise.resolve(proof), Promise.resolve(witness)), expected);
  assert.deepEqual(await corroborateMigrationTransaction(Promise.resolve(witness), Promise.resolve(proof)), expected);
  assert.equal(proof.receiptSlot, 109);
});

test("transaction corroboration compares the exact execution slot, identities, and atom amounts", async () => {
  for (const mismatch of [
    { ...proof, transactionSlot: 105 },
    { ...proof, planHash: "another-plan" },
    { ...proof, successor: { ...proof.successor, address: "another-vault" } },
    { ...proof, source: { ...proof.source, beforeAtoms: "9007199254740995" } },
  ]) {
    await assert.rejects(
      corroborateMigrationTransaction(Promise.resolve(proof), Promise.resolve(mismatch)),
      /RPCs disagree on finalized migration transaction evidence/,
    );
  }
});

test("a successful migration proof needs corroboration from the other RPC", async () => {
  await assert.rejects(corroborateMigrationTransaction(Promise.resolve(proof), Promise.resolve(null)), /did not corroborate/);
  await assert.rejects(
    corroborateMigrationTransaction(Promise.reject(new FinalizedMigrationAttemptFailed()), Promise.resolve(proof)),
    /did not corroborate/,
  );
});

test("corroboration separates pending evidence from a jointly verified execution failure", async () => {
  const absent = Promise.resolve(null);
  const failed = new FinalizedMigrationAttemptFailed();
  assert.equal(await corroborateMigrationTransaction(absent, absent), null);
  assert.equal(await corroborateMigrationTransaction(absent, Promise.reject(failed)), null);
  await assert.rejects(
    corroborateMigrationTransaction(Promise.reject(failed), Promise.reject(new FinalizedMigrationAttemptFailed())),
    FinalizedMigrationAttemptFailed,
  );
});

test("corroboration propagates unexpected verification failures", async () => {
  const failure = new Error("fixture RPC unavailable");
  await assert.rejects(corroborateMigrationTransaction(Promise.resolve(proof), Promise.reject(failure)), (error) => error === failure);
  await assert.rejects(
    corroborateMigrationTransaction(Promise.reject(failure), Promise.reject(new FinalizedMigrationAttemptFailed())),
    (error) => error === failure,
  );
});
