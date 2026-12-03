import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { serviceFixture } from "./quantum-service-support.js";

test("quantum recovery needs no old wallet, revokes old sessions and preserves balances for payout to a fresh wallet", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const alice = await f.enroll(),
    bob = await f.enroll();
  await f.credit(alice.policy);
  const plan = await f.service.prepareIntent(alice.token, {
    action: "send",
    recipient: bob.policy,
    asset: SOL_ASSET,
    amountAtoms: "100",
  });
  const sig = Buffer.from(
    alice.key.sign(Buffer.from(plan.message, "base64")),
  ).toString("base64");
  await Promise.all(
    Array.from({ length: 4 }, () =>
      f.service.executeIntent(alice.token, plan.id, sig),
    ),
  );
  assert.equal(
    (await f.service.account(alice.token)).balances[0]!.availableAtoms,
    "900",
  );
  assert.equal(
    (await f.service.account(bob.token)).balances[0]!.availableAtoms,
    "100",
  );
  const stale = await f.service.prepareIntent(alice.token, {
    action: "withdraw",
    recipient: alice.wallet,
    asset: SOL_ASSET,
    amountAtoms: "200",
  });
  const next = RecoveryKey.generate(),
    newWallet = Keypair.generate().publicKey.toBase58();
  const recovery = await f.service.prepareRecovery({
    policy: alice.policy,
    newWallet,
    publicKey: Buffer.from(next.publicKey).toString("base64"),
  });
  await assert.rejects(
    f.service.completePlan(
      "recover",
      recovery.id,
      Buffer.alloc(2420).toString("base64"),
    ),
    { code: "invalid_signature" },
  );
  const result = await f.service.completePlan(
    "recover",
    recovery.id,
    Buffer.from(
      alice.key.sign(Buffer.from(recovery.message, "base64")),
    ).toString("base64"),
  );
  assert.equal(result.wallet, newWallet);
  assert.equal(result.epoch, "1");
  await assert.rejects(f.service.account(alice.token), {
    code: "unauthorized",
  });
  await assert.rejects(
    f.service.executeIntent(
      alice.token,
      stale.id,
      Buffer.from(
        alice.key.sign(Buffer.from(stale.message, "base64")),
      ).toString("base64"),
    ),
  );
  const challenge = await f.service.challenge(alice.policy);
  await assert.rejects(
    f.service.login(
      challenge.id,
      Buffer.from(
        alice.key.sign(Buffer.from(challenge.message, "base64")),
      ).toString("base64"),
    ),
    { code: "invalid_signature" },
  );
  const session = await f.service.login(
    challenge.id,
    Buffer.from(next.sign(Buffer.from(challenge.message, "base64"))).toString(
      "base64",
    ),
  );
  assert.equal(
    (await f.service.account(session.token)).balances[0]!.availableAtoms,
    "900",
  );
  const payout = await f.service.prepareIntent(session.token, {
    action: "withdraw",
    recipient: newWallet,
    asset: SOL_ASSET,
    amountAtoms: "200",
  });
  await f.service.executeIntent(
    session.token,
    payout.id,
    Buffer.from(next.sign(Buffer.from(payout.message, "base64"))).toString(
      "base64",
    ),
  );
  const worker = new QuantumWorker(f.service, {
    publicKey: f.operator.publicKey,
    async sign(m) {
      return f.operator.sign(m);
    },
  });
  await worker.tick();
  const account = await f.service.account(session.token);
  assert.equal(account.balances[0]!.availableAtoms, "700");
  assert.equal(account.balances[0]!.reservedAtoms, "0");
  assert(
    account.operations.some(
      (op) =>
        op.type === "withdraw" &&
        op.status === "released" &&
        op.recipient === newWallet,
    ),
  );
  alice.key.destroy();
  bob.key.destroy();
  next.destroy();
});

test("wallet signatures cannot create quantum sessions and challenge replay is rejected", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const a = await f.enroll();
  const challenge = await f.service.challenge(a.policy);
  await assert.rejects(
    f.service.login(challenge.id, Buffer.alloc(64).toString("base64")),
    { code: "invalid_encoding" },
  );
  const sig = Buffer.from(
    a.key.sign(Buffer.from(challenge.message, "base64")),
  ).toString("base64");
  const token = await f.service.login(challenge.id, sig);
  await assert.rejects(f.service.login(challenge.id, sig), {
    code: "expired_challenge",
  });
  await f.service.logout(token.token);
  await assert.rejects(f.service.account(token.token), {
    code: "unauthorized",
  });
  a.key.destroy();
});

test("recovery cancels a pending old-epoch withdrawal only after checking its on-chain receipt", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const a = await f.enroll();
  await f.credit(a.policy);
  const payout = await f.service.prepareIntent(a.token, {
    action: "withdraw",
    recipient: a.wallet,
    asset: SOL_ASSET,
    amountAtoms: "400",
  });
  await f.service.executeIntent(
    a.token,
    payout.id,
    Buffer.from(a.key.sign(Buffer.from(payout.message, "base64"))).toString(
      "base64",
    ),
  );
  const next = RecoveryKey.generate(),
    r = await f.service.prepareRecovery({
      policy: a.policy,
      newWallet: Keypair.generate().publicKey.toBase58(),
      publicKey: Buffer.from(next.publicKey).toString("base64"),
    });
  await f.service.completePlan(
    "recover",
    r.id,
    Buffer.from(a.key.sign(Buffer.from(r.message, "base64"))).toString(
      "base64",
    ),
  );
  await new QuantumWorker(f.service, {
    publicKey: f.operator.publicKey,
    async sign(m) {
      return f.operator.sign(m);
    },
  }).tick();
  const balance = await f.service.ledger.balance(a.policy, SOL_ASSET);
  assert.equal(balance.privateAtoms, "1000");
  assert.equal(balance.reservedAtoms, "0");
  assert.equal(
    (await f.service.ledger.operations(a.policy))[0]!.status,
    "refunded",
  );
  a.key.destroy();
  next.destroy();
});

test("an RPC response from before recovery cannot restore the old key or wallet", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const a = await f.enroll();
  const old = { ...f.policies.get(a.policy)! };
  const next = RecoveryKey.generate(),
    r = await f.service.prepareRecovery({
      policy: a.policy,
      newWallet: Keypair.generate().publicKey.toBase58(),
      publicKey: Buffer.from(next.publicKey).toString("base64"),
    });
  await f.service.completePlan(
    "recover",
    r.id,
    Buffer.from(a.key.sign(Buffer.from(r.message, "base64"))).toString(
      "base64",
    ),
  );
  f.policies.set(a.policy, old);
  await assert.rejects(f.service.challenge(a.policy), { code: "stale_rpc" });
  const stored = (
    await f.db.pool.query(
      "SELECT epoch,key_record FROM quantum_accounts WHERE policy=$1",
      [a.policy],
    )
  ).rows[0];
  assert.equal(stored.epoch, "1");
  assert.notEqual(stored.key_record, old.keyRecord);
  a.key.destroy();
  next.destroy();
});
