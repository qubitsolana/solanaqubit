import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Database } from "../src/database.js";
import {
  importApproved,
  PAYMENT_MIGRATION_VERSIONS,
  readMigrationReceiver,
  type Snapshot,
  snapshotMessage,
} from "../src/migration.js";
import { fixture, signed } from "./support.js";

const legacyVersions = [...PAYMENT_MIGRATION_VERSIONS, 17];

test("legacy receiving enforcement rejects installing the opt-in schema on an active ledger", async (t) => {
  const f = await fixture(PAYMENT_MIGRATION_VERSIONS);
  t.after(() => f.close());
  const upgraded = new Database(f.db.pool.options.connectionString!, f.db.schema, legacyVersions);
  t.after(() => upgraded.close());

  await f.db.pool.query("UPDATE deployment_state SET mode='serving'");
  await assert.rejects(upgraded.migrate(), /isolated.*unused|unused.*isolated/i);
  const { rows: [state] } = await f.db.pool.query(
    "SELECT mode, to_regclass('payment_legacy_migration_policy') AS policy FROM deployment_state",
  );
  assert.deepEqual(state, { mode: "serving", policy: null });

  const owner = f.alice.publicKey.toBase58();
  await f.ledger.deposit({
    id: "fixture:existing-balance", mint: f.mint, owner, recipient: owner, amount: "100",
  }, "fixture-deposit-receipt");
  await f.db.pool.query("UPDATE deployment_state SET mode='isolated'");
  await assert.rejects(upgraded.migrate(), /isolated.*unused|unused.*isolated/i);
  assert.deepEqual(await f.ledger.balance(owner, f.mint), { privateAtoms: "100", reservedAtoms: "0" });
});

test("legacy receiving enforcement rolls back a valid signature-only import from a version 16 caller", async (t) => {
  const f = await fixture(PAYMENT_MIGRATION_VERSIONS);
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58();
  const receiver = await readMigrationReceiver(f.db, {
    genesisHash: Keypair.generate().publicKey.toBase58(),
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    releaseSha256: "a".repeat(64),
    assets: [{ mint: f.mint, decimals: 6 }],
  });
  const source = { ledgerId: randomUUID(), checkpoint: randomUUID() };
  const snapshot: Snapshot = {
    format: "qubit-balance-snapshot-v2",
    source, receiver, createdAt: "2026-01-01T00:00:00.000Z",
    balances: [{ owner, mint: f.mint, available: "100" }],
  };
  const signature = signed(f.alice, snapshotMessage(snapshot));
  const migrationId = createHash("sha256").update(snapshotMessage(snapshot)).digest("hex");
  const upgraded = new Database(f.db.pool.options.connectionString!, f.db.schema, legacyVersions);
  t.after(() => upgraded.close());
  await f.db.pool.query("UPDATE deployment_state SET mode='isolated'");
  await upgraded.migrate();
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET mode='serving'"), /legacy.*activate/i);

  const pinPolicy = () => f.db.pool.query(
    `INSERT INTO payment_legacy_migration_policy
       (receiving_ledger_id,source_ledger_id,source_checkpoint,receiver_manifest_sha256,
        source_review_sha256,custody_review_sha256,approver)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [receiver.ledgerId, source.ledgerId, source.checkpoint, "b".repeat(64), "c".repeat(64), "d".repeat(64), owner],
  );
  await pinPolicy();
  const attempt = () => importApproved(
    f.ledger, snapshot, signature, { source, receiver, approver: owner }, async () => "100",
  );
  await assert.rejects(attempt(), { code: "legacy_custody_approval_required" });
  await assert.rejects(f.db.atomic(async (tx) => {
    await f.ledger.deposit({
      id: "fixture:pre-legacy-import", mint: f.mint, owner, recipient: owner, amount: "100",
    }, "fixture-pre-legacy-receipt", tx);
    await tx.query(
      `INSERT INTO payment_migration_import
         (migration_id, receiving_ledger_id, source_ledger_id, source_checkpoint, approver, approval_signature)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [migrationId, receiver.ledgerId, source.ledgerId, source.checkpoint, owner, signature],
    );
    await tx.query("UPDATE deployment_state SET mode='frozen',migration_id=$1", [migrationId]);
  }), /policy-bound legacy migration custody approval/);
  assert.deepEqual(await f.ledger.balance(owner, f.mint), { privateAtoms: "0", reservedAtoms: "0" });
  const { rows: [rolledBack] } = await f.db.pool.query(
    `SELECT migration_id, mode,
       (SELECT count(*)::integer FROM payment_migration_import) AS imports,
       (SELECT count(*)::integer FROM payment_legacy_migration_receipt) AS custody_receipts,
       (SELECT count(*)::integer FROM operations) AS operations
     FROM deployment_state`,
  );
  assert.deepEqual(rolledBack, {
    migration_id: null, mode: "isolated", imports: 0, custody_receipts: 0, operations: 0,
  });
  await assert.rejects(f.db.pool.query("DELETE FROM payment_legacy_migration_policy"), /immutable/i);
  await assert.rejects(f.db.pool.query("TRUNCATE payment_legacy_migration_receipt"), /immutable/i);

  const custodySignature = signed(f.alice, "Synthetic custody receipt for the database guard");
  const persistReceipts = (sourceLedgerId: string) => f.db.atomic(async (tx) => {
    await tx.query(
      `INSERT INTO payment_migration_import
         (migration_id, receiving_ledger_id, source_ledger_id, source_checkpoint, approver, approval_signature)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [migrationId, receiver.ledgerId, sourceLedgerId, source.checkpoint, owner, custodySignature],
    );
    await tx.query(
      `INSERT INTO payment_legacy_migration_receipt
         (migration_id,approval_sha256,approval_signature,payment_sha256,inventory_sha256,custody_sha256,
          receiving_transfer_sha256)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [migrationId, "1".repeat(64), custodySignature, "2".repeat(64), "3".repeat(64), "4".repeat(64), "5".repeat(64)],
    );
    await tx.query("UPDATE deployment_state SET mode='frozen',migration_id=$1", [migrationId]);
  });
  await assert.rejects(persistReceipts(randomUUID()), /legacy.*custody/i);
  await persistReceipts(source.ledgerId);
  await assert.rejects(f.db.pool.query("UPDATE deployment_state SET mode='serving'"), /legacy.*activate/i);
});
