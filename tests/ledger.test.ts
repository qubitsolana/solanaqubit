import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../src/ledger.js";
import { Intents } from "../src/intents.js";
import { fixture, signed } from "./support.js";

test("a finalized deposit credits exactly once; receipt reuse cannot increase liabilities", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  const c = {
    id: "deposit:proof-one",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "1000000",
  };
  await f.ledger.deposit(c, "receipt-one");
  await f.ledger.deposit(c, "receipt-one");
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "1000000",
    reservedAtoms: "0",
  });
  await assert.rejects(
    f.ledger.deposit({ ...c, id: "deposit:proof-two" }, "receipt-one"),
  );
  await assert.rejects(
    f.ledger.deposit({ ...c, amount: "2000000" }, "receipt-one"),
    { code: "idempotency_conflict" },
  );
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
  assert.equal(
    (await f.db.pool.query("SELECT count(*)::int n FROM journal")).rows[0].n,
    1,
  );
});

test("a successful ledger write fences a concurrent freeze until its credit commits", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  const receipt = "migration-freeze-receipt";
  const command = {
    id: `deposit:${receipt}`,
    owner,
    recipient: owner,
    mint: f.mint,
    amount: "10",
  };
  const writer = await f.db.pool.connect();
  try {
    await writer.query("BEGIN");
    await f.ledger.deposit(command, receipt, writer);
    await assert.rejects(
      f.db.pool.query(
        "SELECT mode FROM deployment_state WHERE singleton FOR UPDATE NOWAIT",
      ),
      { code: "55P03" },
    );
    await writer.query("COMMIT");
  } catch (error) {
    await writer.query("ROLLBACK");
    throw error;
  } finally {
    writer.release();
  }
  await f.db.pool.query("UPDATE deployment_state SET mode='frozen'");
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "10");
  assert.equal((await f.ledger.deposit(command, receipt)).status, "credited");
  await assert.rejects(
    f.ledger.deposit({ ...command, id: "deposit:post-freeze" }, "post-freeze"),
    { code: "frozen" },
  );
});

