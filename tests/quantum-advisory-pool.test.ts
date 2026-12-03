import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { Database } from "../src/database.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const schemaName = () => `test_quantum_locks_${randomBytes(8).toString("hex")}`;
const isolated = (schema: string) => new Database(DATABASE, schema, [1, 2], { isolateQuantumLocks: true });

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

async function holders(db: Database, key: string) {
  const { rows } = await db.pool.query<{ pid: number; granted: boolean }>(
    `SELECT pid, granted FROM pg_locks
     WHERE locktype='advisory' AND objsubid=1
       AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
       AND classid=((hashtextextended($1,73) >> 32) & 4294967295)::oid
       AND objid=(hashtextextended($1,73) & 4294967295)::oid
     ORDER BY granted DESC, pid`, [key],
  );
  return rows;
}

async function waitForHolders(db: Database, key: string, expected: boolean[]) {
  const deadline = AbortSignal.timeout(5_000);
  for (;;) {
    const locks = await holders(db, key);
    if (locks.length === expected.length && locks.every((lock, i) => lock.granted === expected[i])) return locks;
    await delay(5, undefined, { signal: deadline });
  }
}

test("busy account locks leave dedicated payout and query capacity", { timeout: 12_000 }, async (t) => {
  const db = isolated(schemaName());
  const legacy = new Database(DATABASE, db.schema);
  const letAccountsFinish = gate(), letPayoutFinish = gate(), payoutEntered = gate();
  const accountEntered = [gate(), gate(), gate()];
  const keys = accountEntered.map((_, i) => `${db.schema}:account-${i}`);
  const jobs: Promise<unknown>[] = [];
  t.after(async () => {
    letAccountsFinish.open();
    letPayoutFinish.open();
    await Promise.allSettled(jobs);
    try {
      await db.pool.query(`DROP SCHEMA IF EXISTS ${db.schema} CASCADE`);
    } finally {
      await Promise.all([db.close(), legacy.close()]);
    }
  });
  await db.migrate();
  assert.equal(db.pool.options.max, 12);
  assert.equal(legacy.pool.options.max, 16);
  const querySessionsBefore = db.pool.totalCount;

  for (const [i, entered] of accountEntered.entries()) {
    jobs.push(db.withAdvisoryLock(keys[i]!, "account", async () => {
      entered.open();
      await letAccountsFinish.promise;
      return i;
    }));
  }
  await Promise.all(accountEntered.map(({ promise }) => promise));
  assert.equal(db.pool.totalCount, querySessionsBefore);

  // The payout namespace can run for the same policy while all account slots are busy.
  const payout = db.withAdvisoryLock(keys[0]!, "payout", async () => {
    payoutEntered.open();
    await letPayoutFinish.promise;
    return "payout complete";
  });
  jobs.push(payout);
  await payoutEntered.promise;
  assert.equal(db.pool.totalCount, querySessionsBefore);
  const query = await db.pool.query("SELECT 42 AS result");
  assert.equal(query.rows[0].result, 42);
  await db.atomic(async (tx) => {
    await tx.query("INSERT INTO assets(mint,symbol,decimals) VALUES($1,$2,$3)", ["fixture-asset", "TEST", 9]);
  });
  const { rows } = await db.pool.query("SELECT mint,symbol,decimals FROM assets WHERE mint=$1", ["fixture-asset"]);
  assert.deepEqual(rows, [{ mint: "fixture-asset", symbol: "TEST", decimals: 9 }]);

  letPayoutFinish.open();
  assert.equal(await payout, "payout complete");
  letAccountsFinish.open();
  assert.deepEqual(await Promise.all(jobs), [0, 1, 2, "payout complete"]);
});

test("independent database instances serialize the same advisory key", { timeout: 12_000 }, async (t) => {
  const owner = isolated(schemaName()), contender = isolated(owner.schema);
  const key = `${owner.schema}:account`;
  const entered = gate(), letOwnerFinish = gate();
  const jobs: Promise<unknown>[] = [];
  t.after(async () => {
    letOwnerFinish.open();
    await Promise.allSettled(jobs);
    await Promise.all([owner.close(), contender.close()]);
  });
  const first = owner.withAdvisoryLock(key, "account", async () => {
    entered.open();
    await letOwnerFinish.promise;
    return "first";
  });
  jobs.push(first);
  await entered.promise;
  let enteredSecond = false;
  const second = contender.withAdvisoryLock(key, "account", async () => {
    enteredSecond = true;
    return "second";
  });
  jobs.push(second);

  const [held, waiting] = await waitForHolders(owner, key, [true, false]);
  assert.ok(held && waiting);
  assert.notEqual(held.pid, waiting.pid);
  assert.equal(enteredSecond, false);
  letOwnerFinish.open();
  assert.deepEqual(await Promise.all([first, second]), ["first", "second"]);
  assert.equal(enteredSecond, true);
  assert.deepEqual(await waitForHolders(owner, key, []), []);
});

test("an unlock query failure destroys the session instead of leaking its advisory lock", { timeout: 12_000 }, async (t) => {
  const owner = isolated(schemaName()), contender = isolated(owner.schema);
  t.after(() => Promise.all([owner.close(), contender.close()]));
  const key = `${owner.schema}:failed-unlock`;
  const query = Client.prototype.query;
  let unlockFailed = false, observedHeldLock = false;
  t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const [sql, params] = args;
    if (!unlockFailed && typeof sql === "string" && sql.includes("pg_advisory_unlock") &&
        Array.isArray(params) && params[0] === key) {
      unlockFailed = true;
      return Promise.reject(new Error("injected advisory unlock failure"));
    }
    return Reflect.apply(query, this, args);
  });
  await Promise.allSettled([owner.withAdvisoryLock(key, "account", async () => {
    const [held] = await holders(owner, key);
    observedHeldLock = held?.granted === true;
  })]);
  assert.equal(observedHeldLock, true);
  assert.equal(unlockFailed, true);
  assert.deepEqual(await waitForHolders(owner, key, []), []);
  assert.equal(await contender.withAdvisoryLock(key, "account", async () => "acquired"), "acquired");
});
