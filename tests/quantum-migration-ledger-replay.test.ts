import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection, type GetAccountInfoConfig, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { Pool } from "pg";
import { Database, type Tx } from "../src/database.js";
import { digest } from "../src/domain.js";
import { Ledger } from "../src/ledger.js";
import { encodeCommand, MIGRATE, SOL_ASSET, type QuantumCommand } from "../src/quantum/messages.js";
import { encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { captureMigrationCustodyBefore, verifyMigrationCustodyTransfer } from "../src/quantum/migration-custody.js";
import { creditReviewedSlhMigrationSuccessor } from "../src/quantum/migration-successor-binding.js";
import {
  checkSourceMigrationReceivingReadiness,
  pinSourceMigrationRehearsal,
  readSettledSourceMigration,
  readSourceMigrationHandoff,
  recordSourceMigrationSubmission,
  releaseExpiredSourceMigration,
  reserveSourceMigration,
  resumeSourceMigration,
  SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS,
  SOURCE_MIGRATION_CORROBORATION_VERSIONS,
  SOURCE_MIGRATION_FENCED_WRITER_VERSIONS,
  SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS,
  settleSourceMigration,
} from "../src/quantum/source-migration-rehearsal.js";
import {
  creditSuccessorReceipt,
  pinSuccessorReceiptRehearsal,
  readSuccessorMigrationLedgerId,
  readSuccessorMigrationWriter,
  resumeReviewedSuccessorByReceipt,
  SUCCESSOR_FENCED_WRITER_VERSIONS,
  SUCCESSOR_PINNED_LEDGER_VERSIONS,
  type SuccessorReceiptRehearsal,
} from "../src/quantum/successor-receipt-credit.js";
import { outboundReceiptAddress } from "../src/quantum/vault.js";
import { recordSuccessorCreditRollback } from "../src/quantum/successor-writer-authority.js";
import { discriminator, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";
import { successorWriterFixture } from "./quantum-successor-writer-fixture.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const custodyVersions = [1, 2, 6, 7, 8];
const resumableVersions = [...custodyVersions, 9, 10, 11];
const SUCCESSOR_DATABASE = process.env.TEST_SUCCESSOR_DATABASE_URL;

function clockObserver(
  rpc: Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">,
  receiptAddress: string,
  clockUnixTimestamp: bigint,
) {
  return {
    ...rpc,
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig) {
      assert.deepEqual(addresses.map((address) => address.toBase58()), [SYSVAR_CLOCK_PUBKEY.toBase58(), receiptAddress]);
      const { context, value } = await rpc.getAccountInfoAndContext(addresses[1]!, options);
      const data = Buffer.alloc(40);
      data.writeBigUInt64LE(BigInt(context.slot));
      data.writeBigInt64LE(clockUnixTimestamp, 32);
      const clock = {
        owner: new PublicKey("Sysvar1111111111111111111111111111111111111"), executable: false, data, lamports: 1,
      };
      return { context, value: [clock, value] };
    },
  };
}

async function fixture(t: TestContext, sourceVersions = [1, 2, 6]) {
  const suffix = randomBytes(6).toString("hex");
  const sourceSchema = `qubit_source_rehearsal_${suffix}`;
  const successorSchema = `qubit_successor_rehearsal_${suffix}`;
  const sourceDb = new Database(DATABASE, sourceSchema, sourceVersions);
  const successorDb = new Database(DATABASE, successorSchema, [1, 2, 5]);
  t.after(async () => {
    try {
      await sourceDb.pool.query(`DROP SCHEMA IF EXISTS ${sourceSchema}, ${successorSchema} CASCADE`);
    } finally {
      await Promise.all([sourceDb.close(), successorDb.close()]);
    }
  });
  await Promise.all([sourceDb.migrate(), successorDb.migrate()]);

  const config: SuccessorReceiptRehearsal = {
    mode: "rehearsal",
    genesisHash: "isolated-migration-replay-test",
    sourceProgramId: key(1).toBase58(),
    sourceConfigId: key(2).toBase58(),
    successorProgramId: key(4).toBase58(),
    successorConfigId: key(5).toBase58(),
  };
  await Promise.all([
    pinSourceMigrationRehearsal(sourceDb, config),
    pinSuccessorReceiptRehearsal(successorDb, config),
  ]);
  const validate = (value: unknown) => new PublicKey(value as string).toBase58();
  const source = new Ledger(sourceDb, config.sourceConfigId, validate);
  const successor = new Ledger(successorDb, config.successorConfigId, validate);
  const asset = key(7).toBase58();
  const policy = key(3).toBase58();
  const successorPolicy = key(6).toBase58();
  const amount = 9007199254740993n;
  const sourceInitial = amount + 5n;
  const successorInitial = 2n;
  await Promise.all([
    source.addAsset(asset, "SPL", 6),
    successor.addAsset(asset, "SPL", 6),
  ]);
  await Promise.all([
    source.deposit({ id: "fund:source", owner: policy, recipient: policy, mint: asset, amount: sourceInitial.toString() }, "receipt:source"),
    successor.deposit({ id: "fund:successor", owner: successorPolicy, recipient: successorPolicy, mint: asset, amount: successorInitial.toString() }, "receipt:successor"),
  ]);

  const target: MigrationTarget = {
    program: config.successorProgramId,
    config: config.successorConfigId,
    policy: successorPolicy,
    vault: tokenAddress(key(5), key(7)).toBase58(),
    codeHash: Buffer.alloc(32, 8),
    stateHash: Buffer.alloc(32, 9),
    keyFingerprint: Buffer.alloc(32, 10),
    codeLength: 100,
    protocolVersion: 2,
    suiteId: 2,
  };
  const command: QuantumCommand = {
    kind: MIGRATE,
    policy,
    epoch: "1",
    nonce: Buffer.alloc(32, 11),
    asset,
    amount: amount.toString(),
    destination: target.vault,
    nextKey: target.program,
    nextKeyHash: migrationTargetHash(target),
    expiresAt: String(Math.floor(Date.now() / 1000) + 600),
  };
  const receiptAddress = outboundReceiptAddress(key(1), key(2), command.nonce);
  const data = Buffer.alloc(376);
  discriminator("account", "MigrationReceipt").copy(data);
  key(2).toBuffer().copy(data, 8);
  key(3).toBuffer().copy(data, 40);
  Buffer.from(command.nonce).copy(data, 72);
  key(7).toBuffer().copy(data, 104);
  data.writeBigUInt64LE(amount, 136);
  encodeMigrationTarget(target).copy(data, 144);
  const sourceVault = tokenAddress(key(2), key(7));
  const receipt = { executable: false, owner: key(1), data, lamports: 1, rentEpoch: 0 };
  let slot = 100;
  let present = false;
  let sourceAtoms = sourceInitial;
  let successorAtoms = successorInitial;
  function observe(
    finalizedSlot: number,
    hasReceipt: boolean,
    sourceBalance = hasReceipt ? sourceInitial - amount : sourceInitial,
    successorBalance = hasReceipt ? successorInitial + amount : successorInitial,
  ) {
    slot = finalizedSlot;
    present = hasReceipt;
    sourceAtoms = sourceBalance;
    successorAtoms = successorBalance;
  }
  const reads: { kind: "receipt" | "custody"; minContextSlot: number | undefined }[] = [];
  function recordFinalizedRead(
    kind: "receipt" | "custody",
    options: GetAccountInfoConfig | GetMultipleAccountsConfig | string | undefined,
  ) {
    assert.ok(options && typeof options === "object");
    assert.equal(options.commitment, "finalized");
    reads.push({ kind, minContextSlot: options.minContextSlot });
  }
  function tokenPool(authority: PublicKey, atoms: bigint) {
    const data = Buffer.alloc(165);
    key(7).toBuffer().copy(data);
    authority.toBuffer().copy(data, 32);
    data.writeBigUInt64LE(atoms, 64);
    data[108] = 1;
    return { executable: false, owner: TOKEN_PROGRAM, data, lamports: 1 };
  }
  const rpc = {
    async getGenesisHash() { return config.genesisHash; },
    async getAccountInfoAndContext(address: PublicKey, options?: GetAccountInfoConfig | string) {
      assert.equal(address.toBase58(), receiptAddress.toBase58());
      recordFinalizedRead("receipt", options);
      return { context: { slot }, value: present ? receipt : null };
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      assert.deepEqual(addresses.map((address) => address.toBase58()), [
        sourceVault.toBase58(), target.vault, receiptAddress.toBase58(),
      ]);
      recordFinalizedRead("custody", options);
      return {
        context: { slot },
        value: [
          tokenPool(key(2), sourceAtoms),
          tokenPool(key(5), successorAtoms),
          present ? receipt : null,
        ],
      };
    },
  };
  const checkLiabilities = async (sourceBacking: bigint, successorBacking: bigint, inFlight = 0n) => {
    const ledgerAudit = (value: bigint) => [{ mint: asset, backing: value.toString(), liabilities: value.toString(), balanced: true }];
    const before = await Promise.all([source.audit(), successor.audit()]);
    assert.deepEqual(before, [ledgerAudit(sourceBacking), ledgerAudit(successorBacking)]);
    assert.equal(sourceBacking + successorBacking + inFlight, sourceInitial + successorInitial);
  };

  return {
    amount, asset, checkLiabilities, command, config, observe, policy, reads, rpc, source,
    sourceDb, sourceInitial, sourceSchema, successor, successorDb, successorInitial,
    successorPolicy, successorSchema, target,
  };
}

test("an interrupted successor credit resumes after source settlement without duplicating liabilities", async (t) => {
  const {
    amount, asset, checkLiabilities, command, config, observe, policy, rpc, source,
    sourceDb, sourceInitial, sourceSchema, successor, successorDb, successorInitial,
    successorPolicy, successorSchema, target,
  } = await fixture(t);

  assert.equal(await creditSuccessorReceipt(successorDb, config, rpc, command, target), null);
  const hold = await reserveSourceMigration(sourceDb, config, rpc, command, target);
  assert.equal(hold.finalizedSlot, null);
  assert.deepEqual(await source.balance(policy, asset), { privateAtoms: "5", reservedAtoms: amount.toString() });
  await checkLiabilities(sourceInitial, successorInitial);
  const baseline = await captureMigrationCustodyBefore(
    rpc, config, command, target, hold.observedAbsentSlot,
  );

  // The simulated source transfer first becomes observable at a later finalized slot.
  observe(101, true);
  const custody = await verifyMigrationCustodyTransfer(rpc, config, command, target, baseline);
  assert.ok(custody);
  const debit = await settleSourceMigration(sourceDb, config, rpc, command, target, custody.after.finalizedSlot);
  assert.deepEqual(debit, { ...hold, finalizedSlot: 101 });
  assert.deepEqual(await source.balance(policy, asset), { privateAtoms: "5", reservedAtoms: "0" });
  await checkLiabilities(5n, successorInitial, amount);

  // A failure after the source commit rolls back every partial successor write.
  await successorDb.pool.query(`
    CREATE FUNCTION fail_migration_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'interrupted successor credit'; END; $$;
    CREATE TRIGGER fail_migration_credit BEFORE INSERT ON journal
    FOR EACH ROW EXECUTE FUNCTION fail_migration_credit();`);
  await assert.rejects(creditSuccessorReceipt(successorDb, config, rpc, command, target, 101), /interrupted successor credit/);
  assert.equal((await successorDb.pool.query("SELECT count(*)::int AS count FROM successor_receipt_credits")).rows[0].count, 0);
  await checkLiabilities(5n, successorInitial, amount);
  await successorDb.pool.query("DROP TRIGGER fail_migration_credit ON journal");

  const resumedSource = new Database(DATABASE, sourceSchema, [1, 2, 6]);
  const resumedSuccessor = new Database(DATABASE, successorSchema, [1, 2, 5]);
  t.after(() => Promise.all([resumedSource.close(), resumedSuccessor.close()]));
  observe(102, true);
  assert.deepEqual(await settleSourceMigration(resumedSource, config, rpc, command, target, 101), debit);
  const credit = await creditSuccessorReceipt(resumedSuccessor, config, rpc, command, target, 101);
  assert.equal(credit?.receiptAddress, debit?.receiptAddress);
  assert.equal(credit?.finalizedSlot, 102);
  assert.equal(credit?.successorPolicy, successorPolicy);
  assert.deepEqual(await successor.balance(successorPolicy, asset), { privateAtoms: (successorInitial + amount).toString(), reservedAtoms: "0" });
  await checkLiabilities(5n, successorInitial + amount);

  observe(105, true);
  assert.deepEqual(await Promise.all([
    settleSourceMigration(sourceDb, config, rpc, command, target, 102),
    creditSuccessorReceipt(successorDb, config, rpc, command, target, 102),
  ]), [debit, credit]);
  assert.equal((await sourceDb.pool.query("SELECT count(*)::int AS count FROM source_migration_debits")).rows[0].count, 1);
  assert.equal((await successorDb.pool.query("SELECT count(*)::int AS count FROM successor_receipt_credits")).rows[0].count, 1);
  await checkLiabilities(5n, successorInitial + amount);
  assert.equal(custody.after.source.atoms, (await source.audit())[0]?.backing);
  assert.equal(custody.after.successor.atoms, (await successor.audit())[0]?.backing);
});

test("the custody-gated source debit survives retry and rejects unverified custody changes", async (t) => {
  const {
    amount, asset, checkLiabilities, command, config, observe, policy, reads, rpc,
    source, sourceDb, sourceInitial, sourceSchema, successorInitial, target,
  } = await fixture(t, custodyVersions);
  const hold = await reserveSourceMigration(sourceDb, config, rpc, command, target);
  assert.deepEqual(reads.map(({ kind }) => kind), ["custody"]);
  await assert.rejects(settleSourceMigration(sourceDb, config, rpc, command, target, 0, undefined, { ...rpc }),
    /Migration corroboration requires rehearsal schema version 12/);
  assert.deepEqual(reads.map(({ kind }) => kind), ["custody"]);
  assert.equal(hold.observedAbsentSlot, 100);
  const { rows: [held] } = await sourceDb.pool.query(
    "SELECT custody_baseline FROM source_migration_holds WHERE receipt_address=$1", [hold.receiptAddress],
  );
  assert.equal(held.custody_baseline.receiptAddress, hold.receiptAddress);
  assert.equal(held.custody_baseline.finalizedSlot, 100);
  assert.equal(held.custody_baseline.source.atoms, sourceInitial.toString());
  assert.equal(held.custody_baseline.successor.atoms, successorInitial.toString());

  const settle = (db = sourceDb, minContextSlot = 0) =>
    settleSourceMigration(db, config, rpc, command, target, minContextSlot);
  const readDebit = (db = sourceDb) => readSettledSourceMigration(db, config, command, target);
  const assertStillReserved = async () => {
    assert.equal(await readDebit(), null);
    assert.deepEqual(await source.balance(policy, asset), {
      privateAtoms: "5", reservedAtoms: amount.toString(),
    });
    assert.deepEqual((await sourceDb.pool.query("SELECT receipt_address FROM source_migration_outcomes")).rows, []);
    await checkLiabilities(sourceInitial, successorInitial);
  };

  observe(101, false);
  assert.equal(await settle(), null);
  observe(100, true);
  await assert.rejects(settle(), /stale finalized context/);
  observe(101, true);
  await assert.rejects(settle(sourceDb, 102), /stale finalized context/);
  assert.equal(reads.at(-1)?.minContextSlot, 102);
  observe(102, true, 5n, successorInitial + amount + 1n);
  await assert.rejects(settle(), /custody deltas differ/);
  observe(103, true, 4n, successorInitial + amount);
  await assert.rejects(settle(), /custody deltas differ/);
  await assertStillReserved();

  // Interrupt the outcome write before commit, then resume from a fresh pool.
  await sourceDb.pool.query(`
    CREATE FUNCTION fail_custody_debit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'interrupted custody debit'; END; $$;
    CREATE TRIGGER fail_custody_debit BEFORE INSERT ON source_migration_outcomes
    FOR EACH ROW EXECUTE FUNCTION fail_custody_debit();`);
  observe(104, true);
  await assert.rejects(settle(), /interrupted custody debit/);
  await assertStillReserved();
  await sourceDb.pool.query("DROP TRIGGER fail_custody_debit ON source_migration_outcomes");
  const resumedSource = new Database(DATABASE, sourceSchema, custodyVersions);
  t.after(() => resumedSource.close());
  const debit = await settle(resumedSource);
  assert.ok(debit);
  assert.equal(debit.finalizedSlot, 104);
  assert.deepEqual(await readDebit(sourceDb), debit);
  assert.deepEqual(await source.balance(policy, asset), { privateAtoms: "5", reservedAtoms: "0" });
  await checkLiabilities(5n, successorInitial, amount);
  const { rows: outcomes } = await resumedSource.pool.query(
    "SELECT outcome,custody_result FROM source_migration_outcomes WHERE receipt_address=$1", [hold.receiptAddress],
  );
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].outcome, "debited");
  assert.equal(outcomes[0].custody_result.finalizedSlot, 104);
  assert.equal(outcomes[0].custody_result.source.atoms, "5");
  assert.equal(outcomes[0].custody_result.successor.atoms, (successorInitial + amount).toString());

  // Later vault activity changes the net deltas. Replays still verify the exact receipt.
  observe(106, true, 22n, successorInitial + amount - 1n);
  const seenBeforeReplay = reads.length;
  assert.deepEqual(await settle(resumedSource, 105), debit);
  assert.deepEqual(reads.slice(seenBeforeReplay), [{ kind: "receipt", minContextSlot: 105 }]);
  observe(107, false);
  await assert.rejects(settle(resumedSource), /previously observed finalized migration receipt is missing/);
  assert.deepEqual(await readDebit(resumedSource), debit);
  await checkLiabilities(5n, successorInitial, amount);

  const upgraded = new Database(DATABASE, sourceSchema, [...custodyVersions, 9]);
  t.after(() => upgraded.close());
  await upgraded.migrate();
  observe(108, true);
  assert.deepEqual(await readDebit(upgraded), debit);
  assert.deepEqual(await settle(upgraded), debit);
  const beforeSignatureRetry = reads.length;
  await assert.rejects(
    settleSourceMigration(upgraded, config, rpc, command, target, 0, "unrecorded-signature"),
    /custody snapshots instead of a recorded transaction/,
  );
  assert.equal(reads.length, beforeSignatureRetry);
  assert.equal((await upgraded.pool.query("SELECT transaction_custody FROM source_migration_outcomes")).rows[0].transaction_custody, null);
});

