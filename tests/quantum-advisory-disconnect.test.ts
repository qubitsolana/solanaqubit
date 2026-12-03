import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Database } from "../src/database.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { QuantumService } from "../src/quantum/service.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { serviceFixture } from "./quantum-service-support.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const lost = "Database advisory lock connection was lost.";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function fixture(report: () => void) {
  const schema = `test_lock_disconnect_${randomBytes(8).toString("hex")}`;
  return new Database(DATABASE, schema, [1, 2], { isolateQuantumLocks: true, onConnectionError: report });
}

// Only match a granted, exclusive session advisory lock for this test's exact
// key, owned by the local fixture role and database. Never scan other sessions.
const ownLock = `FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
  WHERE l.locktype='advisory' AND l.objsubid=1 AND l.granted AND l.mode='ExclusiveLock'
    AND a.datname=current_database() AND a.usename=current_user AND l.pid<>pg_backend_pid()
    AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
    AND l.classid=((hashtextextended($1,73) >> 32) & 4294967295)::oid
    AND l.objid=(hashtextextended($1,73) & 4294967295)::oid`;

async function lockHolder(db: Database, sqlKey: string) {
  const { rows } = await db.pool.query<{ pid: number; monitor_pid: number }>(
    `SELECT l.pid,pg_backend_pid() AS monitor_pid ${ownLock}`, [sqlKey],
  );
  assert.equal(rows.length, 1);
  assert.ok(rows[0]);
  return rows[0];
}

async function disconnectHolder(db: Database, sqlKey: string, pid: number) {
  const { rows } = await db.pool.query<{ terminated: boolean }>(
    `SELECT pg_terminate_backend(l.pid) AS terminated ${ownLock} AND l.pid=$2`, [sqlKey, pid],
  );
  assert.deepEqual(rows, [{ terminated: true }]);
}

test("losing a held advisory session aborts an in-flight mutation and allows later reacquisition", { timeout: 12_000 }, async (t) => {
  const reports: unknown[][] = [];
  const db = fixture((...args: unknown[]) => { reports.push(args); });
  const lock = `${db.schema}:transaction`;
  const sqlKey = `payout:${lock}`;
  const wrote = gate(), disconnected = gate(), finish = gate();
  let pending: Promise<unknown> | undefined;
  t.after(async () => {
    finish.open();
    await pending;
    try {
      await db.pool.query(`DROP SCHEMA IF EXISTS ${db.schema} CASCADE`);
    } finally {
      await db.close();
    }
  });
  await db.migrate();
  assert.equal(db.advisoryLockSignal, undefined);
  const context: { signal?: AbortSignal; writerPid?: number } = {};
  const attempt = db.withAdvisoryLock(lock, "payout", async () => {
    const signal = db.advisoryLockSignal;
    assert.ok(signal && !signal.aborted);
    context.signal = signal;
    signal.addEventListener("abort", disconnected.open, { once: true });
    return db.atomic(async (tx) => {
      assert.equal(db.advisoryLockSignal, signal);
      const { rows: [writer] } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      assert.ok(writer);
      context.writerPid = writer.pid;
      await tx.query("INSERT INTO assets(mint,symbol,decimals) VALUES($1,$2,$3)", ["must-rollback", "TEST", 9]);
      wrote.open();
      await finish.promise;
      return "transaction finished";
    });
  });
  pending = Promise.allSettled([attempt]);
  await Promise.race([wrote.promise, attempt.then(() => { throw new Error("Fixture did not enter the open transaction."); })]);
  assert.deepEqual((await db.pool.query("SELECT mint FROM assets")).rows, []);
  const holder = await lockHolder(db, sqlKey);
  assert.ok(context.writerPid);
  assert.notEqual(holder.pid, context.writerPid);
  assert.notEqual(holder.pid, holder.monitor_pid);
  await disconnectHolder(db, sqlKey, holder.pid);
  await disconnected.promise;
  assert.ok(context.signal?.aborted);
  assert.deepEqual(reports, [[]]);

  finish.open();
  await assert.rejects(attempt, { message: lost });
  assert.deepEqual((await db.pool.query("SELECT mint FROM assets")).rows, []);
  assert.equal(db.advisoryLockSignal, undefined);
  const result = await db.withAdvisoryLock(lock, "payout", async () => {
    const current = db.advisoryLockSignal;
    assert.ok(current && !current.aborted && current !== context.signal);
    return db.atomic(async (tx) => {
      await tx.query("INSERT INTO assets(mint,symbol,decimals) VALUES($1,$2,$3)", ["valid-reacquisition", "TEST", 9]);
      return "committed";
    });
  });
  assert.equal(result, "committed");
  assert.deepEqual((await db.pool.query("SELECT mint FROM assets")).rows, [{ mint: "valid-reacquisition" }]);
});

