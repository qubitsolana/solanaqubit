import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Database, type Tx } from "../src/database.js";
import { PAYMENT_MIGRATION_VERSIONS } from "../src/migration.js";
import { fixture, signed } from "./support.js";

const importVersions = [...PAYMENT_MIGRATION_VERSIONS, 17];

type Approval = {
  migrationId: string;
  ledgerId: string;
  manifestSha256: string;
  importSha256: string;
  proofSha256: string;
  signature: string;
  fenceSha256: string;
  bankSha256: string;
  approver: string;
  validFrom: Date;
  validUntil: Date;
};

async function activationFixture(t: TestContext, imported = true) {
  const f = await fixture(importVersions);
  t.after(() => f.close());
  const db = new Database(f.db.pool.options.connectionString!, f.db.schema, [...importVersions, 18]);
  t.after(() => db.close());
  const { rows: [identity] } = await f.db.pool.query<{ ledger_id: string }>(
    "SELECT ledger_id FROM payment_migration_ledger_identity WHERE singleton",
  );
  const approval: Approval = {
    migrationId: "1".repeat(64), ledgerId: identity!.ledger_id, manifestSha256: "2".repeat(64),
    importSha256: "3".repeat(64), proofSha256: "4".repeat(64),
    signature: signed(f.alice, "Synthetic activation approval"),
    fenceSha256: "5".repeat(64), bankSha256: "6".repeat(64),
    approver: f.alice.publicKey.toBase58(),
    validFrom: new Date(Date.now() - 60_000), validUntil: new Date(Date.now() + 60_000),
  };
  const importSignature = signed(f.alice, "Synthetic custody approval");
  if (imported) {
    await f.db.atomic(async (tx) => {
      const source = randomUUID();
      const checkpoint = randomUUID();
      await tx.query(
        `INSERT INTO payment_legacy_migration_policy
           (receiving_ledger_id,source_ledger_id,source_checkpoint,receiver_manifest_sha256,
            source_review_sha256,custody_review_sha256,approver)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [approval.ledgerId, source, checkpoint, approval.manifestSha256, "a".repeat(64), "b".repeat(64), approval.approver],
      );
      await tx.query(
        `INSERT INTO payment_migration_import
           (migration_id,receiving_ledger_id,source_ledger_id,source_checkpoint,approver,approval_signature)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [approval.migrationId, approval.ledgerId, source, checkpoint, approval.approver, importSignature],
      );
      await tx.query(
        `INSERT INTO payment_legacy_migration_receipt
           (migration_id,approval_sha256,approval_signature,payment_sha256,inventory_sha256,custody_sha256,
            receiving_transfer_sha256)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [approval.migrationId, approval.importSha256, importSignature, ...["c", "d", "e", "f"].map((a) => a.repeat(64))],
      );
      await tx.query("UPDATE deployment_state SET mode='frozen',migration_id=$1", [approval.migrationId]);
    });
  }

  function register(overrides: Partial<Approval> = {}, tx?: Tx) {
    const row = { ...approval, ...overrides };
    return (tx ?? db.pool).query(
      `INSERT INTO payment_legacy_activation_receipt
         (migration_id,receiving_ledger_id,receiver_manifest_sha256,import_approval_sha256,
          activation_proof_sha256,approval_signature,source_fence_sha256,public_bank_sha256,approver,valid_from,valid_until)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [row.migrationId, row.ledgerId, row.manifestSha256, row.importSha256, row.proofSha256,
        row.signature, row.fenceSha256, row.bankSha256, row.approver, row.validFrom, row.validUntil],
    );
  }

  async function readState(tx?: Tx) {
    const { rows: [row] } = await (tx ?? db.pool).query(
      `SELECT mode, migration_id, activated_at,
          (SELECT count(*)::integer FROM payment_legacy_activation_receipt) AS receipts
       FROM deployment_state WHERE singleton`,
    );
    return row;
  }
  return { ...f, activationDb: db, approval, importSignature, register, readState };
}

test("activation schema requires a completed legacy import", async (t) => {
  const f = await activationFixture(t, false);
  await assert.rejects(f.activationDb.migrate(), /exact frozen imported legacy receiver/);
  const { rows: [state] } = await f.db.pool.query(
    "SELECT mode, to_regclass('payment_legacy_activation_receipt') AS receipt FROM deployment_state",
  );
  assert.deepEqual(state, { mode: "isolated", receipt: null });
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET mode='serving'"), /cannot activate/);
});

test("activation requires a current approval bound to this exact receiver, import and approver", async (t) => {
  const f = await activationFixture(t);
  await f.activationDb.migrate();
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET mode='serving'"), /fresh policy-bound/);
  await assert.rejects(f.register({ ledgerId: randomUUID() }), /exact frozen imported/);
  await assert.rejects(f.register({ manifestSha256: "c".repeat(64) }), /exact frozen imported/);
  await assert.rejects(f.register({ importSha256: "d".repeat(64) }), /exact frozen imported/);
  await assert.rejects(f.register({ approver: f.bob.publicKey.toBase58() }), /exact frozen imported/);
  await assert.rejects(f.register({ signature: f.importSignature }), /exact frozen imported/);
  const time = Date.now();
  await assert.rejects(f.register({
    validFrom: new Date(time + 60_000), validUntil: new Date(time + 120_000),
  }), /fresh policy-bound/);
  await assert.rejects(f.activationDb.atomic(async (tx) => {
    const { rows: [clock] } = await tx.query<{ started_at: Date }>("SELECT transaction_timestamp() AS started_at");
    const until = new Date(clock!.started_at.getTime() + 20);
    await tx.query("SELECT pg_sleep(0.04)");
    await f.register({ validUntil: until }, tx);
  }), /fresh policy-bound/);
  assert.deepEqual(await f.readState(), {
    mode: "frozen", migration_id: f.approval.migrationId, activated_at: null, receipts: 0,
  });
});

test("activation refuses submitted deposits and unsettled payouts", async (t) => {
  const f = await activationFixture(t);
  const owner = f.alice.publicKey.toBase58();
  await f.db.pool.query(
    "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature) VALUES ('fixture-pending',$1,$2,10,'fixture-wire')",
    [owner, f.mint],
  );
  await assert.rejects(f.activationDb.migrate(), /in-flight deposit and payout/);
  await f.db.pool.query("UPDATE pending_deposits SET state='expired' WHERE receipt='fixture-pending'");
  await f.activationDb.migrate();
  await f.db.pool.query("UPDATE pending_deposits SET state='submitted' WHERE receipt='fixture-pending'");
  await assert.rejects(f.register(), /in-flight deposit and payout/);
  await f.db.pool.query("UPDATE pending_deposits SET state='expired' WHERE receipt='fixture-pending'");
  await f.db.atomic(async (tx) => {
    await tx.query(
      `INSERT INTO operations(id,fingerprint,kind,mint,owner,recipient,amount,fee,state)
       VALUES ('fixture-payout','fixture-fingerprint','withdraw',$1,$2,$2,10,0,'pending')`,
      [f.mint, owner],
    );
    await tx.query("INSERT INTO payout_jobs(id,payout_id) VALUES ('fixture-payout',$1)", [Buffer.alloc(32, 9)]);
  });
  await assert.rejects(f.register(), /in-flight deposit and payout/);
  assert.equal((await f.readState()).receipts, 0);
});

test("the activation receipt and live-mode transition commit together and cannot be replayed after freezing", async (t) => {
  const f = await activationFixture(t);
  await f.activationDb.migrate();
  await assert.rejects(f.activationDb.atomic(async (tx) => {
    await f.register({}, tx);
    assert.equal((await f.readState(tx)).mode, "serving");
    throw new Error("abort synthetic activation");
  }), /abort synthetic activation/);
  assert.deepEqual(await f.readState(), {
    mode: "frozen", migration_id: f.approval.migrationId, activated_at: null, receipts: 0,
  });
  await f.register();
  const active = await f.readState();
  assert.equal(active.mode, "serving");
  assert.equal(active.receipts, 1);
  assert.ok(active.activated_at instanceof Date);
  const { rows: [receipt] } = await f.db.pool.query("SELECT activated_at, activation_proof_sha256 FROM payment_legacy_activation_receipt");
  assert.deepEqual(receipt, { activated_at: active.activated_at, activation_proof_sha256: f.approval.proofSha256 });
  await assert.rejects(f.db.pool.query("DELETE FROM payment_legacy_activation_receipt"), /immutable/i);
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET migration_id=$1", ["e".repeat(64)]), /cannot change/);
  await f.db.pool.query("UPDATE deployment_state SET mode='frozen'");
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET activated_at=NULL"), /cannot be replayed/);
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET mode='serving'"), /cannot be replayed/);
  await assert.rejects(f.register(), /exact frozen imported/);
  assert.deepEqual(await f.readState(), { ...active, mode: "frozen" });
});