test("custody schema upgrades preserve legacy rows without treating them as verified", async (t) => {
  for (const alreadyDebited of [false, true]) {
    await t.test(alreadyDebited ? "legacy debit" : "legacy pending hold", async (subtest) => {
      const {
        amount, asset, checkLiabilities, command, config, observe, policy, reads, rpc, source,
        sourceDb, sourceInitial, sourceSchema, successorDb, successorInitial, target,
      } = await fixture(subtest, [1, 2, 6, 7]);
      const hold = await reserveSourceMigration(sourceDb, config, rpc, command, target);
      observe(101, true);
      if (alreadyDebited) {
        const legacy = await settleSourceMigration(sourceDb, config, rpc, command, target);
        assert.equal(legacy?.finalizedSlot, 101);
      }
      const upgraded = new Database(DATABASE, sourceSchema, custodyVersions);
      subtest.after(() => upgraded.close());
      await upgraded.migrate();
      const loadOutcome = async () => (await upgraded.pool.query(
        "SELECT outcome, finalized_slot, custody_result FROM source_migration_outcomes WHERE receipt_address=$1",
        [hold.receiptAddress],
      )).rows;
      const priorOutcome = alreadyDebited ? [{ outcome: "debited", finalized_slot: "101", custody_result: null }] : [];
      assert.deepEqual(await loadOutcome(), priorOutcome);
      const { rows: [legacyHold] } = await upgraded.pool.query(
        "SELECT custody_baseline FROM source_migration_holds WHERE receipt_address=$1", [hold.receiptAddress],
      );
      assert.equal(legacyHold.custody_baseline, null);

      const noCustody = /no verified custody (baseline|result)/;
      const rpcCalls = reads.length;
      await assert.rejects(settleSourceMigration(upgraded, config, rpc, command, target), noCustody);
      assert.deepEqual(await loadOutcome(), priorOutcome);
      assert.equal(reads.length, rpcCalls);
      if (alreadyDebited) {
        await assert.rejects(readSettledSourceMigration(upgraded, config, command, target), noCustody);
        await assert.rejects(creditReviewedSlhMigrationSuccessor(upgraded, successorDb, config, rpc, command, target, {
          domain: Buffer.alloc(32, 12), ownerKeyRecord: key(13).toBase58(),
          operatorKeyRecord: key(14).toBase58(), operatorFingerprint: Buffer.alloc(32, 15),
        }), noCustody);
        assert.equal(reads.length, rpcCalls);
        assert.deepEqual(await loadOutcome(), priorOutcome);
        assert.deepEqual((await successorDb.pool.query("SELECT operation_id FROM successor_receipt_credits")).rows, []);
        await checkLiabilities(5n, successorInitial, amount);
        return;
      }

      assert.deepEqual(await source.balance(policy, asset), { privateAtoms: "5", reservedAtoms: amount.toString() });
      const clockUnixTimestamp = command.expiresAt;
      const expiryRpc = {
        getGenesisHash: rpc.getGenesisHash,
        async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig) {
          assert.deepEqual(addresses.map((address) => address.toBase58()), [
            SYSVAR_CLOCK_PUBKEY.toBase58(), hold.receiptAddress,
          ]);
          const { context, value } = await rpc.getAccountInfoAndContext(addresses[1]!, options);
          const data = Buffer.alloc(40);
          data.writeBigUInt64LE(BigInt(context.slot));
          data.writeBigInt64LE(BigInt(clockUnixTimestamp), 32);
          const clock = { owner: new PublicKey("Sysvar1111111111111111111111111111111111111"), executable: false, data, lamports: 1 };
          return { context, value: [clock, value] };
        },
      };
      observe(102, true);
      await assert.rejects(releaseExpiredSourceMigration(upgraded, config, expiryRpc, command, target), /outbound account exists/);
      assert.deepEqual(await loadOutcome(), []);
      observe(103, false);
      assert.deepEqual(await releaseExpiredSourceMigration(upgraded, config, expiryRpc, command, target), {
        receiptAddress: hold.receiptAddress, finalizedSlot: 103, clockUnixTimestamp,
      });
      assert.deepEqual(await loadOutcome(), [{ outcome: "expired", finalized_slot: "103", custody_result: null }]);
      assert.deepEqual(await source.balance(policy, asset), { privateAtoms: sourceInitial.toString(), reservedAtoms: "0" });
      await checkLiabilities(sourceInitial, successorInitial);
    });
  }
});

