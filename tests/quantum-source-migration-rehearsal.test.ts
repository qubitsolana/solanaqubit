import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, type AccountInfo, type GetAccountInfoConfig } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { Fault } from "../src/domain.js";
import { Ledger } from "../src/ledger.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { MIGRATE, SOL_ASSET, type QuantumCommand } from "../src/quantum/messages.js";
import { encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import {
  pinSourceMigrationRehearsal,
  readSettledSourceMigration,
  releaseExpiredSourceMigration,
  reserveSourceMigration,
  settleSourceMigration,
} from "../src/quantum/source-migration-rehearsal.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { outboundReceiptAddress } from "../src/quantum/vault.js";
import { discriminator } from "../src/vault.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const amount = "9007199254740993";
const original = "9007199254740999";
const expiryVersions = [1, 2, 6, 7];
const SYSVAR_OWNER = new PublicKey("Sysvar1111111111111111111111111111111111111");
const insufficient = (error: unknown) => error instanceof Fault && error.code === "insufficient_funds";

function clockAccount(slot: number, timestamp: bigint): AccountInfo<Buffer> {
  const data = Buffer.alloc(40);
  data.writeBigUInt64LE(BigInt(slot));
  data.writeBigInt64LE(timestamp, 32);
  return { owner: SYSVAR_OWNER, executable: false, data, lamports: 1, rentEpoch: 0 };
}

async function fixture(t: TestContext, versions: readonly number[] = [1, 2, 6]) {
  const schema = `qubit_source_rehearsal_${randomBytes(6).toString("hex")}`;
  const db = new Database(DATABASE, schema, versions);
  const peer = new Database(DATABASE, schema, versions);
  t.after(async () => {
    try {
      await db.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await Promise.all([db.close(), peer.close()]);
    }
  });
  await db.migrate();

  const config: SuccessorReceiptRehearsal = {
    mode: "rehearsal",
    genesisHash: "isolated-source-test",
    sourceProgramId: key(1).toBase58(),
    sourceConfigId: key(2).toBase58(),
    successorProgramId: key(5).toBase58(),
    successorConfigId: key(6).toBase58(),
  };
  await pinSourceMigrationRehearsal(db, config);
  const policy = key(3).toBase58();
  const ledger = new Ledger(db, config.sourceConfigId, (value) => new PublicKey(value as string).toBase58());
  await ledger.addAsset(SOL_ASSET, "SOL", 9);
  await ledger.deposit({
    id: "fund:source", owner: policy, recipient: policy, mint: SOL_ASSET, amount: original,
  }, "receipt:fixture");

  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("sol"), key(6).toBuffer()], key(5));
  const target: MigrationTarget = {
    program: config.successorProgramId,
    config: config.successorConfigId,
    policy: key(7).toBase58(),
    vault: vault.toBase58(),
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
    epoch: "2",
    nonce: Buffer.alloc(32, 4),
    asset: SOL_ASSET,
    amount,
    destination: target.vault,
    nextKey: target.program,
    nextKeyHash: migrationTargetHash(target),
    expiresAt: String(Math.floor(Date.now() / 1000) + 600),
  };
  const receiptAddress = outboundReceiptAddress(key(1), key(2), command.nonce);
  const receipt = Buffer.alloc(376);
  discriminator("account", "MigrationReceipt").copy(receipt);
  key(2).toBuffer().copy(receipt, 8);
  key(3).toBuffer().copy(receipt, 40);
  Buffer.from(command.nonce).copy(receipt, 72);
  receipt.writeBigUInt64LE(BigInt(amount), 136);
  encodeMigrationTarget(target).copy(receipt, 144);
  let account: AccountInfo<Buffer> | null = null;
  let slot = 120;
  let genesis = config.genesisHash;
  const rpc = {
    async getGenesisHash() { return genesis; },
    async getAccountInfoAndContext(key: PublicKey, options?: GetAccountInfoConfig | string) {
      assert.equal(key.toBase58(), receiptAddress.toBase58());
      assert.equal(typeof options === "object" && options.commitment, "finalized");
      return { context: { slot }, value: account };
    },
  };
  const expiresAt = BigInt(command.expiresAt);
  const expiryRpc = (bankSlot = 121, value: (AccountInfo<Buffer> | null)[] = [clockAccount(bankSlot, expiresAt), null]) => ({
    getGenesisHash: rpc.getGenesisHash,
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetAccountInfoConfig | string) {
      assert.deepEqual(addresses.map((address) => address.toBase58()), [SYSVAR_CLOCK_PUBKEY.toBase58(), receiptAddress.toBase58()]);
      assert.ok(options && typeof options === "object");
      assert.equal(options.commitment, "finalized");
      assert.ok((options.minContextSlot ?? 0) > 120);
      return { context: { slot: bankSlot }, value };
    },
  });
  const counts = async () => (await db.pool.query(`
    SELECT (SELECT count(*)::int FROM source_migration_holds) AS holds,
           (SELECT count(*)::int FROM source_migration_debits) AS debits,
           (SELECT count(*)::int FROM payout_jobs) AS payouts`
  )).rows[0];
  return {
    db, peer, config, ledger, policy, command, target, rpc, receipt, receiptAddress, counts, expiryRpc, expiresAt,
    observe(data: Buffer = receipt, contextSlot = 121) {
      slot = contextSlot;
      account = { owner: key(1), executable: false, data, lamports: 1, rentEpoch: 0 };
    },
    setGenesis(value: string) { genesis = value; },
    clearReceipt(contextSlot: number) { slot = contextSlot; account = null; },
    reserve: (connection = db, input = command, destination = target) =>
      reserveSourceMigration(connection, config, rpc, input, destination),
    settle: (connection = db, minContextSlot?: number) =>
      settleSourceMigration(connection, config, rpc, command, target, minContextSlot),
    release: (connection = db, observer = expiryRpc(), minContextSlot?: number) =>
      releaseExpiredSourceMigration(connection, config, observer, command, target, minContextSlot),
    balance: () => ledger.balance(policy, SOL_ASSET),
    spend: () => ledger.transfer({ id: "spend:normal", owner: policy, recipient: key(4).toBase58(), mint: SOL_ASSET, amount }),
  };
}

