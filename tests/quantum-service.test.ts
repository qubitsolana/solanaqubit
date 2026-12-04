import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { QuantumService } from "../src/quantum/service.js";
import { QuantumSponsorBudget } from "../src/quantum/sponsor.js";
import { serviceFixture } from "./quantum-service-support.js";

type ServiceFixture = Awaited<ReturnType<typeof serviceFixture>>;

function afterSessionRead(
  t: TestContext,
  service: ServiceFixture["service"],
  nth: number,
  update: () => Promise<unknown>,
) {
  const session = service.session.bind(service);
  let reads = 0;
  // Return the already-read snapshot after applying the fixture transition.
  return t.mock.method(service, "session", async (token: unknown) => {
    const snapshot = await session(token);
    if (++reads === nth) await update();
    return snapshot;
  });
}

async function storeRecoveredFixturePolicy(f: ServiceFixture, policy: string, key: RecoveryKey) {
  const current = f.policies.get(policy);
  assert.ok(current);
  const keyRecord = await f.rail.createKey(key.publicKey);
  const wallet = Keypair.generate().publicKey.toBase58();
  const recovered = { ...current, keyRecord, wallet, epoch: (BigInt(current.epoch) + 1n).toString() };
  f.policies.set(policy, recovered);
  const synced = await f.service.sync(policy);
  assert.equal(synced.epoch, recovered.epoch);
  assert.equal(synced.keyRecord, keyRecord);
  assert.equal(synced.wallet, wallet);
}

async function paymentState(f: ServiceFixture, policy: string) {
  const { rows: [counts] } = await f.db.pool.query(`SELECT
    (SELECT count(*)::int FROM operations) AS operations,
    (SELECT count(*)::int FROM journal) AS journal,
    (SELECT count(*)::int FROM payout_jobs) AS payout_jobs,
    (SELECT count(*)::int FROM quantum_payouts) AS quantum_payouts,
    (SELECT count(*)::int FROM quantum_intents) AS quantum_intents`);
  return { counts, balance: await f.service.ledger.balance(policy, SOL_ASSET) };
}

async function assertIntentUnused(f: ServiceFixture, id: string) {
  const { rows } = await f.db.pool.query(
    "SELECT consumed_at, operation_id FROM quantum_intents WHERE id=$1", [id],
  );
  assert.deepEqual(rows, [{ consumed_at: null, operation_id: null }]);
}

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

test("an authorized retry finalizes a plan after the chain applies it before bookkeeping", async (t) => {
  for (const kind of ["enroll", "recover"] as const) {
    await t.test(kind, async (subtest) => {
      const f = await serviceFixture([1, 2, 3, 4]);
      subtest.after(() => f.close());
      const replacement = RecoveryKey.generate();
      subtest.after(() => replacement.destroy());
      const previous = kind === "recover" ? await f.enroll() : null;
      if (previous) subtest.after(() => previous.key.destroy());
      const newService = () =>
        new QuantumService(
          f.db,
          f.rail,
          f.service.domain,
          f.service.assets,
          f.service.network,
          new QuantumSponsorBudget(
            f.db, 1n, { enroll: 10n, recover: 10n }, async () => 100n, 1n,
          ),
        );
      const service = newService();
      const wallet = Keypair.generate().publicKey.toBase58();
      const publicKey = Buffer.from(replacement.publicKey).toString("base64");
      const plan = previous
        ? await service.prepareRecovery({
            policy: previous.policy, newWallet: wallet, publicKey,
          })
        : await service.prepareEnrollment({ wallet, publicKey });
      const expected = {
        policy: plan.policy, wallet, epoch: kind === "recover" ? "1" : "0",
      };
      const message = Buffer.from(plan.message, "base64");
      const signature = Buffer.from((previous?.key ?? replacement).sign(message)).toString(
        "base64",
      );

      const submit = subtest.mock.method(f.rail, kind === "enroll" ? "register" : "recover");
      const policyWithContext = f.rail.policyWithContext.bind(f.rail);
      const interrupted = new Error("Interrupted after the plan finalized on the chain");
      let interrupt = true;
      subtest.mock.method(f.rail, "policyWithContext", async (policy: string) => {
        const observation = await policyWithContext(policy);
        if (interrupt && observation.policy.keyRecord === plan.keyRecord) {
          interrupt = false;
          throw interrupted;
        }
        return observation;
      });
      async function completion() {
        const { rows: [row] } = await f.db.pool.query(
          `SELECT plan.completed_at::text,
                  plan.allocation_secret = decode(repeat('00',64),'hex') AS erased,
                  sponsor.completed_at::text AS sponsor_completed_at
             FROM quantum_plans plan JOIN quantum_sponsor_plans sponsor ON sponsor.plan_id=plan.id
            WHERE plan.id=$1`,
          [plan.id],
        );
        return row;
      }
      const unfinished = { completed_at: null, erased: false, sponsor_completed_at: null };
      await assert.rejects(service.completePlan(kind, plan.id, signature), interrupted);
      assert.deepEqual(await completion(), unfinished);
      const restarted = newService();
      const unauthorized = previous
        ? Buffer.from(replacement.sign(message))
        : Buffer.alloc(2420);
      await assert.rejects(
        restarted.completePlan(kind, plan.id, unauthorized.toString("base64")),
        { code: "invalid_signature" },
      );
      assert.deepEqual(await completion(), unfinished);

      assert.deepEqual(await restarted.completePlan(kind, plan.id, signature), expected);
      const finalized = await completion();
      assert.ok(finalized.completed_at);
      assert.equal(finalized.erased, true);
      assert.ok(finalized.sponsor_completed_at);
      assert.deepEqual(await restarted.completePlan(kind, plan.id, signature), expected);
      assert.deepEqual(await completion(), finalized);
      assert.equal(submit.mock.callCount(), 1);
    });
  }
});

