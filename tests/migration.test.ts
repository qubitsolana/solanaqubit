import { test } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import {
  exportFrozen,
  importApproved,
  readMigrationReceiver,
  snapshotMessage,
} from "../src/migration.js";
import { fixture, signed } from "./support.js";

test("a frozen migration binds one approval to one receiver and credits its exact liabilities once", async (t) => {
  const source = await fixture([1, 2, 16]);
  t.after(() => source.close());
  const dest = await fixture([1, 2, 16]);
  t.after(() => dest.close());
  const lookalike = await fixture([1, 2, 16]);
  t.after(() => lookalike.close());
  const owner = source.alice.publicKey.toBase58();
  const mints = [source.mint, dest.mint, lookalike.mint].sort();
  for (const mint of mints) {
    for (const f of [source, dest, lookalike])
      await f.ledger.addAsset(mint, "TEST", 6);
  }
  const deployment = {
    genesisHash: Keypair.generate().publicKey.toBase58(),
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    releaseSha256: "a".repeat(64),
    assets: mints.map((mint) => ({ mint, decimals: 6 })),
  };
  const receiver = await readMigrationReceiver(dest.db, deployment);
  const otherReceiver = await readMigrationReceiver(lookalike.db, deployment);
  assert.notEqual(receiver.ledgerId, otherReceiver.ledgerId);
  assert.deepEqual(receiver, { ...otherReceiver, ledgerId: receiver.ledgerId });
  assert.deepEqual(receiver.assets, deployment.assets);

  await source.ledger.deposit({
    id: "deposit:migration",
    mint: source.mint,
    owner,
    recipient: owner,
    amount: "100",
  }, "migration-original-receipt");
  await assert.rejects(exportFrozen(source.db, receiver), {
    code: "migration_not_frozen",
  });
  await source.db.pool.query("UPDATE deployment_state SET mode='frozen'");
  await source.db.pool.query(
    "INSERT INTO pending_deposits(receipt,owner,mint,amount,signature) VALUES($1,$2,$3,$4,$5)",
    ["unresolved-deposit", owner, source.mint, "5", "unresolved-signature"],
  );
  await assert.rejects(exportFrozen(source.db, receiver), { code: "pending_deposits" });
  await source.db.pool.query("UPDATE pending_deposits SET state='expired' WHERE receipt='unresolved-deposit'");
  const stale = await source.db.pool.connect();
  let snapshot;
  try {
    await stale.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    await stale.query("SELECT mode FROM deployment_state WHERE singleton");
    const exports = await Promise.all([
      exportFrozen(source.db, receiver),
      exportFrozen(source.db, receiver),
    ]);
    [snapshot] = exports;
    assert.deepEqual(exports[1], snapshot);
    await assert.rejects(
      stale.query("UPDATE deployment_state SET mode='serving'"),
      { code: "40001" },
    );
  } finally {
    await stale.query("ROLLBACK");
    stale.release();
  }
  assert.equal(snapshot.format, "qubit-balance-snapshot-v2");
  assert.deepEqual(snapshot.receiver, receiver);
  assert.deepEqual(snapshot.balances, [{ owner, mint: source.mint, available: "100" }]);
  await source.db.pool.query("SELECT pg_sleep(0.02)");
  assert.deepEqual(await exportFrozen(source.db, receiver), snapshot);
  assert.equal(
    snapshotMessage(await exportFrozen(source.db, receiver)),
    snapshotMessage(snapshot),
  );
  await assert.rejects(exportFrozen(source.db, otherReceiver), {
    code: "migration_export_target",
  });
  await assert.rejects(
    source.db.pool.query("UPDATE deployment_state SET mode='serving'"),
    /sealed this source ledger/,
  );
  await assert.rejects(
    lookalike.db.pool.query(
      "UPDATE deployment_state SET mode='frozen',migration_id=$1",
      ["f".repeat(64)],
    ),
    /receiver-bound payment migration approval/,
  );

  const policy = { approver: owner, source: snapshot.source, receiver };
  const approve = (prepared: Parameters<typeof snapshotMessage>[0]) =>
    signed(source.alice, snapshotMessage(prepared));
  const signature = approve(snapshot);
  const unexpectedBacking = async (mint: string): Promise<string> =>
    assert.fail(`Backing for ${mint} must not be read for an unapproved import.`);
  const oldPrepared = {
    format: "zer0-snapshot-v1" as const,
    source: "test-source",
    createdAt: snapshot.createdAt,
    pendingWithdrawals: 0 as const,
    balances: [{ owner, mint: source.mint, available: "100" }],
  };
  assert.equal(
    snapshotMessage(oldPrepared),
    "Solana zer0 migration approval\n" + JSON.stringify(oldPrepared),
  );
  await assert.rejects(
    importApproved(dest.ledger, oldPrepared, approve(oldPrepared), policy, unexpectedBacking),
    { code: "legacy_snapshot_approval" },
  );
  await assert.rejects(
    importApproved(lookalike.ledger, snapshot, signature, policy, unexpectedBacking),
    { code: "migration_receiver_mismatch" },
  );
  const wrongTarget = {
    ...snapshot,
    receiver: { ...receiver, releaseSha256: "b".repeat(64) },
  };
  await assert.rejects(
    importApproved(dest.ledger, wrongTarget, approve(wrongTarget), policy, unexpectedBacking),
    { code: "migration_receiver_mismatch" },
  );
  const wrongSource = {
    ...snapshot,
    source: { ...snapshot.source, ledgerId: otherReceiver.ledgerId },
  };
  await assert.rejects(
    importApproved(dest.ledger, wrongSource, approve(wrongSource), policy, unexpectedBacking),
    { code: "migration_source_mismatch" },
  );
  await assert.rejects(
    importApproved(
      dest.ledger, snapshot, signed(source.bob, snapshotMessage(snapshot)),
      policy, unexpectedBacking,
    ),
    { code: "invalid_approval" },
  );

  await assert.rejects(
    importApproved(dest.ledger, snapshot, signature, policy, async (mint) =>
      mint === source.mint ? "99" : "0"),
    { code: "backing_mismatch" },
  );
  await assert.rejects(
    importApproved(dest.ledger, snapshot, signature, policy, async (mint) =>
      mint === source.mint ? "100" : mint === dest.mint ? "1" : "0"),
    { code: "backing_mismatch" },
  );
  assert.deepEqual(await dest.ledger.balance(owner, source.mint), {
    privateAtoms: "0",
    reservedAtoms: "0",
  });

  const checked = new Set<string>();
  const exactBacking = async (mint: string) => {
    checked.add(mint);
    return mint === source.mint ? "100" : "0";
  };
  let markCreditStarted!: () => void;
  let resumeCredit!: () => void;
  const creditStarted = new Promise<void>((resolve) => { markCreditStarted = resolve; });
  const creditMayContinue = new Promise<void>((resolve) => { resumeCredit = resolve; });
  const deposit = dest.ledger.deposit.bind(dest.ledger);
  dest.ledger.deposit = async (...args) => {
    markCreditStarted();
    await creditMayContinue;
    return deposit(...args);
  };
  const imports = Promise.all([
    importApproved(dest.ledger, snapshot, signature, policy, exactBacking),
    importApproved(dest.ledger, snapshot, signature, policy, exactBacking),
  ]);
  try {
    await Promise.race([creditStarted, imports]);
    const registration = await dest.db.pool.connect();
    try {
      await registration.query("BEGIN");
      await registration.query("SET LOCAL lock_timeout='100ms'");
      await assert.rejects(registration.query(
        "INSERT INTO assets(mint,symbol,decimals) VALUES($1,'UNAPPROVED',6)",
        [Keypair.generate().publicKey.toBase58()],
      ), { code: "55P03" });
    } finally {
      await registration.query("ROLLBACK");
      registration.release();
    }
  } finally {
    resumeCredit();
  }
  const [first, concurrent] = await imports;
  dest.ledger.deposit = deposit;
  assert.equal(concurrent, first);
  assert.deepEqual(checked, new Set(mints));
  assert.equal(
    await importApproved(dest.ledger, snapshot, signature, policy, unexpectedBacking),
    first,
  );
  assert.deepEqual(await dest.ledger.balance(owner, source.mint), {
    privateAtoms: "100",
    reservedAtoms: "0",
  });
  for (const mint of [dest.mint, lookalike.mint]) {
    assert.deepEqual(await dest.ledger.balance(owner, mint), {
      privateAtoms: "0",
      reservedAtoms: "0",
    });
  }
  assert.deepEqual(await lookalike.ledger.balance(owner, source.mint), {
    privateAtoms: "0",
    reservedAtoms: "0",
  });
  assert.deepEqual(
    (await dest.db.pool.query("SELECT mode,migration_id FROM deployment_state")).rows,
    [{ mode: "frozen", migration_id: first }],
  );
  assert.deepEqual(
    (await dest.db.pool.query("SELECT migration_id,receiving_ledger_id,source_checkpoint FROM payment_migration_import")).rows,
    [{ migration_id: first, receiving_ledger_id: receiver.ledgerId, source_checkpoint: snapshot.source.checkpoint }],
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
  await assert.rejects(dest.db.pool.query("UPDATE journal SET event_type='tampered'"));
});