test("receipt-only recovery uses the stored plan and requires finalized expiry evidence", async (t) => {
  for (const present of [false, true]) {
    await t.test(present ? "an outbound account retains the hold" : "an expired hold releases once", async (subtest) => {
      const f = await fixture(subtest, resumableVersions);
      const hold = await reserveSourceMigration(f.sourceDb, f.config, f.rpc, f.command, f.target);
      const { rows } = await f.sourceDb.pool.query(
        "SELECT reviewed_command, reviewed_target FROM source_migration_holds WHERE receipt_address=$1", [hold.receiptAddress],
      );
      assert.deepEqual(rows, [{ reviewed_command: encodeCommand(f.command), reviewed_target: encodeMigrationTarget(f.target) }]);
      const resumed = new Database(DATABASE, f.sourceSchema, resumableVersions);
      subtest.after(() => resumed.close());
      const noRpc = {
        async getGenesisHash(): Promise<never> { throw new Error("A stored result should not read RPC"); },
        async getAccountInfoAndContext(): Promise<never> { throw new Error("Unexpected account read"); },
        async getMultipleAccountsInfoAndContext(): Promise<never> { throw new Error("Unexpected finalized read"); },
      };
      assert.equal(await resumeSourceMigration(resumed, noRpc, key(25).toBase58()), null);
      const deadline = BigInt(f.command.expiresAt);
      f.observe(101, false);
      const early = clockObserver(f.rpc, hold.receiptAddress, deadline - 1n);
      assert.deepEqual(await resumeSourceMigration(resumed, early, hold.receiptAddress, 101), {
        state: "reserved", hold, reason: "awaiting_submission",
      });
      f.observe(102, present);
      const atExpiry = clockObserver(f.rpc, hold.receiptAddress, deadline);
      const result = await resumeSourceMigration(resumed, atExpiry, hold.receiptAddress, 102);
      if (present) {
        assert.deepEqual(result, { state: "reserved", hold, reason: "receipt_needs_verification" });
        assert.deepEqual(await f.source.balance(f.policy, f.asset), { privateAtoms: "5", reservedAtoms: hold.amount });
        assert.equal(await readSettledSourceMigration(resumed, f.config, f.command, f.target), null);
      } else {
        assert.deepEqual(result, {
          state: "expired", expiry: { receiptAddress: hold.receiptAddress, finalizedSlot: 102, clockUnixTimestamp: deadline.toString() },
        });
        assert.deepEqual(await resumeSourceMigration(resumed, noRpc, hold.receiptAddress), result);
        assert.deepEqual(await f.source.balance(f.policy, f.asset), { privateAtoms: f.sourceInitial.toString(), reservedAtoms: "0" });
      }
    });
  }
});

test("the version 11 upgrade preserves explicit recovery of an open version 10 hold", async (t) => {
  const f = await fixture(t, resumableVersions.slice(0, -1));
  const hold = await reserveSourceMigration(f.sourceDb, f.config, f.rpc, f.command, f.target);
  const resumed = new Database(DATABASE, f.sourceSchema, resumableVersions);
  t.after(() => resumed.close());
  await resumed.migrate();
  const deadline = BigInt(f.command.expiresAt);
  f.observe(101, false);
  const observer = clockObserver(f.rpc, hold.receiptAddress, deadline);
  const before = f.reads.length;
  await assert.rejects(resumeSourceMigration(resumed, observer, hold.receiptAddress), /legacy hold requires its original reviewed plan/);
  assert.equal(f.reads.length, before);
  assert.deepEqual(await releaseExpiredSourceMigration(resumed, f.config, observer, f.command, f.target), {
    receiptAddress: hold.receiptAddress, finalizedSlot: 101, clockUnixTimestamp: deadline.toString(),
  });
  assert.deepEqual(await f.source.balance(f.policy, f.asset), { privateAtoms: f.sourceInitial.toString(), reservedAtoms: "0" });
});

test("the witness must independently confirm expiry before the rehearsal releases a hold", async (t) => {
  const f = await fixture(t, resumableVersions);
  const hold = await reserveSourceMigration(f.sourceDb, f.config, f.rpc, f.command, f.target);
  const db = new Database(DATABASE, f.sourceSchema, SOURCE_MIGRATION_CORROBORATION_VERSIONS);
  t.after(() => db.close());
  await db.migrate();
  const deadline = BigInt(f.command.expiresAt);
  const read = f.rpc.getAccountInfoAndContext;
  const laterRpc = {
    ...f.rpc,
    async getAccountInfoAndContext(address: PublicKey, options?: GetAccountInfoConfig | string) {
      const result = await read(address, options);
      return { ...result, context: { slot: result.context.slot + 1 } };
    },
  };
  f.observe(101, false);
  const primary = clockObserver(f.rpc, hold.receiptAddress, deadline);
  const witness = clockObserver(laterRpc, hold.receiptAddress, deadline + 1n);
  await assert.rejects(resumeSourceMigration(f.sourceDb, primary, hold.receiptAddress), /schema versions do not match/);
  await assert.rejects(resumeSourceMigration(db, primary, hold.receiptAddress), /independent finalized RPC witness/);
  await assert.rejects(resumeSourceMigration(db, primary, hold.receiptAddress, 0, primary), /independent finalized RPC witness/);
  await assert.rejects(resumeSourceMigration(
    db, primary, hold.receiptAddress, 0, { ...witness, async getGenesisHash() { return "different-local-chain"; } },
  ), /wrong network/);
  await assert.rejects(resumeSourceMigration(
    db, primary, hold.receiptAddress, 0, clockObserver(f.rpc, hold.receiptAddress, deadline + 1n),
  ), /Clock observations disagree/);
  await assert.rejects(resumeSourceMigration(
    db, primary, hold.receiptAddress, 0, clockObserver(laterRpc, hold.receiptAddress, deadline - 1n),
  ), /Clock observations disagree/);
  assert.deepEqual(await resumeSourceMigration(
    db, clockObserver(f.rpc, hold.receiptAddress, deadline - 1n), hold.receiptAddress, 0, witness,
  ), { state: "reserved", hold, reason: "awaiting_submission" });
  assert.deepEqual(await f.source.balance(f.policy, f.asset), { privateAtoms: "5", reservedAtoms: hold.amount });
  const { rows: before } = await db.pool.query("SELECT receipt_address FROM source_migration_outcomes");
  assert.deepEqual(before, []);
  await assert.rejects(db.pool.query(
    `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, clock_unix_timestamp)
     VALUES ($1, $2, 'expired', $3)`, [hold.receiptAddress, 101, deadline.toString()],
  ), { code: "23514", constraint: "source_migration_corroboration_required" });

  const expiry = {
    receiptAddress: hold.receiptAddress, finalizedSlot: 101, clockUnixTimestamp: deadline.toString(),
  };
  // The order of connections does not change the common observation floor.
  const result = await resumeSourceMigration(db, witness, hold.receiptAddress, 0, primary);
  assert.deepEqual(result, { state: "expired", expiry });
  assert.deepEqual(await readSourceMigrationHandoff(db, hold.receiptAddress), { state: "expired" });
  const { rows: after } = await db.pool.query(
    `SELECT finalized_slot, corroborated_slot, clock_unix_timestamp, corroborated_clock_unix_timestamp
     FROM source_migration_outcomes WHERE receipt_address=$1`, [hold.receiptAddress],
  );
  assert.deepEqual(after, [{
    finalized_slot: "101", corroborated_slot: "102", clock_unix_timestamp: deadline.toString(),
    corroborated_clock_unix_timestamp: (deadline + 1n).toString(),
  }]);
  assert.deepEqual(await f.source.balance(f.policy, f.asset), { privateAtoms: f.sourceInitial.toString(), reservedAtoms: "0" });
});