test("a matching wallet and key with an unexpected epoch cannot finalize enrollment", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const key = RecoveryKey.generate();
  t.after(() => key.destroy());
  const plan = await f.service.prepareEnrollment({
    wallet: Keypair.generate().publicKey.toBase58(),
    publicKey: Buffer.from(key.publicKey).toString("base64"),
  });
  const register = f.rail.register.bind(f.rail);
  t.mock.method(f.rail, "register", async (...args: Parameters<typeof register>) => {
    const result = await register(...args);
    const state = f.policies.get(plan.policy);
    assert.ok(state);
    f.policies.set(plan.policy, { ...state, epoch: "1" });
    return result;
  });
  const signature = Buffer.from(key.sign(Buffer.from(plan.message, "base64"))).toString("base64");
  await assert.rejects(
    f.service.completePlan("enroll", plan.id, signature),
    /finalized policy does not match the signed request/,
  );
  const { rows } = await f.db.pool.query(
    `SELECT completed_at, allocation_secret = decode(repeat('00',64),'hex') AS erased
       FROM quantum_plans WHERE id=$1`,
    [plan.id],
  );
  assert.deepEqual(rows, [{ completed_at: null, erased: false }]);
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

test("a durably observed recovery blocks an in-flight old-key payment before ledger mutation", async (t) => {
  for (const action of ["send", "withdraw"] as const) {
    await t.test(action, async (subtest) => {
      const f = await serviceFixture();
      subtest.after(() => f.close());
      const sender = await f.enroll(), recipient = await f.enroll(), replacement = RecoveryKey.generate();
      subtest.after(() => {
        sender.key.destroy();
        recipient.key.destroy();
        replacement.destroy();
      });
      await f.credit(sender.policy);
      const input = {
        action, recipient: action === "send" ? recipient.policy : recipient.wallet,
        asset: SOL_ASSET, amountAtoms: "100",
      };
      const pending = await f.service.prepareIntent(sender.token, input);
      const signature = Buffer.from(sender.key.sign(Buffer.from(pending.message, "base64"))).toString("base64");
      const before = await paymentState(f, sender.policy);
      const hook = afterSessionRead(subtest, f.service, 2, () => storeRecoveredFixturePolicy(f, sender.policy, replacement));
      try {
        await assert.rejects(f.service.executeIntent(sender.token, pending.id, signature), { code: "stale_session" });
        assert.equal(hook.mock.callCount(), 2);
      } finally {
        hook.mock.restore();
      }
      await assertIntentUnused(f, pending.id);
      assert.deepEqual(await paymentState(f, sender.policy), before);
      assert.deepEqual(await f.service.ledger.balance(recipient.policy, SOL_ASSET), { privateAtoms: "0", reservedAtoms: "0" });

      const challenge = await f.service.challenge(sender.policy);
      const session = await f.service.login(
        challenge.id, Buffer.from(replacement.sign(Buffer.from(challenge.message, "base64"))).toString("base64"),
      );
      assert.equal(session.epoch, "1");
      const fresh = await f.service.prepareIntent(session.token, { ...input, action: "send", recipient: recipient.policy });
      const result = await f.service.executeIntent(
        session.token, fresh.id, Buffer.from(replacement.sign(Buffer.from(fresh.message, "base64"))).toString("base64"),
      );
      assert.equal(result.operation.status, "confirmed");
      assert.deepEqual(await f.service.ledger.balance(sender.policy, SOL_ASSET), { privateAtoms: "900", reservedAtoms: "0" });
      assert.deepEqual(await f.service.ledger.balance(recipient.policy, SOL_ASSET), { privateAtoms: "100", reservedAtoms: "0" });
    });
  }
});

test("a logout after authentication blocks payment execution without reserving funds", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const sender = await f.enroll();
  t.after(() => sender.key.destroy());
  await f.credit(sender.policy);
  const pending = await f.service.prepareIntent(sender.token, {
    action: "withdraw", recipient: sender.wallet, asset: SOL_ASSET, amountAtoms: "100",
  });
  const signature = Buffer.from(sender.key.sign(Buffer.from(pending.message, "base64"))).toString("base64");
  const before = await paymentState(f, sender.policy);
  const hook = afterSessionRead(t, f.service, 2, () => f.service.logout(sender.token));
  try {
    await assert.rejects(f.service.executeIntent(sender.token, pending.id, signature), { code: "unauthorized" });
    assert.equal(hook.mock.callCount(), 2);
  } finally {
    hook.mock.restore();
  }
  await assertIntentUnused(f, pending.id);
  assert.deepEqual(await paymentState(f, sender.policy), before);
});