test("concurrent equivalent holds reserve once and a settled debit preserves an ordinary payout reserve", async (t) => {
  const f = await fixture(t);
  await f.ledger.withdraw({ id: "payout:normal", owner: f.policy, recipient: key(4).toBase58(), mint: SOL_ASSET, amount: "1" });
  const holds = await Promise.all([f.reserve(), f.reserve(f.peer)]);
  assert.deepEqual(holds[0], holds[1]);
  assert.equal(holds[0].receiptAddress, f.receiptAddress.toBase58());
  assert.equal(holds[0].observedAbsentSlot, 120);
  assert.deepEqual(await f.balance(), { privateAtoms: "5", reservedAtoms: "9007199254740994" });
  await assert.rejects(f.spend(), insufficient);
  await assert.rejects(f.reserve(f.db, { ...f.command, epoch: "3" }), /different migration plan/);
  assert.deepEqual(await f.counts(), { holds: 1, debits: 0, payouts: 1 });

  f.observe();
  const results = await Promise.all([f.settle(), f.settle(f.peer)]);
  assert.deepEqual(results[0], { ...holds[0], finalizedSlot: 121 });
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(await f.reserve(), results[0]);
  f.observe(f.receipt, 128);
  assert.deepEqual(await f.settle(), results[0]);
  assert.deepEqual(await f.balance(), { privateAtoms: "5", reservedAtoms: "1" });
  assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: "6", liabilities: "6", balanced: true }]);
  assert.deepEqual(await f.counts(), { holds: 1, debits: 1, payouts: 1 });
  f.clearReceipt(129);
  await assert.rejects(f.settle(), /previously observed finalized migration receipt is missing/);
  assert.deepEqual(await f.counts(), { holds: 1, debits: 1, payouts: 1 });
});

test("a source reservation and an ordinary spend cannot both claim the same available balance", async (t) => {
  const f = await fixture(t);
  const outcomes = await Promise.allSettled([f.reserve(f.peer), f.spend()]);
  const failed = outcomes.filter((result) => result.status === "rejected");
  assert.equal(failed.length, 1);
  assert.ok(insufficient(failed[0]?.reason));
  assert.deepEqual(await f.balance(), {
    privateAtoms: "6", reservedAtoms: outcomes[0].status === "fulfilled" ? amount : "0",
  });
  assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: original, liabilities: original, balanced: true }]);
});

