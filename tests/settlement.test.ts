import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Fault } from "../src/domain.js";
import { SettlementWorker, type SettlementRail } from "../src/settlement.js";
import { fixture } from "./support.js";

async function legacyPayoutFixture(t: TestContext, mode: "frozen" | "serving") {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  const id = "withdraw:legacy-freeze";
  await f.ledger.deposit({
    id: "deposit:legacy-freeze", mint: f.mint, owner, recipient: owner, amount: "100",
  }, "receipt-legacy-freeze");
  await f.ledger.withdraw({ id, mint: f.mint, owner, recipient: owner, amount: "40" });
  await f.db.pool.query("UPDATE deployment_state SET mode=$1 WHERE singleton", [mode]);
  const prepared = { encoded: "legacy-test-wire", signature: "legacy-test-signature", lastValidHeight: 100 };
  const signer = {
    publicKey: owner,
    async sign() {
      return new Uint8Array(64);
    },
  };
  function worker(overrides: Partial<SettlementRail> = {}) {
    const rail: SettlementRail = {
      async payoutExists() { return false; },
      async prepare() { return prepared; },
      async broadcast() { return prepared.signature; },
      async blockHeight() { return 10; },
      async finalizedHead() { return { slot: 10, blockHeight: 10 }; },
      ...overrides,
    };
    return new SettlementWorker(f.db, f.ledger, rail, signer, true);
  }
  async function job() {
    return (await f.db.pool.query(
      "SELECT phase, signed_transaction, attempts, lease_owner FROM payout_jobs WHERE id=$1",
      [id],
    )).rows[0];
  }
  return { ...f, id, owner, prepared, worker, job };
}

test("a frozen legacy receiver admits no new settlement work", async (t) => {
  const f = await legacyPayoutFixture(t, "frozen");
  assert.equal(await f.worker({
    async payoutExists() { return assert.fail("The frozen worker must not call the RPC"); },
  }).tick(), false);
  assert.deepEqual(await f.job(), {
    phase: "reserved", signed_transaction: null, attempts: 0, lease_owner: null,
  });
});

test("a freeze during legacy payout signing prevents saving or broadcasting the signed bytes", async (t) => {
  const f = await legacyPayoutFixture(t, "serving");
  let beginSigning!: () => void;
  let finishSigning!: () => void;
  const signing = new Promise<void>((resolve) => { beginSigning = resolve; });
  const signed = new Promise<void>((resolve) => { finishSigning = resolve; });
  let broadcasts = 0;
  const work = f.worker({
    async prepare() {
      beginSigning();
      await signed;
      return f.prepared;
    },
    async broadcast() {
      broadcasts++;
      return f.prepared.signature;
    },
  }).tick();
  try {
    await Promise.race([signing, work.then(() => assert.fail("Worker did not reach signing"))]);
    await f.db.pool.query("UPDATE deployment_state SET mode='frozen' WHERE singleton");
  } finally {
    finishSigning();
    await work;
  }
  assert.deepEqual(await f.job(), {
    phase: "reserved", signed_transaction: null, attempts: 1, lease_owner: null,
  });
  assert.equal((await f.db.pool.query("SELECT 1 FROM payout_attempts")).rowCount, 0);
  assert.equal(broadcasts, 0);
  assert.deepEqual(await f.ledger.balance(f.owner, f.mint), { privateAtoms: "60", reservedAtoms: "40" });
});

test("a freeze before broadcast gates already prepared legacy payouts", async (t) => {
  const f = await legacyPayoutFixture(t, "serving");
  await f.db.pool.query(
    "UPDATE payout_jobs SET phase='prepared', signed_transaction=$2, signature=$3, last_valid_height=$4 WHERE id=$1",
    [f.id, f.prepared.encoded, f.prepared.signature, f.prepared.lastValidHeight],
  );
  let broadcasts = 0;
  await f.worker({
    async blockHeight() {
      await f.db.pool.query("UPDATE deployment_state SET mode='frozen' WHERE singleton");
      return 10;
    },
    async broadcast() {
      broadcasts++;
      return f.prepared.signature;
    },
  }).tick();
  assert.equal(broadcasts, 0);
  assert.deepEqual(await f.job(), {
    phase: "prepared", signed_transaction: f.prepared.encoded, attempts: 1, lease_owner: null,
  });
});

test("a serving legacy receiver can durably sign and reconcile an admitted payout after freeze", async (t) => {
  const f = await legacyPayoutFixture(t, "serving");
  let landed = false;
  const worker = f.worker({
    async payoutExists() { return landed; },
    async broadcast(encoded) {
      assert.equal(encoded, f.prepared.encoded);
      assert.equal((await f.job()).signed_transaction, encoded);
      await f.db.pool.query("UPDATE deployment_state SET mode='frozen' WHERE singleton");
      landed = true;
      return f.prepared.signature;
    },
  });
  assert.equal(await worker.tick(), true);
  assert.equal((await f.job()).phase, "submitted");
  assert.equal(await worker.tick(), false);
  await worker.refundAfterReconciliation(f.id);
  assert.equal((await f.job()).phase, "released");
  assert.deepEqual(await f.ledger.balance(f.owner, f.mint), { privateAtoms: "60", reservedAtoms: "0" });
});