test("concurrent sends cannot overspend; a recipient needs no existing login", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:concurrency",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-concurrency",
  );
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) =>
      f.ledger.transfer({
        id: `send:concurrency-${i}`,
        mint: f.mint,
        owner,
        recipient,
        amount: "30",
      }),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 3);
  for (const r of results)
    if (r.status === "rejected")
      assert.equal(r.reason.code, "insufficient_funds");
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "10");
  assert.equal((await f.ledger.balance(recipient, f.mint)).privateAtoms, "90");
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
});
test("withdrawal reserves before settlement and accounts for fees exactly once", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:withdraw",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-withdraw",
  );
  await f.ledger.withdraw({
    id: "withdraw:one",
    mint: f.mint,
    owner,
    recipient,
    amount: "70",
    fee: "2",
  });
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "28",
    reservedAtoms: "72",
  });
  await f.ledger.settle("withdraw:one", "public-signature");
  await f.ledger.settle("withdraw:one", "public-signature");
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "28",
    reservedAtoms: "0",
  });
  assert.equal(
    (await f.ledger.balance(f.treasury.publicKey.toBase58(), f.mint))
      .privateAtoms,
    "2",
  );
  assert.deepEqual(await f.ledger.audit(), [
    { mint: f.mint, backing: "30", liabilities: "30", balanced: true },
  ]);
});
test("uncertain payouts retain their reservation across a restart and cannot be refunded", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:crash",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-crash",
  );
  await f.ledger.withdraw({
    id: "withdraw:crash",
    mint: f.mint,
    owner,
    recipient,
    amount: "50",
  });
  const initial = (await f.db.pool.query("SELECT payout_id FROM payout_jobs"))
    .rows[0].payout_id;
  await f.db.pool.query(
    "UPDATE payout_jobs SET phase='submitted',signed_transaction='same-signed-bytes'",
  );
  const restarted = new Ledger(f.db, f.treasury.publicKey.toBase58());
  await assert.rejects(restarted.refundUnsubmitted("withdraw:crash"), {
    code: "uncertain_payout",
  });
  await restarted.withdraw({
    id: "withdraw:crash",
    mint: f.mint,
    owner,
    recipient,
    amount: "50",
  });
  assert.deepEqual(
    (await f.db.pool.query("SELECT payout_id FROM payout_jobs")).rows[0]
      .payout_id,
    initial,
  );
  assert.deepEqual(await restarted.balance(owner, f.mint), {
    privateAtoms: "50",
    reservedAtoms: "50",
  });
});
test("an unsubmitted cancellation returns the entire reservation and cannot later settle", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:cancel",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-cancel",
  );
  await f.ledger.withdraw({
    id: "withdraw:cancel",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "50",
  });
  await f.ledger.refundUnsubmitted("withdraw:cancel");
  await f.ledger.refundUnsubmitted("withdraw:cancel");
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "100");
  await assert.rejects(f.ledger.settle("withdraw:cancel", "cannot-settle"), {
    code: "settlement_conflict",
  });
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
});
test("login challenges are domain-bound, single-use and create revocable wallet sessions", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  const c = await f.auth.challenge(owner);
  assert.match(c.message, /localhost:4400/);
  await assert.rejects(f.auth.login(owner, c.nonce, signed(f.bob, c.message)), {
    code: "invalid_challenge",
  });
  const { token } = await f.auth.login(
    owner,
    c.nonce,
    signed(f.alice, c.message),
  );
  await assert.rejects(
    f.auth.login(owner, c.nonce, signed(f.alice, c.message)),
    { code: "invalid_challenge" },
  );
  const session = await f.auth.authenticate(token);
  assert.equal(session.owner, owner);
  await assert.rejects(f.auth.authenticate(token + "x"), {
    code: "unauthorized",
  });
  await f.auth.logout(session.id);
  await assert.rejects(f.auth.authenticate(token), { code: "unauthorized" });
});
test("payment intents cannot be substituted, consumed by another wallet, or applied twice", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:intent",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-intent",
  );
  const intents = new Intents(f.db, f.ledger, "localhost:4400", "localnet", {
    async assertDestination() {},
  });
  const i = await intents.issue(owner, {
    action: "send",
    recipient,
    mint: f.mint,
    amountAtoms: "20",
  });
  await assert.rejects(
    intents.execute(recipient, i.id, signed(f.bob, i.message)),
    { code: "invalid_intent" },
  );
  await assert.rejects(
    intents.execute(
      owner,
      i.id,
      signed(f.alice, i.message.replace("20", "90")),
    ),
    { code: "invalid_signature" },
  );
  const signature = signed(f.alice, i.message);
  await intents.execute(owner, i.id, signature);
  await intents.execute(owner, i.id, signature);
  assert.equal((await f.ledger.balance(recipient, f.mint)).privateAtoms, "20");
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
});
test("expired authorization and a failed balance check produce no partial state", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  const intents = new Intents(f.db, f.ledger, "localhost:4400", "localnet", {
    async assertDestination() {},
  });
  const a = await intents.issue(owner, {
    action: "send",
    recipient,
    mint: f.mint,
    amountAtoms: "20",
  });
  await assert.rejects(
    intents.execute(owner, a.id, signed(f.alice, a.message)),
    { code: "insufficient_funds" },
  );
  assert.equal(
    (await f.db.pool.query("SELECT count(*)::int n FROM operations")).rows[0].n,
    0,
  );
  await f.db.pool.query(
    "UPDATE intents SET expires_at=now()-interval '1 second'",
  );
  await assert.rejects(
    intents.execute(owner, a.id, signed(f.alice, a.message)),
    { code: "expired_intent" },
  );
});

test("concurrent retries of the same payment produce one debit and one journal event", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:retry-seed",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-retry-seed",
  );
  const command = {
    id: "send:shared-retry",
    mint: f.mint,
    owner,
    recipient,
    amount: "10",
  };
  const result = await Promise.all(
    Array.from({ length: 10 }, () => f.ledger.transfer(command)),
  );
  assert.equal(result.length, 10);
  assert(result.every((x) => x.status === "confirmed"));
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "90");
  assert.equal((await f.ledger.balance(recipient, f.mint)).privateAtoms, "10");
  assert.equal(
    (
      await f.db.pool.query(
        "SELECT count(*)::int n FROM journal WHERE operation_id='send:shared-retry'",
      )
    ).rows[0].n,
    1,
  );
});