test("missing, stale, and conflicting receipts leave the source hold intact", async (t) => {
  const f = await fixture(t);
  await f.reserve();
  f.clearReceipt(121);
  assert.equal(await f.settle(), null);
  f.observe(f.receipt, 120);
  await assert.rejects(f.settle(), /stale finalized context/);
  f.observe(Buffer.alloc(177));
  await assert.rejects(f.settle(), /does not match/);
  f.observe();
  await assert.rejects(f.settle(f.db, 122), /stale finalized context/);
  f.setGenesis(SOLANA_GENESIS["mainnet-beta"]);
  await assert.rejects(f.settle(), /wrong network/);
  assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: amount });
  assert.deepEqual(await f.counts(), { holds: 1, debits: 0, payouts: 0 });
  assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: original, liabilities: original, balanced: true }]);
});

test("a finalized receipt without a preceding hold can neither settle nor reserve source funds", async (t) => {
  const f = await fixture(t);
  f.observe();
  await assert.rejects(f.settle(), /source hold is required/);
  await assert.rejects(f.reserve(), /already exists without a source hold/);
  assert.deepEqual(await f.counts(), { holds: 0, debits: 0, payouts: 0 });
  assert.deepEqual(await f.balance(), { privateAtoms: original, reservedAtoms: "0" });
});

test("an interrupted debit rolls back entries, reserve, and book backing together", async (t) => {
  const f = await fixture(t);
  await f.reserve();
  f.observe();
  await f.db.pool.query(`
    CREATE FUNCTION fail_debit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'interrupted debit'; END; $$;
    CREATE TRIGGER fail_debit BEFORE INSERT ON source_migration_debits
    FOR EACH ROW EXECUTE FUNCTION fail_debit();`);
  await assert.rejects(f.settle(), /interrupted debit/);
  assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: amount });
  assert.deepEqual(await f.counts(), { holds: 1, debits: 0, payouts: 0 });
  assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: original, liabilities: original, balanced: true }]);
  await f.db.pool.query("DROP TRIGGER fail_debit ON source_migration_debits");
  assert.equal((await f.settle())?.finalizedSlot, 121);
});

test("the schema, network, and pinned plan are checked before holding funds", async (t) => {
  const f = await fixture(t);
  const other = new Database(DATABASE, f.db.schema, [1, 2, 3, 4]);
  const wrongSchema = new Database(DATABASE, `qubit_non_source_${randomBytes(6).toString("hex")}`, [1, 2, 6]);
  t.after(() => Promise.all([other.close(), wrongSchema.close()]));
  await assert.rejects(f.reserve(other), /dedicated rehearsal ledger/);
  await assert.rejects(wrongSchema.migrate(), /dedicated rehearsal schema/);
  await assert.rejects(pinSourceMigrationRehearsal(f.db, { ...f.config, genesisHash: SOLANA_GENESIS["mainnet-beta"] }), /isolated Solana chain/);
  await assert.rejects(pinSourceMigrationRehearsal(f.db, { ...f.config, sourceConfigId: key(8).toBase58() }), /not pinned/);
  await assert.rejects(f.reserve(f.db, { ...f.command, expiresAt: "1" }), /expired/);
  await assert.rejects(f.reserve(f.db, { ...f.command, nextKeyHash: new Uint8Array(32) }), /invalid reviewed/i);
  await f.db.pool.query("UPDATE deployment_state SET mode='serving'");
  await assert.rejects(f.reserve(), /isolated ledger/);
  assert.deepEqual(await f.counts(), { holds: 0, debits: 0, payouts: 0 });
});

