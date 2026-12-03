import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Keypair, Transaction } from "@solana/web3.js";
import { quantumFixture } from "./quantum-fixture.js";
import { RecoveryKey, keyFingerprint } from "../src/quantum/crypto.js";
import { ROTATE_OPERATOR, WITHDRAW, SOL_ASSET, type QuantumCommand } from "../src/quantum/messages.js";

test("operator rotation is post-quantum authorized and cannot reinstall any previous key", async (t) => {
  const f = await quantumFixture();
  const next = RecoveryKey.generate();
  t.after(() => { next.destroy(); f.user.destroy(); f.operator.destroy(); });
  const nextRecord = await f.vault.createKey(next.publicKey);
  const config = f.vault.config.toBase58();
  const rotation: QuantumCommand = {
    kind: ROTATE_OPERATOR, policy: config, epoch: "0", nonce: randomBytes(32),
    asset: SOL_ASSET, amount: "0", destination: SOL_ASSET,
    nextKey: nextRecord, nextKeyHash: keyFingerprint(next.publicKey), expiresAt: f.expiry(),
  };
  // A user key can prove a signature but cannot rotate the operator.
  const userProof = await f.vault.proof(f.keyRecord, rotation, f.sign(f.user, rotation));
  await assert.rejects(f.vault.rotateOperator(userProof, nextRecord, rotation.nextKeyHash));
  assert.equal((await f.vault.configuration()).operatorKey, f.operatorRecord);

  const pay: QuantumCommand = {
    ...rotation, kind: WITHDRAW, policy: f.policy, nonce: randomBytes(32),
    amount: "1000000", destination: Keypair.generate().publicKey.toBase58(),
    nextKey: SOL_ASSET, nextKeyHash: new Uint8Array(32),
  };
  const ownerProof = await f.vault.proof(f.keyRecord, pay, f.sign(f.user, pay));
  const oldOperatorProof = await f.vault.proof(f.operatorRecord, pay, f.sign(f.operator, pay));
  const proof = await f.vault.proof(f.operatorRecord, rotation, f.sign(f.operator, rotation));
  await f.vault.rotateOperator(proof, nextRecord, rotation.nextKeyHash);
  assert.equal((await f.vault.configuration()).operatorKey, nextRecord);
  assert.equal((await f.vault.configuration()).operatorEpoch, "1");
  await assert.rejects(f.vault.rotateOperator(proof, nextRecord, rotation.nextKeyHash));
  await assert.rejects(f.submit([f.vault.withdrawInstruction(pay, ownerProof, oldOperatorProof)]));

  // A new account containing the same old key must not bypass the history rule.
  const alias = await f.vault.createKey(f.operator.publicKey);
  const reinstall = { ...rotation, epoch: "1", nonce: randomBytes(32), nextKey: alias,
    nextKeyHash: keyFingerprint(f.operator.publicKey) };
  const reinstallProof = await f.vault.proof(nextRecord, reinstall, f.sign(next, reinstall));
  await assert.rejects(f.vault.rotateOperator(reinstallProof, alias, reinstall.nextKeyHash));
  assert.equal((await f.vault.configuration()).operatorKey, nextRecord);
  assert.equal((await f.vault.configuration()).operatorEpoch, "1");

  f.bank.expireBlockhash();
  const block = await f.bank.getLatestBlockhash();
  const deposit = new Transaction({ feePayer:f.wallet.publicKey, recentBlockhash:block.blockhash })
    .add(f.vault.depositInstruction(f.policy, SOL_ASSET, "2000000", randomBytes(32), f.wallet.publicKey));
  deposit.sign(f.wallet); await f.bank.sendRawTransaction(deposit.serialize());
  const newOperatorProof = await f.vault.proof(nextRecord, pay, f.sign(next, pay));
  await f.submit([f.vault.withdrawInstruction(pay, ownerProof, newOperatorProof)]);
  assert.equal((await f.vault.receipt(f.vault.receiptAddress(pay.nonce,"out").toBase58())).amount,"1000000");
});