test("a payout landing before an RPC timeout settles after restart without a second payment", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:timeout",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-timeout",
  );
  await f.ledger.withdraw({
    id: "withdraw:timeout",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "40",
  });
  let landed = false,
    broadcasts = 0;
  const rail: SettlementRail = {
    async payoutExists() {
      return landed;
    },
    async prepare() {
      return {
        encoded: "identical-wire",
        signature: "fixed-signature",
        lastValidHeight: 100,
      };
    },
    async broadcast() {
      broadcasts++;
      landed = true;
      throw new Error("Connection lost after landing");
    },
    async blockHeight() {
      return 10;
    },
    async finalizedHead() {
      return { slot: 10, blockHeight: 10 };
    },
  };
  const signer = {
    publicKey: owner,
    async sign() {
      return new Uint8Array(64);
    },
  };
  await new SettlementWorker(f.db, f.ledger, rail, signer).tick();
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "60",
    reservedAtoms: "40",
  });
  await new SettlementWorker(f.db, f.ledger, rail, signer).tick();
  assert.equal(broadcasts, 1);
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "60",
    reservedAtoms: "0",
  });
  assert.equal((await f.ledger.operations(owner))[0]?.status, "released");
});
test("workers lease a payout exclusively and persist signed bytes before broadcasting", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:lease",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-lease",
  );
  await f.ledger.withdraw({
    id: "withdraw:lease",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "40",
  });
  let prepared = 0,
    broadcasts = 0;
  let signalBroadcast!: () => void;
  let releaseBroadcast!: () => void;
  const broadcasting = new Promise<void>((resolve) => { signalBroadcast = resolve; });
  const finishBroadcast = new Promise<void>((resolve) => { releaseBroadcast = resolve; });
  const rail: SettlementRail = {
    async payoutExists() {
      return false;
    },
    async prepare() {
      prepared++;
      return {
        encoded: "durable-wire",
        signature: "durable-signature",
        lastValidHeight: 100,
      };
    },
    async broadcast(encoded) {
      const row = (
        await f.db.pool.query("SELECT signed_transaction FROM payout_jobs")
      ).rows[0];
      assert.equal(row.signed_transaction, encoded);
      if (++broadcasts === 1) {
        signalBroadcast();
        await finishBroadcast;
      }
      return "durable-signature";
    },
    async blockHeight() {
      return 10;
    },
    async finalizedHead() {
      return { slot: 10, blockHeight: 10 };
    },
  };
  const signer = {
    publicKey: owner,
    async sign() {
      return new Uint8Array(64);
    },
  };
  const first = new SettlementWorker(f.db, f.ledger, rail, signer).tick();
  try {
    await Promise.race([
      broadcasting,
      first.then(() => assert.fail("The first worker did not reach broadcast")),
    ]);
    const second = new SettlementWorker(f.db, f.ledger, rail, signer);
    assert.equal(await second.tick(), false);
    assert.equal(prepared, 1);
    assert.equal(broadcasts, 1);
  } finally {
    releaseBroadcast();
    await first;
  }
  assert.equal(prepared, 1);
  assert.equal(broadcasts, 1);
});

