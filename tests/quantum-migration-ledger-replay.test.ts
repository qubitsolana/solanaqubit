import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection, type GetAccountInfoConfig, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { Ledger } from "../src/ledger.js";
import { encodeCommand, MIGRATE, type QuantumCommand } from "../src/quantum/messages.js";
import { encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { captureMigrationCustodyBefore, verifyMigrationCustodyTransfer } from "../src/quantum/migration-custody.js";
import { creditReviewedSlhMigrationSuccessor } from "../src/quantum/migration-successor-binding.js";
import {
  pinSourceMigrationRehearsal,
  readSettledSourceMigration,
  readSourceMigrationHandoff,
  releaseExpiredSourceMigration,
  reserveSourceMigration,
  resumeSourceMigration,
  SOURCE_MIGRATION_CORROBORATION_VERSIONS,
  settleSourceMigration,
} from "../src/quantum/source-migration-rehearsal.js";
import { creditSuccessorReceipt, pinSuccessorReceiptRehearsal, type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { outboundReceiptAddress } from "../src/quantum/vault.js";
import { discriminator, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const custodyVersions = [1, 2, 6, 7, 8];
const resumableVersions = [...custodyVersions, 9, 10, 11];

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