test("a durably observed recovery blocks insertion of a stale payment intent", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const sender = await f.enroll(), recipient = await f.enroll(), replacement = RecoveryKey.generate();
  t.after(() => {
    sender.key.destroy();
    recipient.key.destroy();
    replacement.destroy();
  });
  const before = await paymentState(f, sender.policy);
  const hook = afterSessionRead(t, f.service, 1, () => storeRecoveredFixturePolicy(f, sender.policy, replacement));
  try {
    await assert.rejects(f.service.prepareIntent(sender.token, {
      action: "send", recipient: recipient.policy, asset: SOL_ASSET, amountAtoms: "100",
    }), { code: "stale_session" });
    assert.equal(hook.mock.callCount(), 1);
  } finally {
    hook.mock.restore();
  }
  assert.deepEqual(await paymentState(f, sender.policy), before);
});

test("an in-flight protected account read rejects a recovered or logged-out session", async (t) => {
  for (const transition of ["recovery", "logout"] as const) {
    await t.test(transition, async (subtest) => {
      const f = await serviceFixture();
      subtest.after(() => f.close());
      const previous = await f.enroll();
      subtest.after(() => previous.key.destroy());
      const replacement = transition === "recovery" ? RecoveryKey.generate() : previous.key;
      if (replacement !== previous.key) subtest.after(() => replacement.destroy());
      await f.credit(previous.policy);
      const before = await f.service.account(previous.token);
      assert.equal(before.balances[0]?.availableAtoms, "1000");
      assert.equal(before.operations.length, 1);

      const hook = afterSessionRead(subtest, f.service, 1, () =>
        transition === "recovery"
          ? storeRecoveredFixturePolicy(f, previous.policy, replacement)
          : f.service.logout(previous.token),
      );
      try {
        await assert.rejects(f.service.account(previous.token), {
          code: transition === "recovery" ? "stale_session" : "unauthorized",
          status: 401,
        });
        assert.equal(hook.mock.callCount(), 1);
      } finally {
        hook.mock.restore();
      }

      const challenge = await f.service.challenge(previous.policy);
      const fresh = await f.service.login(
        challenge.id,
        Buffer.from(replacement.sign(Buffer.from(challenge.message, "base64"))).toString("base64"),
      );
      const account = await f.service.account(fresh.token);
      assert.equal(account.epoch, transition === "recovery" ? "1" : "0");
      assert.deepEqual(account.balances, before.balances);
      assert.deepEqual(account.operations, before.operations);
    });
  }
});