for (const lateFailure of ["broadcast timeout", "receipt conflict"] as const) {
  test(`an expired worker cannot undo a released payout after a ${lateFailure}`, async (t) => {
    const f = await fixture();
    t.after(() => f.close());
    const owner = f.alice.publicKey.toBase58();
    const id = "withdraw:expired-lease";
    await f.ledger.deposit(
      {
        id: "deposit:expired-lease",
        mint: f.mint,
        owner,
        recipient: owner,
        amount: "100",
      },
      "receipt-expired-lease",
    );
    await f.ledger.withdraw({
      id,
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "40",
    });

    let signalStall!: () => void;
    let resumeStall!: () => void;
    const stalled = new Promise<void>((resolve) => {
      signalStall = resolve;
    });
    const resumed = new Promise<void>((resolve) => {
      resumeStall = resolve;
    });
    let landed = false;
    const rail: SettlementRail = {
      async payoutExists() {
        if (!landed && lateFailure === "receipt conflict") {
          signalStall();
          await resumed;
          throw new Fault(
            "receipt_conflict",
            "The observed receipt did not match.",
            409,
          );
        }
        return landed;
      },
      async prepare() {
        return {
          encoded: "durable-wire",
          signature: "original-signature",
          lastValidHeight: 100,
        };
      },
      async broadcast() {
        signalStall();
        await resumed;
        throw new Error("The RPC did not return a submission result.");
      },
      async blockHeight() {
        return 10;
      },
      async finalizedHead() {
        return { slot: 10, blockHeight: 10 };
      },
    };
    const signer = {
      publicKey: owner,
      async sign() {
        return new Uint8Array(64);
      },
    };
    const previous = new SettlementWorker(f.db, f.ledger, rail, signer).tick();
    try {
      await Promise.race([
        stalled,
        previous.then(() =>
          assert.fail("The old worker did not reach the stalled RPC"),
        ),
      ]);
      await f.db.pool.query(
        "UPDATE payout_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",
        [id],
      );
      landed = true;
      const replacement = new SettlementWorker(f.db, f.ledger, rail, signer);
      assert.equal(await replacement.tick(), true);
      assert.equal(
        (await f.ledger.operations(owner)).find((op) => op.id === id)?.status,
        "released",
      );
    } finally {
      resumeStall();
      await previous;
    }

    const operation = (await f.ledger.operations(owner)).find(
      (op) => op.id === id,
    );
    assert.equal(operation?.status, "released");
    assert.equal(operation?.error, null);
    const job = await f.db.pool.query(
      "SELECT phase FROM payout_jobs WHERE id=$1",
      [id],
    );
    assert.equal(job.rows[0]?.phase, "released");
    assert.deepEqual(await f.ledger.balance(owner, f.mint), {
      privateAtoms: "60",
      reservedAtoms: "0",
    });
    assert.equal((await f.ledger.audit())[0]?.balanced, true);
    const entries = await f.db.pool.query(
      "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence",
      [id],
    );
    assert.deepEqual(entries.rows.map((row) => row.event_type), [
      "reserve",
      "settle",
    ]);
  });
}

test("a potentially submitted payout is refunded only after finalized expiry and an absent receipt", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:expiry",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-expiry",
  );
  await f.ledger.withdraw({
    id: "withdraw:expiry",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "40",
  });
  let height = 50;
  const rail: SettlementRail = {
    async payoutExists() {
      return false;
    },
    async prepare() {
      return {
        encoded: "durable-bytes",
        signature: "expiry-signature",
        lastValidHeight: 100,
      };
    },
    async broadcast() {
      throw new Error("timeout");
    },
    async blockHeight() {
      return height;
    },
    async finalizedHead() {
      return { slot: height, blockHeight: height };
    },
  };
  const worker = new SettlementWorker(f.db, f.ledger, rail, {
    publicKey: owner,
    async sign() {
      return new Uint8Array(64);
    },
  });
  await worker.tick();
  await assert.rejects(worker.refundAfterReconciliation("withdraw:expiry"), {
    code: "uncertain_payout",
  });
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "60",
    reservedAtoms: "40",
  });
  height = 101;
  await worker.refundAfterReconciliation("withdraw:expiry");
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "100",
    reservedAtoms: "0",
  });
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
  assert.equal(
    (await f.db.pool.query("SELECT count(*)::int n FROM payout_attempts"))
      .rows[0].n,
    1,
  );
});

test("refund reconciliation reads receipts at or after the finalized expiry bank", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit(
    {
      id: "deposit:finality-race",
      mint: f.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "receipt-finality-race",
  );
  await f.ledger.withdraw({
    id: "withdraw:finality-race",
    mint: f.mint,
    owner,
    recipient: owner,
    amount: "40",
  });
  let landed = false;
  const reads: (number | undefined)[] = [];
  const rail: SettlementRail = {
    async payoutExists(_request, minContextSlot) {
      reads.push(minContextSlot);
      // An old RPC bank has no receipt, even after the payout landed.
      return landed && minContextSlot === 150;
    },
    async prepare() {
      return {
        encoded: "race-wire",
        signature: "race-signature",
        lastValidHeight: 100,
      };
    },
    async broadcast() {
      throw new Error("Lost connection after submission");
    },
    async blockHeight() {
      return 90;
    },
    async finalizedHead() {
      landed = true;
      return { slot: 150, blockHeight: 101 };
    },
  };
  const worker = new SettlementWorker(f.db, f.ledger, rail, {
    publicKey: owner,
    async sign() {
      return new Uint8Array(64);
    },
  });
  await worker.tick();
  await worker.refundAfterReconciliation("withdraw:finality-race");
  assert.deepEqual(reads, [undefined, 150]);
  assert.deepEqual(await f.ledger.balance(owner, f.mint), {
    privateAtoms: "60",
    reservedAtoms: "0",
  });
  assert.equal((await f.ledger.operations(owner))[0]?.status, "released");
  assert.equal((await f.ledger.audit())[0]?.balanced, true);
});