test("a separate transaction backend can disconnect without losing its advisory lock or committing its write", { timeout: 12_000 }, async (t) => {
  const wrote = gate(), connectionError = gate(), finishWrite = gate(), rejected = gate(), retry = gate();
  const reports: unknown[][] = [];
  const db = fixture((...args: unknown[]) => { reports.push(args); connectionError.open(); });
  const lock = `${db.schema}:transaction-backend`, sqlKey = `payout:${lock}`;
  const insert = `INSERT INTO assets(mint,symbol,decimals) VALUES($1,$2,$3) /* ${db.schema}:fixture-writer */`;
  const params = ["exact-retry", "TEST", 9];
  const context: { writerPid?: number } = {};
  let pending: Promise<unknown> | undefined;
  t.after(async () => {
    finishWrite.open();
    retry.open();
    await pending;
    try {
      await db.pool.query(`DROP SCHEMA IF EXISTS ${db.schema} CASCADE`);
    } finally {
      await db.close();
    }
  });
  await db.migrate();
  let failedWrites = 0, retryWrites = 0;
  const attempt = db.withAdvisoryLock(lock, "payout", async () => {
    const signal = db.advisoryLockSignal;
    assert.ok(signal && !signal.aborted);
    const transaction = db.atomic(async (tx) => {
      const { rows: [writer] } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      assert.ok(writer);
      context.writerPid = writer.pid;
      assert.equal((await tx.query(insert, params)).rowCount, 1);
      failedWrites++;
      wrote.open();
      await finishWrite.promise;
      return "must not commit";
    });
    await assert.rejects(transaction, { message: "Database transaction connection was lost." });
    assert.equal(signal.aborted, false);
    rejected.open();
    await retry.promise;
    return db.atomic(async (tx) => {
      const { rows: [writer] } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      assert.ok(writer && writer.pid !== context.writerPid);
      assert.equal((await tx.query(insert, params)).rowCount, 1);
      retryWrites++;
      return "committed";
    });
  });
  pending = Promise.allSettled([attempt]);
  const earlyExit = attempt.then(() => { throw new Error("Advisory fixture exited before retry was released."); });
  await Promise.race([wrote.promise, earlyExit]);
  assert.deepEqual((await db.pool.query("SELECT mint FROM assets")).rows, []);
  const holder = await lockHolder(db, sqlKey);
  assert.ok(context.writerPid);
  assert.notEqual(context.writerPid, holder.pid);
  assert.notEqual(context.writerPid, holder.monitor_pid);
  const { rows } = await db.pool.query<{ terminated: boolean }>(
    `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
     WHERE pid=$1 AND pid<>pg_backend_pid() AND datname=current_database() AND usename=current_user
       AND backend_type='client backend' AND state='idle in transaction' AND xact_start IS NOT NULL AND query=$2`,
    [context.writerPid, insert],
  );
  assert.deepEqual(rows, [{ terminated: true }]);
  await Promise.race([connectionError.promise, earlyExit]);
  assert.deepEqual(reports, [[]]);
  finishWrite.open();
  await Promise.race([rejected.promise, earlyExit]);
  assert.deepEqual((await db.pool.query("SELECT mint FROM assets")).rows, []);
  assert.equal((await lockHolder(db, sqlKey)).pid, holder.pid);
  assert.equal(failedWrites, 1);

  retry.open();
  assert.equal(await attempt, "committed");
  assert.equal(retryWrites, 1);
  assert.deepEqual((await db.pool.query("SELECT mint FROM assets")).rows, [{ mint: "exact-retry" }]);
});

test("an idle advisory client disconnect is reported without details and the pool replaces it", { timeout: 12_000 }, async (t) => {
  const observed = gate(), reports: unknown[][] = [];
  const db = fixture((...args: unknown[]) => { reports.push(args); observed.open(); });
  t.after(() => db.close());
  const lock = `${db.schema}:idle`;
  const first = await db.withAdvisoryLock(lock, "account", async () => lockHolder(db, lock));
  const { rows } = await db.pool.query<{ terminated: boolean }>(
    `SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
     WHERE pid=$1 AND pid<>pg_backend_pid() AND datname=current_database() AND usename=current_user
       AND state='idle' AND query LIKE 'SELECT pg_advisory_unlock(hashtextextended(%'`, [first.pid],
  );
  assert.deepEqual(rows, [{ terminated: true }]);
  await observed.promise;
  assert.deepEqual(reports, [[]]);
  const replacement = await db.withAdvisoryLock(lock, "account", async () => lockHolder(db, lock));
  assert.notEqual(replacement.pid, first.pid);
  assert.deepEqual((await db.pool.query("SELECT 1 AS ready")).rows, [{ ready: 1 }]);
});