test("a receipt visible to either finalized provider keeps the source hold reserved", async (t) => {
  const f = await fixture(t, [...SOURCE_MIGRATION_CORROBORATION_VERSIONS]);
  const hold = await reserveSourceMigration(f.sourceDb, f.config, f.rpc, f.command, f.target);
  f.observe(101, true);
  const hidingRpc = {
    ...f.rpc,
    async getAccountInfoAndContext(address: PublicKey, options?: GetAccountInfoConfig | string) {
      const result = await f.rpc.getAccountInfoAndContext(address, options);
      return { ...result, value: null };
    },
  };
  const deadline = BigInt(f.command.expiresAt);
  const result = await resumeSourceMigration(
    f.sourceDb, clockObserver(hidingRpc, hold.receiptAddress, deadline), hold.receiptAddress, 101,
    clockObserver(f.rpc, hold.receiptAddress, deadline),
  );
  assert.deepEqual(result, { state: "reserved", hold, reason: "receipt_needs_verification" });
  assert.deepEqual(await f.source.balance(f.policy, f.asset), { privateAtoms: "5", reservedAtoms: hold.amount });
});

test("the source writer permit fences a copied successor and an interrupted credit", {
  skip: SUCCESSOR_DATABASE === undefined ? "requires the second disposable PostgreSQL cluster" : false,
  timeout: 30_000,
}, async (t) => {
  const secondOrigin = new URL(SUCCESSOR_DATABASE!);
  assert.ok(["postgres:", "postgresql:"].includes(secondOrigin.protocol));
  assert.ok(["127.0.0.1", "localhost"].includes(secondOrigin.hostname));
  assert.equal(secondOrigin.port, "55440");
  assert.equal(secondOrigin.pathname, "/zer0_candidate");
  assert.equal(secondOrigin.search + secondOrigin.hash, "");
  const suffix = randomBytes(6).toString("hex");
  const sourceSchema = `qubit_source_rehearsal_${suffix}`;
  const receiverSchema = `qubit_successor_rehearsal_${suffix}`;
  const originalDatabase = `qubit_writer_${suffix}`;
  const cloneDatabase = `qubit_clone_${suffix}`;
  const withAsyncCommit = (url: URL, schema: string) => {
    url.searchParams.set("options", `-c search_path=${schema} -c synchronous_commit=off`);
    return url.toString();
  };
  const forDatabase = (database: string) => {
    const url = new URL(secondOrigin);
    url.pathname = "/" + database;
    return withAsyncCommit(url, receiverSchema);
  };
  const sourceDb = new Database(
    withAsyncCommit(new URL(DATABASE), sourceSchema), sourceSchema, SOURCE_MIGRATION_FENCED_WRITER_VERSIONS,
  );
  const admin = new Pool({ connectionString: secondOrigin.toString(), statement_timeout: 10_000 });
  let originalDb: Database | undefined;
  let cloneDb: Database | undefined;
  t.after(async () => {
    try {
      await Promise.all([originalDb?.close(), cloneDb?.close()]);
      await admin.query(`DROP DATABASE IF EXISTS ${cloneDatabase}`);
      await admin.query(`DROP DATABASE IF EXISTS ${originalDatabase}`);
    } finally {
      try {
        await sourceDb.pool.query(`DROP SCHEMA IF EXISTS ${sourceSchema} CASCADE`);
      } finally {
        await Promise.all([sourceDb.close(), admin.end()]);
      }
    }
  });

  const f = successorWriterFixture();
  const { deployment, command, target } = f;
  const canonical = (address: unknown) => new PublicKey(address as string).toBase58();
  const receiverLedger = (db: Database) => new Ledger(db, deployment.successorConfigId, canonical);
  await admin.query(`CREATE DATABASE ${originalDatabase}`);
  originalDb = new Database(forDatabase(originalDatabase), receiverSchema, SUCCESSOR_FENCED_WRITER_VERSIONS);
  await Promise.all([sourceDb.migrate(), originalDb.migrate()]);
  await pinSuccessorReceiptRehearsal(originalDb, deployment);
  const writer = await readSuccessorMigrationWriter(originalDb, deployment);
  const { rows: [sourceCluster] } = await sourceDb.pool.query<{ cluster_id: string }>(
    "SELECT system_identifier::text AS cluster_id FROM pg_catalog.pg_control_system()",
  );
  assert.notEqual(writer.clusterId, sourceCluster!.cluster_id);
  await assert.rejects(pinSourceMigrationRehearsal(sourceDb, deployment, writer.ledgerId, {
    ...writer, clusterId: sourceCluster!.cluster_id,
  }), /different primary PostgreSQL clusters/i);
  await pinSourceMigrationRehearsal(sourceDb, deployment, writer.ledgerId, writer);

  const source = new Ledger(sourceDb, deployment.sourceConfigId, canonical);
  const successor = receiverLedger(originalDb);
  await Promise.all([source.addAsset(SOL_ASSET, "SOL", 9), successor.addAsset(SOL_ASSET, "SOL", 9)]);
  await source.deposit({
    id: "fixture:writer-source", owner: command.policy, recipient: command.policy,
    mint: SOL_ASSET, amount: String(f.sourceInitial),
  }, "fixture:writer-source");
  // TEMPLATE copies the actual receiver schema, data and logical ledger identity.
  await originalDb.close();
  originalDb = undefined;
  await admin.query(`CREATE DATABASE ${cloneDatabase} TEMPLATE ${originalDatabase}`);
  const reopenOriginal = () => new Database(forDatabase(originalDatabase), receiverSchema, SUCCESSOR_FENCED_WRITER_VERSIONS);
  let original = originalDb = reopenOriginal();
  const clone = cloneDb = new Database(forDatabase(cloneDatabase), receiverSchema, SUCCESSOR_FENCED_WRITER_VERSIONS);
  const copiedWriter = await readSuccessorMigrationWriter(clone, deployment);
  assert.equal(copiedWriter.ledgerId, writer.ledgerId);
  assert.equal(copiedWriter.clusterId, writer.clusterId);
  assert.notEqual(copiedWriter.fingerprint, writer.fingerprint);
  assert.deepEqual(await readSuccessorMigrationWriter(original, deployment), writer);
  const databaseOid = async (db: Database) => (await db.pool.query<{ oid: string }>(
    "SELECT oid::text FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database()",
  )).rows[0]!.oid;
  assert.notEqual(await databaseOid(original), await databaseOid(clone));
  async function requireDurableWrites(db: Database, tables: string[]) {
    assert.equal((await db.pool.query<{ synchronous_commit: string }>("SHOW synchronous_commit"))
      .rows[0]!.synchronous_commit, "off");
    await db.pool.query(`
      CREATE FUNCTION require_durable_fixture_credit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('synchronous_commit') <> 'on' THEN
          RAISE EXCEPTION 'fixture expected synchronous WAL commit for this credit';
        END IF;
        RETURN NEW;
      END; $$;
    `);
    for (const table of tables) {
      await db.pool.query(`
        CREATE TRIGGER require_durable_fixture_credit BEFORE INSERT ON ${table}
        FOR EACH ROW EXECUTE FUNCTION require_durable_fixture_credit();
      `);
    }
  }
  await requireDurableWrites(sourceDb, [
    "source_migration_holds", "source_migration_submission_attempts", "source_migration_outcomes",
    "source_migration_successor_credit_permits",
  ]);

  async function settle(receipt: typeof f) {
    const { rpc, witness, command, target, transaction, signature } = receipt;
    const hold = await reserveSourceMigration(sourceDb, deployment, rpc, command, target, original);
    assert.equal(hold.receiptAddress, receipt.receipt);
    assert.equal(await recordSourceMigrationSubmission(sourceDb, deployment, rpc, command, target, transaction, original), signature);
    receipt.finalize();
    assert.ok(await settleSourceMigration(sourceDb, deployment, rpc, command, target, 0, signature, witness));
  }
  const credit = (db: Database, receipt = f) => creditReviewedSlhMigrationSuccessor(
    sourceDb, db, deployment, receipt.rpc, receipt.command, receipt.target, receipt.review, 0, receipt.witness,
  );
  const resume = (db: Database, receipt = f) => resumeReviewedSuccessorByReceipt(
    sourceDb, db, receipt.rpc, receipt.witness, receipt.receipt, { suite: 2, review: receipt.review },
  );
  const permits = async () => (await sourceDb.pool.query<{ receipt_address: string; permit_id: string }>(
    "SELECT receipt_address, permit_id FROM source_migration_successor_credit_permits ORDER BY receipt_address",
  )).rows;
  const credits = async (db: Database) => (await db.pool.query<{ receipt_address: string; source_writer_claim_id: string }>(
    "SELECT receipt_address, source_writer_claim_id FROM successor_receipt_credits ORDER BY receipt_address",
  )).rows;

  const ready = (db: Database) => checkSourceMigrationReceivingReadiness(sourceDb, db, deployment, command, target);
  const reserve = (db?: Database, rpc = f.rpc) => reserveSourceMigration(sourceDb, deployment, rpc, command, target, db);
  const stage = (db?: Database, rpc = f.rpc) =>
    recordSourceMigrationSubmission(sourceDb, deployment, rpc, command, target, f.transaction, db);
  const missingWriter = /Connect the reviewed receiving writer before starting or staging a source migration/i;
  const wrongWriter = /different receiving writer/i;
  const offlineWriter = /pool.*end|could not connect|receiving writer/i;
  const ineligibleAsset = /asset is not enabled|receiving (?:ledger|asset)|registered|decimals/i;
  const unavailable = reopenOriginal();
  await unavailable.close();

  async function sourceAdmissionState() {
    const { rows: [counts] } = await sourceDb.pool.query(`
      SELECT (SELECT count(*)::int FROM source_migration_holds) AS holds,
             (SELECT count(*)::int FROM source_migration_submission_attempts) AS attempts,
             (SELECT count(*)::int FROM source_migration_outcomes) AS outcomes
    `);
    return { balance: await source.balance(command.policy, SOL_ASSET), counts };
  }
  async function rejectUnchanged(run: () => Promise<unknown>, reason: RegExp, mayRead = false) {
    const before = await sourceAdmissionState();
    const reads = f.reads.length;
    await assert.rejects(run, reason);
    assert.deepEqual(await sourceAdmissionState(), before);
    if (mayRead) assert.ok(f.reads.length > reads);
    else assert.equal(f.reads.length, reads);
  }
  async function disconnectDuringObservation(run: (db: Database, rpc: typeof f.rpc) => Promise<unknown>) {
    const disconnecting = reopenOriginal();
    const atomic = disconnecting.atomic.bind(disconnecting);
    let disconnected = false;
    disconnecting.atomic = async (work) => {
      if (disconnected) throw new Error("fixture could not connect to the receiving writer after observation");
      return atomic(work);
    };
    const rpc = {
      ...f.rpc,
      async getMultipleAccountsInfoAndContext(...args: Parameters<typeof f.rpc.getMultipleAccountsInfoAndContext>) {
        const observed = await f.rpc.getMultipleAccountsInfoAndContext(...args);
        disconnected = true;
        return observed;
      },
    };
    try {
      await rejectUnchanged(() => run(disconnecting, rpc), /could not connect/i, true);
    } finally {
      await disconnecting.close();
    }
  }

  const initial = await sourceAdmissionState();
  assert.deepEqual(await ready(original), writer);
  assert.deepEqual(await sourceAdmissionState(), initial);
  assert.deepEqual(f.reads, []);
  await rejectUnchanged(() => reserve(), missingWriter);
  for (const [db, reason] of [[clone, wrongWriter], [unavailable, offlineWriter]] as const) {
    await rejectUnchanged(() => ready(db), reason);
    await rejectUnchanged(() => reserve(db), reason);
  }
  await original.pool.query("DELETE FROM assets WHERE mint=$1", [SOL_ASSET]);
  await rejectUnchanged(() => ready(original), ineligibleAsset);
  await rejectUnchanged(() => reserve(original), ineligibleAsset);
  await receiverLedger(original).addAsset(SOL_ASSET, "SOL", 9);
  await original.pool.query("UPDATE assets SET decimals=8 WHERE mint=$1", [SOL_ASSET]);
  await rejectUnchanged(() => ready(original), ineligibleAsset);
  await original.pool.query("UPDATE assets SET decimals=9 WHERE mint=$1", [SOL_ASSET]);

  const nearMaximum = "18446744073709551600";
  await original.atomic(async (tx) => {
    await tx.query("UPDATE assets SET backing=$2 WHERE mint=$1", [SOL_ASSET, nearMaximum]);
    await tx.query("INSERT INTO balances(mint,owner,available,reserved) VALUES($1,$2,10,$3)",
      [SOL_ASSET, target.policy, (BigInt(nearMaximum) - 10n).toString()]);
  });
  try {
    await rejectUnchanged(() => ready(original), /receiving asset|capacity|backing|range/i);
    await rejectUnchanged(() => reserve(original), /receiving asset|capacity|backing|range/i);
  } finally {
    await original.atomic(async (tx) => {
      await tx.query("DELETE FROM balances WHERE mint=$1 AND owner=$2", [SOL_ASSET, target.policy]);
      await tx.query("UPDATE assets SET backing=0 WHERE mint=$1", [SOL_ASSET]);
    });
  }
  await disconnectDuringObservation((db, rpc) => reserve(db, rpc));
  const reserved = await reserve(original);
  assert.equal(reserved.receiptAddress, f.receipt);
  const held = await sourceAdmissionState();
  assert.deepEqual(held, {
    balance: { privateAtoms: String(f.sourceInitial - f.amount), reservedAtoms: String(f.amount) },
    counts: { holds: 1, attempts: 0, outcomes: 0 },
  });

  await rejectUnchanged(() => stage(), missingWriter);
  await rejectUnchanged(() => stage(clone), wrongWriter);
  await rejectUnchanged(() => stage(unavailable), offlineWriter);
  await original.pool.query("DELETE FROM assets WHERE mint=$1", [SOL_ASSET]);
  await rejectUnchanged(() => stage(original), ineligibleAsset);
  await receiverLedger(original).addAsset(SOL_ASSET, "SOL", 9);
  await disconnectDuringObservation((db, rpc) => stage(db, rpc));
  assert.equal(await stage(original), f.signature);
  assert.equal(await stage(original), f.signature);
  assert.deepEqual((await sourceDb.pool.query("SELECT signature FROM source_migration_submission_attempts")).rows,
    [{ signature: f.signature }]);
  await original.close();
  const readsAfterStage = f.reads.length;
  assert.deepEqual(await reserve(), reserved);
  assert.equal(f.reads.length, readsAfterStage);
  await rejectUnchanged(() => stage(original), offlineWriter);

  f.finalize();
  const resolved = await resumeSourceMigration(sourceDb, f.rpc, f.receipt, 0, f.witness);
  assert.ok(resolved?.state === "debited");
  assert.equal(resolved.hold.receiptAddress, f.receipt);
  assert.deepEqual(await source.balance(command.policy, SOL_ASSET), {
    privateAtoms: String(f.sourceInitial - f.amount), reservedAtoms: "0",
  });
  original = originalDb = reopenOriginal();
  await original.pool.query("DELETE FROM assets WHERE mint=$1", [SOL_ASSET]);
  await rejectUnchanged(() => credit(original), ineligibleAsset, true);
  assert.deepEqual(await permits(), []);
  await receiverLedger(original).addAsset(SOL_ASSET, "SOL", 9);
  await Promise.all([original, clone].map((db) => receiverLedger(db).deposit({
    id: "fixture:writer-successor", owner: target.policy, recipient: target.policy,
    mint: SOL_ASSET, amount: String(f.successorInitial),
  }, "fixture:writer-successor")));
  await requireDurableWrites(original, ["journal"]);

  const restrictedRole = `qubit_credit_reader_${suffix}`;
  await original.pool.query(`CREATE ROLE ${restrictedRole} NOLOGIN`);
  const restricted = reopenOriginal();
  const unrestrictedAtomic = restricted.atomic.bind(restricted);
  restricted.atomic = (work) => unrestrictedAtomic(async (tx) => {
    await tx.query(`SET LOCAL ROLE ${restrictedRole}`);
    return work(tx);
  });
  try {
    await original.pool.query(`
      GRANT USAGE ON SCHEMA ${receiverSchema} TO ${restrictedRole};
      GRANT SELECT ON ALL TABLES IN SCHEMA ${receiverSchema} TO ${restrictedRole};
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${receiverSchema} TO ${restrictedRole};
      GRANT UPDATE (singleton) ON deployment_state, successor_rehearsal_binding TO ${restrictedRole};
      GRANT UPDATE ON assets TO ${restrictedRole};
      GRANT INSERT, UPDATE ON balances, operations TO ${restrictedRole};
      GRANT INSERT ON journal, successor_receipt_credits TO ${restrictedRole};
      GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO ${restrictedRole};
      REVOKE INSERT ON successor_receipt_credits FROM ${restrictedRole};
    `);
    assert.deepEqual(await readSuccessorMigrationWriter(restricted, deployment), writer);
    await rejectUnchanged(() => credit(restricted), /receiving writer lacks required credit permissions/i, true);
    assert.deepEqual(await permits(), []);
    assert.deepEqual(await credits(original), []);
    await original.pool.query(`GRANT INSERT ON successor_receipt_credits TO ${restrictedRole}`);
    await original.pool.query(`REVOKE SELECT ON journal FROM ${restrictedRole}`);
    await rejectUnchanged(() => credit(restricted), /receiving writer lacks required credit permissions/i, true);
    assert.deepEqual(await permits(), []);
    await original.pool.query(`GRANT SELECT (event_id,operation_id,event_type,entries) ON journal TO ${restrictedRole}`);
    assert.deepEqual(await ready(restricted), writer);
  } finally {
    try {
      await restricted.close();
    } finally {
      await original.pool.query(`DROP OWNED BY ${restrictedRole}`);
      await original.pool.query(`DROP ROLE ${restrictedRole}`);
    }
  }

  const readsAfterSettlement = f.reads.length;
  await assert.rejects(credit(clone), /different receiving writer/i);
  await assert.rejects(resume(clone), /different receiving writer/i);
  const oldSource = new Database(DATABASE, sourceSchema, SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS);
  const oldReceiver = new Database(forDatabase(originalDatabase), receiverSchema, SUCCESSOR_PINNED_LEDGER_VERSIONS);
  try {
    await assert.rejects(creditReviewedSlhMigrationSuccessor(
      oldSource, oldReceiver, deployment, f.rpc, command, target, f.review, 0, f.witness,
    ), /source migration rehearsal schema versions do not match/i);
    await assert.rejects(readSuccessorMigrationLedgerId(oldReceiver, deployment),
      /successor rehearsal schema versions do not match/i);
    await assert.rejects(readSuccessorMigrationWriter(oldReceiver, deployment), /version 20/i);
  } finally {
    await Promise.all([oldSource.close(), oldReceiver.close()]);
  }
  assert.equal(f.reads.length, readsAfterSettlement);
  assert.deepEqual(await permits(), []);
  assert.deepEqual(await credits(clone), []);

  const atomic = original.atomic.bind(original);
  let confirmedWithoutResponse: unknown;
  original.atomic = async (work) => {
    const result = await atomic(work);
    if (result && typeof result === "object" && "receiptAddress" in result && result.receiptAddress === f.receipt) {
      confirmedWithoutResponse = result;
      throw new Error("fixture lost the acknowledged receiver credit");
    }
    return result;
  };
  try {
    await assert.rejects(credit(original), /fixture lost the acknowledged receiver credit/i);
  } finally {
    original.atomic = atomic;
  }
  assert.ok(confirmedWithoutResponse);
  await original.close();
  original = originalDb = reopenOriginal();
  const readsAfterCredit = f.reads.length;
  const credited = await credit(original);
  assert.ok(credited);
  assert.deepEqual(credited, confirmedWithoutResponse);
  const originalPermit = (await permits())[0]!;
  assert.equal(originalPermit.receipt_address, f.receipt);
  assert.deepEqual(await credits(original), [{ receipt_address: f.receipt, source_writer_claim_id: originalPermit.permit_id }]);
  assert.deepEqual(await resume(original), { state: "credited", credit: credited });
  assert.equal(f.reads.length, readsAfterCredit);
  assert.deepEqual(await permits(), [originalPermit]);
  assert.deepEqual(await receiverLedger(original).balance(target.policy, SOL_ASSET), {
    privateAtoms: String(f.successorInitial + f.amount), reservedAtoms: "0",
  });

  let arrived = 0;
  let releaseEvidence!: () => void;
  const evidenceBarrier = new Promise<void>((resolve) => { releaseEvidence = resolve; });
  const racing = successorWriterFixture(1, async () => {
    if (++arrived === 4) releaseEvidence();
    await evidenceBarrier;
  });
  await settle(racing);
  const contenders = await Promise.allSettled([credit(original, racing), resume(original, racing)]);
  assert.equal(arrived, 4);
  assert.ok(contenders.some(({ status }) => status === "fulfilled"));
  const racedCredit = await credit(original, racing);
  assert.ok(racedCredit);
  const readCount = racing.reads.length;
  assert.deepEqual(await resume(original, racing), { state: "credited", credit: racedCredit });
  assert.equal(racing.reads.length, readCount);
  for (const [index, outcome] of contenders.entries()) {
    if (outcome.status === "rejected") {
      assert.match(String(outcome.reason), /credit authorization.*unresolved/i);
    } else {
      assert.deepEqual(outcome.value, index === 0 ? racedCredit : { state: "credited", credit: racedCredit });
    }
  }
  const racePermit = (await permits()).find(({ receipt_address }) => receipt_address === racing.receipt);
  assert.ok(racePermit);

  const interrupted = successorWriterFixture(2);
  await settle(interrupted);
  await original.pool.query(`
    CREATE FUNCTION fail_writer_credit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture interrupted writer credit'; END; $$;
    CREATE TRIGGER fail_writer_credit BEFORE INSERT ON journal
    FOR EACH ROW EXECUTE FUNCTION fail_writer_credit();
  `);
  try {
    await assert.rejects(credit(original, interrupted), /fixture interrupted writer credit/i);
  } finally {
    await original.pool.query("DROP TRIGGER fail_writer_credit ON journal");
  }
  const committedPermits = await permits();
  assert.equal(committedPermits.length, 3);
  assert.ok(committedPermits.some(({ receipt_address }) => receipt_address === interrupted.receipt));
  const readsAfterInterruption = interrupted.reads.length;
  await assert.rejects(credit(original, interrupted), /credit authorization.*unresolved/i);
  await assert.rejects(resume(original, interrupted), /credit authorization.*unresolved/i);
  await assert.rejects(credit(clone, interrupted), /different receiving writer/i);
  assert.equal(interrupted.reads.length, readsAfterInterruption);
  assert.deepEqual(await permits(), committedPermits);
  assert.deepEqual(new Map((await credits(original)).map(({ receipt_address, source_writer_claim_id }) =>
    [receipt_address, source_writer_claim_id])), new Map([
    [f.receipt, originalPermit.permit_id], [racing.receipt, racePermit.permit_id],
  ]));
  assert.deepEqual(await credits(clone), []);
  const migrationOperations = async (db: Database) => (await db.pool.query<{ id: string }>(
    "SELECT id FROM operations WHERE id LIKE 'migration:%' ORDER BY id",
  )).rows;
  assert.deepEqual((await migrationOperations(original)).map(({ id }) => id),
    [credited.operationId, racedCredit.operationId].sort());
  assert.deepEqual(await migrationOperations(clone), []);
  assert.deepEqual(await receiverLedger(clone).balance(target.policy, SOL_ASSET), {
    privateAtoms: String(f.successorInitial), reservedAtoms: "0",
  });
  assert.deepEqual(await receiverLedger(original).balance(target.policy, SOL_ASSET), {
    privateAtoms: String(f.successorInitial + f.amount * 2), reservedAtoms: "0",
  });
});