test("release at the exact deadline restores only the migration reserve and permanently retires the nonce", async (t) => {
  const f = await fixture(t, expiryVersions);
  await f.ledger.withdraw({ id: "payout:normal", owner: f.policy, recipient: key(4).toBase58(), mint: SOL_ASSET, amount: "1" });
  await f.reserve();
  const tooEarly = f.expiryRpc(121, [clockAccount(121, f.expiresAt - 1n), null]);
  assert.equal(await f.release(f.db, tooEarly), null);
  assert.deepEqual(await f.balance(), { privateAtoms: "5", reservedAtoms: "9007199254740994" });

  const placeholder = { owner: SystemProgram.programId, executable: false, data: Buffer.alloc(0), lamports: 1 };
  const prefunded = f.expiryRpc(121, [clockAccount(121, f.expiresAt), placeholder]);
  const results = await Promise.all([f.release(f.db, prefunded), f.release(f.peer)]);
  const expected = { receiptAddress: f.receiptAddress.toBase58(), finalizedSlot: 121, clockUnixTimestamp: f.command.expiresAt };
  assert.deepEqual(results, [expected, expected]);
  assert.deepEqual(await f.release(f.db, f.expiryRpc(123), 122), expected);
  await assert.rejects(f.release(f.db, tooEarly), /contradicts a prior migration expiry/);
  await assert.rejects(f.release(f.db, f.expiryRpc(121, [clockAccount(121, f.expiresAt + 1n), null])), /contradicts a prior migration expiry/);
  await assert.rejects(f.reserve(), /nonce cannot be reused/);
  await assert.rejects(f.reserve(f.db, { ...f.command, expiresAt: (f.expiresAt + 1n).toString() }), /different migration plan/);
  f.observe();
  await assert.rejects(f.settle(), /nonce cannot be reused/);
  assert.deepEqual(await f.balance(), { privateAtoms: "9007199254740998", reservedAtoms: "1" });
  assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: original, liabilities: original, balanced: true }]);
  const { rows } = await f.db.pool.query("SELECT outcome, clock_unix_timestamp FROM source_migration_outcomes");
  assert.deepEqual(rows, [{ outcome: "expired", clock_unix_timestamp: f.command.expiresAt }]);
  await assert.rejects(f.db.pool.query("DELETE FROM source_migration_outcomes"), /immutable/);
});

test("missing, stale, malformed, or conflicting bank evidence never releases the hold", async (t) => {
  const f = await fixture(t, expiryVersions);
  await assert.rejects(f.release(), /source hold is required/);
  await f.reserve();
  const clock = clockAccount(121, f.expiresAt);
  await assert.rejects(f.release(f.db, f.expiryRpc(120)), /stale finalized context/);
  await assert.rejects(f.release(f.db, f.expiryRpc(), 122), /stale finalized context/);
  await assert.rejects(f.release(f.db, f.expiryRpc(121, [clock])), /incomplete evidence/);
  const omittedReceipt = new Array<AccountInfo<Buffer> | null>(2);
  omittedReceipt[0] = clock;
  await assert.rejects(f.release(f.db, f.expiryRpc(121, omittedReceipt)), /incomplete evidence/);
  for (const invalidClock of [
    null,
    { ...clock, owner: key(8) },
    { ...clock, executable: true },
    { ...clock, data: Buffer.alloc(39) },
    clockAccount(120, f.expiresAt),
  ]) {
    await assert.rejects(f.release(f.db, f.expiryRpc(121, [invalidClock, null])), /invalid Clock sysvar/);
  }
  for (const data of [f.receipt, Buffer.alloc(177)]) {
    const account = { owner: key(1), executable: false, data, lamports: 1, rentEpoch: 0 };
    await assert.rejects(f.release(f.db, f.expiryRpc(121, [clock, account])), /outbound account exists/);
  }
  await assert.rejects(f.release(f.db, { ...f.expiryRpc(), async getMultipleAccountsInfoAndContext() { throw new Error("RPC unavailable"); } }), /RPC unavailable/);
  f.setGenesis(SOLANA_GENESIS["mainnet-beta"]);
  await assert.rejects(f.release(), /wrong network/);
  assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: amount });
  assert.equal((await f.db.pool.query("SELECT count(*)::int AS count FROM source_migration_outcomes")).rows[0].count, 0);
});

test("competing settle and release attempts can commit only one terminal outcome", async (t) => {
  const f = await fixture(t, expiryVersions);
  await f.reserve();
  f.observe();
  let arrived = 0;
  let letBothProceed!: () => void;
  const barrier = new Promise<void>((resolve) => { letBothProceed = resolve; });
  const arrive = async () => {
    if (++arrived === 2) letBothProceed();
    await barrier;
  };
  // Deliberately contradictory providers force both terminal transaction paths to compete.
  const expiry = f.expiryRpc();
  const release = f.release(f.peer, {
    ...expiry,
    async getMultipleAccountsInfoAndContext(addresses, options) {
      await arrive();
      return expiry.getMultipleAccountsInfoAndContext(addresses, options);
    },
  });
  const settle = settleSourceMigration(f.db, f.config, {
    ...f.rpc,
    async getAccountInfoAndContext(address, options) {
      await arrive();
      return f.rpc.getAccountInfoAndContext(address, options);
    },
  }, f.command, f.target);
  void Promise.race([settle, release]).then(letBothProceed, letBothProceed);
  const results = await Promise.allSettled([settle, release]);
  assert.equal(arrived, 2);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  const { rows } = await f.db.pool.query("SELECT outcome FROM source_migration_outcomes");
  const debited = results[0].status === "fulfilled";
  assert.deepEqual(rows, [{ outcome: debited ? "debited" : "expired" }]);
  const balance = debited ? "6" : original;
  assert.deepEqual(await f.balance(), { privateAtoms: balance, reservedAtoms: "0" });
  assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: balance, liabilities: balance, balanced: true }]);
});