test("a payout whose advisory session disconnects during signing remains reserved for one healthy retry", { timeout: 12_000 }, async (t) => {
  const f = await serviceFixture();
  const db = new Database(DATABASE, f.db.schema, f.db.migrationVersions, { isolateQuantumLocks: true });
  const service = new QuantumService(db, f.rail, f.service.domain, f.service.assets, "localnet");
  const entered = gate(), disconnected = gate(), resume = gate();
  let pending: Promise<unknown> | undefined;
  t.after(async () => {
    resume.open();
    await pending;
    try {
      await db.close();
    } finally {
      await f.close();
    }
  });
  await service.initialize();
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  await f.credit(account.policy);
  const payout = await service.prepareIntent(account.token, {
    action: "withdraw", recipient: account.wallet, asset: SOL_ASSET, amountAtoms: "100",
  });
  const signature = Buffer.from(account.key.sign(Buffer.from(payout.message, "base64"))).toString("base64");
  await service.executeIntent(account.token, payout.id, signature);
  const readPayout = async () => {
    const { rows: [job] } = await db.pool.query(
      `SELECT p.phase,o.state,o.reason,q.public_signature FROM payout_jobs p
       JOIN operations o USING(id) JOIN quantum_payouts q USING(id) WHERE p.id=$1`, [payout.id],
    );
    const { rows: journal } = await db.pool.query(
      "SELECT event_type FROM journal WHERE operation_id=$1 ORDER BY sequence", [payout.id],
    );
    return { job, journal, balance: await service.ledger.balance(account.policy, SOL_ASSET) };
  };
  const reserved = await readPayout();
  assert.equal(reserved.job?.phase, "reserved");
  assert.equal(reserved.job?.public_signature, null);
  assert.deepEqual(reserved.balance, { privateAtoms: "900", reservedAtoms: "100" });
  assert.deepEqual(reserved.journal, [{ event_type: "reserve" }]);

  const proofs = t.mock.method(f.rail, "proof"), submits = t.mock.method(f.rail, "submit");
  const context: { signal?: AbortSignal } = {};
  const worker = new QuantumWorker(service, {
    publicKey: f.operator.publicKey,
    async sign(message) {
      const signal = db.advisoryLockSignal;
      assert.ok(signal && !signal.aborted);
      context.signal = signal;
      signal.addEventListener("abort", disconnected.open, { once: true });
      entered.open();
      await resume.promise;
      return f.operator.sign(message);
    },
  });
  const attempt = worker.tick();
  pending = Promise.allSettled([attempt]);
  await Promise.race([entered.promise, attempt.then(() => { throw new Error("Payout did not reach the fixture signer."); })]);
  const lock = `payout:${account.policy}`;
  const holder = await lockHolder(db, lock);
  await disconnectHolder(db, lock, holder.pid);
  await disconnected.promise;
  assert.ok(context.signal?.aborted);
  resume.open();
  await assert.rejects(attempt, { message: lost });
  assert.equal(proofs.mock.callCount(), 0);
  assert.equal(submits.mock.callCount(), 0);
  assert.equal([...f.receipts.values()].some((receipt) => receipt.direction === 1), false);
  assert.deepEqual(await readPayout(), reserved);

  let retries = 0;
  const healthy = new QuantumWorker(service, {
    publicKey: f.operator.publicKey,
    async sign(message) {
      const current = db.advisoryLockSignal;
      assert.ok(current && !current.aborted && current !== context.signal);
      retries++;
      return f.operator.sign(message);
    },
  });
  assert.equal(await healthy.tick(), true);
  const settled = await readPayout();
  assert.equal(settled.job?.phase, "released");
  assert.equal(settled.job?.state, "released");
  assert.equal(settled.job?.public_signature, "public-payout");
  assert.deepEqual(settled.balance, { privateAtoms: "900", reservedAtoms: "0" });
  assert.deepEqual(settled.journal, [{ event_type: "reserve" }, { event_type: "settle" }]);
  assert.equal([...f.receipts.values()].filter((receipt) => receipt.direction === 1).length, 1);
  assert.equal(await healthy.tick(), false);
  assert.deepEqual(await readPayout(), settled);
  assert.equal(retries, 1);
  assert.equal(proofs.mock.callCount(), 2);
  assert.equal(submits.mock.callCount(), 1);
});