test("only an acknowledged pre-commit rollback allows another attempt under the same receipt permit", {
  skip: SUCCESSOR_DATABASE === undefined ? "requires the second disposable PostgreSQL cluster" : false,
  timeout: 30_000,
}, async (t) => {
  const peer = new URL(SUCCESSOR_DATABASE!);
  assert.ok(["postgres:", "postgresql:"].includes(peer.protocol));
  assert.ok(["127.0.0.1", "localhost"].includes(peer.hostname));
  assert.equal(peer.port, "55440");
  assert.equal(peer.pathname + peer.search + peer.hash, "/zer0_candidate");
  const suffix = randomBytes(6).toString("hex");
  const sourceSchema = `qubit_source_rehearsal_${suffix}`;
  const successorSchema = `qubit_successor_rehearsal_${suffix}`;
  const originalName = `qubit_rollback_${suffix}`;
  const copyName = `qubit_rollback_copy_${suffix}`;
  const admin = new Pool({ connectionString: peer.toString(), statement_timeout: 10_000 });
  const sourceUrl = new URL(DATABASE);
  sourceUrl.searchParams.set("options", `-c search_path=${sourceSchema} -c synchronous_commit=off`);
  let sourceDb = new Database(sourceUrl.toString(), sourceSchema, SOURCE_MIGRATION_FENCED_WRITER_VERSIONS);
  const receiverFor = (name: string) => {
    const url = new URL(peer);
    url.pathname = `/${name}`;
    return new Database(url.toString(), successorSchema, SUCCESSOR_FENCED_WRITER_VERSIONS);
  };
  let original = receiverFor(originalName);
  const copy = receiverFor(copyName);
  t.after(async () => {
    try {
      await Promise.all([original.close(), copy.close()]);
      await admin.query(`DROP DATABASE IF EXISTS ${copyName}`);
      await admin.query(`DROP DATABASE IF EXISTS ${originalName}`);
      await sourceDb.pool.query(`DROP SCHEMA IF EXISTS ${sourceSchema} CASCADE`);
    } finally {
      await Promise.all([sourceDb.close(), admin.end()]);
    }
  });
  const openingFunds = 600;
  const sample = (prior = 0) => successorWriterFixture(prior, undefined, openingFunds);
  const historical = sample();
  let racing = false;
  let arrivals = 0;
  let releaseRace!: () => void;
  const raceBarrier = new Promise<void>((resolve) => { releaseRace = resolve; });
  const first = successorWriterFixture(1, async () => {
    if (!racing) return;
    if (++arrivals === 4) releaseRace();
    await raceBarrier;
  }, openingFunds);
  const { deployment, command, target } = first;
  await admin.query(`CREATE DATABASE ${originalName}`);
  await Promise.all([sourceDb.migrate(), original.migrate()]);
  await pinSuccessorReceiptRehearsal(original, deployment);
  const writer = await readSuccessorMigrationWriter(original, deployment);
  await pinSourceMigrationRehearsal(sourceDb, deployment, writer.ledgerId, writer);
  const canonical = (address: unknown) => new PublicKey(address as string).toBase58();
  const source = new Ledger(sourceDb, deployment.sourceConfigId, canonical);
  const receiverLedger = (db: Database) => new Ledger(db, deployment.successorConfigId, canonical);
  await Promise.all([source.addAsset(SOL_ASSET, "SOL", 9), receiverLedger(original).addAsset(SOL_ASSET, "SOL", 9)]);
  await source.deposit({
    id: "fixture:rollback-source", owner: command.policy, recipient: command.policy,
    mint: SOL_ASSET, amount: String(openingFunds),
  }, "fixture:rollback-source");
  await receiverLedger(original).deposit({
    id: "fixture:rollback-successor", owner: target.policy, recipient: target.policy,
    mint: SOL_ASSET, amount: String(historical.successorInitial),
  }, "fixture:rollback-successor");
  await original.close();
  await admin.query(`CREATE DATABASE ${copyName} TEMPLATE ${originalName}`);
  original = receiverFor(originalName);
  async function settle(receipt: typeof first) {
    const { rpc, witness, command, target, transaction, signature } = receipt;
    const hold = await reserveSourceMigration(sourceDb, deployment, rpc, command, target, original);
    assert.equal(hold.receiptAddress, receipt.receipt);
    await recordSourceMigrationSubmission(sourceDb, deployment, rpc, command, target, transaction, original);
    receipt.finalize();
    assert.ok(await settleSourceMigration(sourceDb, deployment, rpc, command, target, 0, signature, witness));
  }
  const credit = (receipt: typeof first, db = original) => creditReviewedSlhMigrationSuccessor(
    sourceDb, db, deployment, receipt.rpc, receipt.command, receipt.target, receipt.review, 0, receipt.witness,
  );
  const resume = (receipt: typeof first) => resumeReviewedSuccessorByReceipt(
    sourceDb, original, receipt.rpc, receipt.witness, receipt.receipt, { suite: 2, review: receipt.review },
  );
  const attempts = async (receipt: typeof first) => (await sourceDb.pool.query<{
    permit_id: string; evidence_hash: string; attempt_id: string; attempt_number: string; rolled_back: boolean;
  }>(
    `SELECT p.permit_id,p.evidence_hash,a.attempt_id,a.attempt_number,(r.attempt_id IS NOT NULL) AS rolled_back
       FROM source_migration_successor_credit_permits p JOIN source_migration_successor_credit_attempts a USING (permit_id)
       LEFT JOIN source_migration_successor_credit_rollbacks r USING (attempt_id)
      WHERE p.receipt_address=$1 ORDER BY a.attempt_number`, [receipt.receipt],
  )).rows;
  const unresolved = /credit authorization.*unresolved/i;
  await original.pool.query(`
    CREATE FUNCTION fail_rollback_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture rejects receiver journal before commit'; END; $$;
  `);
  const rejectReceiverJournal = () => original.pool.query(
    "CREATE TRIGGER fail_rollback_fixture BEFORE INSERT ON journal FOR EACH ROW EXECUTE FUNCTION fail_rollback_fixture()",
  );
  const allowReceiverJournal = () => original.pool.query("DROP TRIGGER fail_rollback_fixture ON journal");
  await settle(historical);
  await rejectReceiverJournal();
  await assert.rejects(credit(historical), /rejects receiver journal before commit/);
  await allowReceiverJournal();
  const readPermit = async (receipt: typeof first) => (await sourceDb.pool.query<{ permit_id: string }>(
    "SELECT permit_id FROM source_migration_successor_credit_permits WHERE receipt_address=$1", [receipt.receipt],
  )).rows[0]?.permit_id;
  const legacyPermit = await readPermit(historical);
  assert.ok(legacyPermit);

  const extraSchemaUrl = new URL(sourceUrl);
  extraSchemaUrl.searchParams.set("options", `-c search_path=${sourceSchema},public`);
  const invalidUpgrade = new Database(extraSchemaUrl.toString(), sourceSchema, SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS);
  try {
    await assert.rejects(invalidUpgrade.migrate(), /exact fenced source rehearsal schema/i);
  } finally {
    await invalidUpgrade.close();
  }
  const upgraded = new Database(sourceUrl.toString(), sourceSchema, SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS);
  try {
    await upgraded.migrate();
  } catch (error) {
    await upgraded.close();
    throw error;
  }
  await sourceDb.close();
  sourceDb = upgraded;
  await assert.rejects(resume(historical), unresolved);
  assert.equal(await readPermit(historical), legacyPermit);
  assert.deepEqual(await attempts(historical), []);
  await sourceDb.pool.query(`
    CREATE FUNCTION confirm_synchronous_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF current_setting('synchronous_commit') <> 'on' THEN
        RAISE EXCEPTION 'fixture expected durable attempt journal';
      END IF;
      RETURN NEW;
    END; $$;
    CREATE TRIGGER confirm_synchronous_fixture BEFORE INSERT ON source_migration_successor_credit_attempts
    FOR EACH ROW EXECUTE FUNCTION confirm_synchronous_fixture();
    CREATE TRIGGER confirm_synchronous_fixture BEFORE INSERT ON source_migration_successor_credit_rollbacks
    FOR EACH ROW EXECUTE FUNCTION confirm_synchronous_fixture();
  `);
  assert.equal((await sourceDb.pool.query("SHOW synchronous_commit")).rows[0].synchronous_commit, "off");

  await settle(first);
  await rejectReceiverJournal();
  await assert.rejects(credit(first), /rejects receiver journal before commit/);
  const oldAttempt = (await attempts(first))[0]!;
  assert.ok(oldAttempt.rolled_back);
  assert.equal(oldAttempt.attempt_number, "1");
  await allowReceiverJournal();
  assert.deepEqual(await receiverLedger(original).balance(target.policy, SOL_ASSET), {
    privateAtoms: String(historical.successorInitial), reservedAtoms: "0",
  });
  await assert.rejects(credit(first, copy), /different receiving writer/i);
  assert.deepEqual(await attempts(first), [oldAttempt]);

  const expectedOperationId = `migration:${digest([deployment.genesisHash, deployment.sourceProgramId, first.receipt])}`;
  await original.pool.query(
    `INSERT INTO operations(id,fingerprint,kind,mint,owner,recipient,amount,state,source_receipt)
     VALUES($1,'incomplete-restore','deposit',$2,$3,$3,$4,'credited',$1)`,
    [expectedOperationId, SOL_ASSET, target.policy, String(first.amount)],
  );
  await assert.rejects(credit(first), /existing operation has no matching receipt claim/i);
  await assert.rejects(resume(first), /existing operation has no matching receipt claim/i);
  assert.deepEqual(await attempts(first), [oldAttempt]);
  await original.pool.query("DELETE FROM operations WHERE id=$1", [expectedOperationId]);

  await original.close();
  original = receiverFor(originalName);
  racing = true;
  const contenders = await Promise.allSettled([credit(first), resume(first)]);
  racing = false;
  assert.equal(arrivals, 4);
  assert.ok(contenders.some(({ status }) => status === "fulfilled"));
  for (const result of contenders)
    if (result.status === "rejected") assert.match(String(result.reason), unresolved);
  const recorded = await credit(first);
  assert.ok(recorded);
  assert.equal(recorded.operationId, expectedOperationId);
  assert.deepEqual(await resume(first), { state: "credited", credit: recorded });
  const [retired, active] = await attempts(first);
  assert.deepEqual(retired, oldAttempt);
  assert.equal(active?.permit_id, oldAttempt.permit_id);
  assert.equal(active?.attempt_number, "2");
  assert.equal(active?.rolled_back, false);
  await assert.rejects(sourceDb.atomic((tx) =>
    recordSuccessorCreditRollback(tx, oldAttempt.permit_id, oldAttempt.attempt_id)), /superseded/i);
  await assert.rejects(credit(first, copy), /different receiving writer/i);
  assert.equal((await attempts(first)).length, 2);

  const legitimateAttempts = await attempts(first);
  const alternateMint = key(120).toBase58();
  await receiverLedger(original).addAsset(alternateMint, "ALT", 6);
  const { rows: [posted] } = await original.pool.query(
    "SELECT * FROM operations WHERE id=$1", [recorded.operationId],
  );
  const readCount = first.reads.length;
  for (const [field, wrong] of [
    ["owner", command.policy], ["recipient", command.policy], ["mint", alternateMint],
    ["amount", String(first.amount + 1)], ["state", "pending"], ["kind", "send"],
    ["fee", "1"], ["source_receipt", "fixture:wrong-source-receipt"], ["fingerprint", "fixture:wrong-fingerprint"],
  ] as const) {
    try {
      await original.pool.query(`UPDATE operations SET ${field}=$2 WHERE id=$1`, [recorded.operationId, wrong]);
      await assert.rejects(credit(first), /recorded successor operation does not match/i);
      await assert.rejects(resume(first), /recorded successor operation does not match/i);
      assert.deepEqual(await attempts(first), legitimateAttempts);
    } finally {
      await original.pool.query(`UPDATE operations SET ${field}=$2 WHERE id=$1`, [recorded.operationId, posted[field]]);
    }
  }

  // Emulate damaged restored rows without changing the amount in either ledger.
  const eventId = `${recorded.operationId}:credit`;
  const { rows: [event] } = await original.pool.query("SELECT entries FROM journal WHERE event_id=$1", [eventId]);
  await original.pool.query("ALTER TABLE journal DISABLE TRIGGER immutable_journal");
  try {
    const wrongEntries = [
      { owner: target.policy, bucket: "available", delta: "1" },
      { owner: "@vault", bucket: "custody", delta: "-1" },
    ];
    await original.pool.query("UPDATE journal SET entries=$2 WHERE event_id=$1", [eventId, JSON.stringify(wrongEntries)]);
    await assert.rejects(credit(first), /recorded successor journal does not match/i);
    await original.pool.query("UPDATE journal SET event_id=$2 WHERE event_id=$1", [eventId, `${eventId}:missing`]);
    await assert.rejects(resume(first), /recorded successor journal does not match/i);
  } finally {
    await original.pool.query(
      "UPDATE journal SET event_id=$1,entries=$2 WHERE event_id IN ($1,$3)",
      [eventId, JSON.stringify(event.entries), `${eventId}:missing`],
    );
    await original.pool.query("ALTER TABLE journal ENABLE TRIGGER immutable_journal");
  }
  assert.equal(first.reads.length, readCount);
  assert.deepEqual(await attempts(first), legitimateAttempts);
  assert.deepEqual(await credit(first), recorded);

  const commitFailure = sample(2);
  await settle(commitFailure);
  await original.pool.query(`
    CREATE FUNCTION fail_commit_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture rejects after COMMIT was requested' USING ERRCODE='40001'; END; $$;
    CREATE CONSTRAINT TRIGGER fail_commit_fixture AFTER INSERT ON journal
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_commit_fixture();
  `);
  const atomic = original.atomic.bind(original);
  let invoked = 0;
  original.atomic = (work, options) => atomic((tx) => {
    if (options) invoked++;
    return work(tx);
  }, options);
  try {
    await assert.rejects(credit(commitFailure), { code: "40001" });
    assert.equal(invoked, 1);
  } finally {
    original.atomic = atomic;
    await original.pool.query("DROP TRIGGER fail_commit_fixture ON journal");
  }
  assert.equal((await attempts(commitFailure))[0]?.rolled_back, false);
  await assert.rejects(resume(commitFailure), unresolved);

  for (const [phase, receipt] of [
    ["rollback", sample(3)], ["disconnect", sample(4)], ["commit", sample(5)], ["aborted", sample(6)],
  ] as const) {
    await settle(receipt);
    const injected = new Error(`fixture interrupted ${phase} reply`);
    let commitCommand: string | undefined;
    original.atomic = (work, options) => {
      if (!options) return atomic(work, options);
      let restore: (() => void) | undefined;
      return atomic(async (tx) => {
        if (phase === "disconnect") {
          const result = await work(tx);
          const { rows: [connection] } = await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
          const killed = await original.pool.query("SELECT pg_terminate_backend($1) AS ok", [connection!.pid]);
          assert.equal(killed.rows[0].ok, true);
          throw injected;
        }
        const query = tx.query;
        restore = () => { tx.query = query; };
        tx.query = function (this: Tx, ...args: unknown[]) {
          if (phase === "rollback" && args[0] === "ROLLBACK") return Promise.reject(injected);
          const result = Reflect.apply(query, this, args);
          if (phase === "commit" && args[0] === "COMMIT")
            return Promise.resolve(result).then(() => { throw injected; });
          if (phase === "aborted" && args[0] === "COMMIT")
            return Promise.resolve(result).then((reply: { command: string }) => {
              commitCommand = reply.command;
              return reply;
            });
          return result;
        } as typeof tx.query;
        const result = await work(tx);
        if (phase === "rollback") throw injected;
        if (phase === "aborted") await assert.rejects(tx.query("SELECT 1 / 0"), { code: "22012" });
        return result;
      }, options).finally(() => restore?.());
    };
    try {
      await assert.rejects(credit(receipt), phase === "aborted"
        ? /did not acknowledge the transaction commit/i : /fixture interrupted|transaction connection was lost/i);
    } finally {
      original.atomic = atomic;
    }
    const [attempt] = await attempts(receipt);
    assert.equal(attempt?.rolled_back, false);
    if (phase === "aborted") assert.equal(commitCommand, "ROLLBACK");
    if (phase === "commit") assert.equal((await resume(receipt)).state, "credited");
    else await assert.rejects(resume(receipt), unresolved);
    await assert.rejects(credit(receipt, copy), /different receiving writer/i);
    assert.deepEqual(await attempts(receipt), [attempt]);
  }

  const sourceProofFailure = sample(7);
  await settle(sourceProofFailure);
  await rejectReceiverJournal();
  await sourceDb.pool.query(`
    CREATE FUNCTION fail_rollback_marker_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture refused source rollback marker'; END; $$;
    CREATE TRIGGER fail_rollback_marker_fixture BEFORE INSERT ON source_migration_successor_credit_rollbacks
    FOR EACH ROW EXECUTE FUNCTION fail_rollback_marker_fixture();
  `);
  await assert.rejects(credit(sourceProofFailure), /refused source rollback marker/);
  await sourceDb.pool.query("DROP TRIGGER fail_rollback_marker_fixture ON source_migration_successor_credit_rollbacks");
  await allowReceiverJournal();
  const failedMarkerAttempts = await attempts(sourceProofFailure);
  assert.equal(failedMarkerAttempts.length, 1);
  assert.equal(failedMarkerAttempts[0]?.rolled_back, false);
  await assert.rejects(resume(sourceProofFailure), unresolved);
  assert.deepEqual(await attempts(sourceProofFailure), failedMarkerAttempts);

  async function expectSourceCommitFault(
    writes: "attempts" | "rollbacks",
    fault: "aborted" | "lost",
    operation: () => Promise<unknown>,
  ) {
    const atomic = sourceDb.atomic.bind(sourceDb);
    const lost = new Error("fixture lost the acknowledged source commit");
    let observedCommand: string | undefined;
    sourceDb.atomic = (work, options) => {
      let restore: (() => void) | undefined;
      let recording = false;
      return atomic(async (tx) => {
        const query = tx.query;
        restore = () => { tx.query = query; };
        tx.query = function (this: Tx, ...args: unknown[]) {
          if (typeof args[0] === "string" && args[0].includes(`INSERT INTO source_migration_successor_credit_${writes}`))
            recording = true;
          const result = Reflect.apply(query, this, args);
          if (recording && args[0] === "COMMIT")
            return Promise.resolve(result).then((reply: { command: string }) => {
              observedCommand = reply.command;
              if (fault === "lost") throw lost;
              return reply;
            });
          return result;
        } as typeof tx.query;
        const result = await work(tx);
        if (recording && fault === "aborted")
          await assert.rejects(tx.query("SELECT 1 / 0"), { code: "22012" });
        return result;
      }, options).finally(() => restore?.());
    };
    try {
      await assert.rejects(operation, fault === "aborted"
        ? /database did not acknowledge the transaction commit/i : lost);
      assert.equal(observedCommand, fault === "aborted" ? "ROLLBACK" : "COMMIT");
    } finally {
      sourceDb.atomic = atomic;
    }
  }

  const sourceProofAckLost = sample(8);
  const sourceProofAborted = sample(9);
  for (const [receipt, fault] of [[sourceProofAckLost, "lost"], [sourceProofAborted, "aborted"]] as const) {
    await settle(receipt);
    await rejectReceiverJournal();
    try {
      await expectSourceCommitFault("rollbacks", fault, () => credit(receipt));
    } finally {
      await allowReceiverJournal();
    }
  }
  const [unrecordedRollback] = await attempts(sourceProofAborted);
  assert.equal(unrecordedRollback?.rolled_back, false);
  await assert.rejects(resume(sourceProofAborted), unresolved);
  assert.deepEqual(await attempts(sourceProofAborted), [unrecordedRollback]);

  const storedSourceProof = (await attempts(sourceProofAckLost))[0]!;
  assert.ok(storedSourceProof.rolled_back);
  const creditedFromSourceProof = await resume(sourceProofAckLost);
  assert.equal(creditedFromSourceProof.state, "credited");
  assert.deepEqual(await resume(sourceProofAckLost), creditedFromSourceProof);
  const retryAttempts = await attempts(sourceProofAckLost);
  assert.equal(retryAttempts.length, 2);
  assert.deepEqual(retryAttempts[0], storedSourceProof);
  assert.equal(retryAttempts[1]?.permit_id, storedSourceProof.permit_id);
  assert.equal(retryAttempts[1]?.rolled_back, false);

  const sourceGrantAborted = sample(10);
  const sourceGrantAckLost = sample(11);
  const balanceBeforeSourceFaults = await receiverLedger(original).balance(target.policy, SOL_ASSET);
  const receiverAtomic = original.atomic.bind(original);
  let receiverWriteAttempts = 0;
  original.atomic = (work, options) => {
    if (options?.onConfirmedPreCommitRollback) receiverWriteAttempts++;
    return receiverAtomic(work, options);
  };
  try {
    for (const [receipt, fault] of [[sourceGrantAborted, "aborted"], [sourceGrantAckLost, "lost"]] as const) {
      await settle(receipt);
      await expectSourceCommitFault("attempts", fault, () => credit(receipt));
    }
    assert.equal(await readPermit(sourceGrantAborted), undefined);
    assert.deepEqual(await attempts(sourceGrantAborted), []);
    const [persistedGrant] = await attempts(sourceGrantAckLost);
    assert.equal(persistedGrant?.permit_id, await readPermit(sourceGrantAckLost));
    assert.equal(persistedGrant?.attempt_number, "1");
    assert.equal(persistedGrant?.rolled_back, false);
    await assert.rejects(resume(sourceGrantAckLost), unresolved);
    assert.deepEqual(await attempts(sourceGrantAckLost), [persistedGrant]);
    assert.equal(receiverWriteAttempts, 0);
    assert.deepEqual(await receiverLedger(original).balance(target.policy, SOL_ASSET), balanceBeforeSourceFaults);
  } finally {
    original.atomic = receiverAtomic;
  }
  const creditedAfterAbortedGrant = await resume(sourceGrantAborted);
  assert.equal(creditedAfterAbortedGrant.state, "credited");
  assert.deepEqual(await resume(sourceGrantAborted), creditedAfterAbortedGrant);
  assert.equal((await attempts(sourceGrantAborted)).length, 1);

  assert.deepEqual(await receiverLedger(original).balance(target.policy, SOL_ASSET), {
    privateAtoms: String(historical.successorInitial + first.amount * 4), reservedAtoms: "0",
  });
  assert.deepEqual(await receiverLedger(copy).balance(target.policy, SOL_ASSET), {
    privateAtoms: String(historical.successorInitial), reservedAtoms: "0",
  });
  assert.deepEqual(await new Ledger(sourceDb, deployment.sourceConfigId, canonical).balance(command.policy, SOL_ASSET), {
    privateAtoms: String(openingFunds - first.amount * 12), reservedAtoms: "0",
  });
});
