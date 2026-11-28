import { test } from "node:test";
import assert from "node:assert/strict";
import {
  exportFrozen,
  importApproved,
  snapshotMessage,
} from "../src/migration.js";
import { fixture, signed } from "./support.js";

test("migration needs a frozen source, exact backing and approval; import remains frozen and idempotent", async (t) => {
  const source = await fixture(),
    dest = await fixture();
  t.after(async () => {
    await source.close();
    await dest.close();
  });
  const owner = source.alice.publicKey.toBase58();
  await source.ledger.deposit(
    {
      id: "deposit:migration",
      mint: source.mint,
      owner,
      recipient: owner,
      amount: "100",
    },
    "migration-original-receipt",
  );
  await assert.rejects(exportFrozen(source.db, "test-source"), {
    code: "migration_not_frozen",
  });
  await source.db.pool.query("UPDATE deployment_state SET mode='frozen'");
  const snapshot = await exportFrozen(source.db, "test-source");
  await dest.ledger.addAsset(source.mint, "TEST", 6);
  const signature = signed(source.alice, snapshotMessage(snapshot));
  await assert.rejects(
    importApproved(dest.ledger, snapshot, signature, owner, async () => "99"),
    { code: "backing_mismatch" },
  );
  await assert.rejects(
    importApproved(
      dest.ledger,
      snapshot,
      signed(source.bob, snapshotMessage(snapshot)),
      owner,
      async () => "100",
    ),
    { code: "invalid_approval" },
  );
  const first = await importApproved(
    dest.ledger,
    snapshot,
    signature,
    owner,
    async () => "100",
  );
  assert.equal(
    await importApproved(
      dest.ledger,
      snapshot,
      signature,
      owner,
      async () => "100",
    ),
    first,
  );
  assert.deepEqual(await dest.ledger.balance(owner, source.mint), {
    privateAtoms: "100",
    reservedAtoms: "0",
  });
  assert.equal(
    (await dest.db.pool.query("SELECT mode FROM deployment_state")).rows[0]
      .mode,
    "frozen",
  );
  assert((await dest.ledger.audit()).every((x) => x.balanced));
  await assert.rejects(
    dest.ledger.transfer({
      id: "send:after-import",
      mint: source.mint,
      owner,
      recipient: source.bob.publicKey.toBase58(),
      amount: "1",
    }),
    { code: "frozen" },
  );
  await assert.rejects(
    dest.db.pool.query("UPDATE journal SET event_type='tampered'"),
  );
});