test("failure recording expiry rolls back the release and permits retry", async (t) => {
  const f = await fixture(t, expiryVersions);
  await f.reserve();
  await f.db.pool.query(`
    CREATE FUNCTION fail_expiry() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'interrupted expiry'; END; $$;
    CREATE TRIGGER fail_expiry BEFORE INSERT ON source_migration_outcomes
    FOR EACH ROW EXECUTE FUNCTION fail_expiry();`);
  await assert.rejects(f.release(), /interrupted expiry/);
  assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: amount });
  assert.equal((await f.db.pool.query("SELECT count(*)::int AS count FROM source_migration_outcomes")).rows[0].count, 0);
  await f.db.pool.query("DROP TRIGGER fail_expiry ON source_migration_outcomes");
  assert.equal((await f.release())?.finalizedSlot, 121);
  assert.deepEqual(await f.balance(), { privateAtoms: original, reservedAtoms: "0" });
});

test("version seven preserves old holds and debit evidence, and rejects stale version configurations", async (t) => {
  const f = await fixture(t);
  const hold = await f.reserve();
  await assert.rejects(f.release(), /schema version 7/);
  f.observe();
  const debit = await f.settle();
  assert.deepEqual(debit, { ...hold, finalizedSlot: 121 });
  const upgraded = new Database(DATABASE, f.db.schema, expiryVersions);
  t.after(() => upgraded.close());
  await upgraded.migrate();
  const { rows } = await upgraded.pool.query("SELECT receipt_address, finalized_slot, outcome, clock_unix_timestamp FROM source_migration_outcomes");
  assert.deepEqual(rows, [{ receipt_address: hold.receiptAddress, finalized_slot: "121", outcome: "debited", clock_unix_timestamp: null }]);
  await assert.rejects(f.reserve(), /schema versions do not match/);
  await assert.rejects(f.release(upgraded), /already been debited/);
  assert.deepEqual(await f.settle(upgraded), debit);
  assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: "0" });
});

test("reads the original settled debit from both version six and seven rehearsal ledgers", async (t) => {
  for (const versions of [[1, 2, 6], expiryVersions]) {
    await t.test(`schema [${versions.join(", ")}]`, async (subtest) => {
      const f = await fixture(subtest, versions);
      const read = (db: Database) => readSettledSourceMigration(db, f.config, f.command, f.target);
      assert.equal(await read(f.db), null);
      const hold = await f.reserve();
      f.observe(f.receipt, 125);
      assert.equal(await read(f.peer), null);
      assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: amount });

      const debit = { ...hold, finalizedSlot: 125 };
      assert.deepEqual(await f.settle(), debit);
      assert.deepEqual(await read(f.peer), debit);
      f.observe(f.receipt, 131);
      assert.deepEqual(await f.settle(f.peer), debit);
      assert.deepEqual(await Promise.all([read(f.db), read(f.peer)]), [debit, debit]);
      assert.deepEqual(await f.balance(), { privateAtoms: "6", reservedAtoms: "0" });
      assert.deepEqual(await f.ledger.audit(), [{ mint: SOL_ASSET, backing: "6", liabilities: "6", balanced: true }]);
    });
  }
});

test("rejects reading an expired nonce, a changed plan, or a different pinned target", async (t) => {
  const f = await fixture(t, expiryVersions);
  await f.reserve();
  await assert.rejects(readSettledSourceMigration(f.peer, f.config, f.command, {
    ...f.target, config: key(99).toBase58(),
  }), /pinned successor/);
  await assert.rejects(readSettledSourceMigration(f.peer, f.config, {
    ...f.command, expiresAt: (f.expiresAt + 1n).toString(),
  }, f.target), /different migration plan/);

  assert.ok(await f.release());
  await assert.rejects(readSettledSourceMigration(f.peer, f.config, f.command, f.target), /nonce cannot be reused/);
  await assert.rejects(readSettledSourceMigration(f.db, f.config, f.command, f.target), /nonce cannot be reused/);
  assert.deepEqual(await f.balance(), { privateAtoms: original, reservedAtoms: "0" });
});
