import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { PublicKey, type AccountInfo, type GetAccountInfoConfig } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { Fault } from "../src/domain.js";
import { Ledger } from "../src/ledger.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { MIGRATE, SOL_ASSET, type QuantumCommand } from "../src/quantum/messages.js";
import { encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { pinSourceMigrationRehearsal, reserveSourceMigration, settleSourceMigration } from "../src/quantum/source-migration-rehearsal.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { outboundReceiptAddress } from "../src/quantum/vault.js";
import { discriminator } from "../src/vault.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const amount = "9007199254740993";
const original = "9007199254740999";
const insufficient = (error: unknown) => error instanceof Fault && error.code === "insufficient_funds";

async function fixture(t: TestContext) {
  const schema = `qubit_source_rehearsal_${randomBytes(6).toString("hex")}`;
  const db = new Database(DATABASE, schema, [1, 2, 6]);
  const peer = new Database(DATABASE, schema, [1, 2, 6]);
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
  const counts = async () => (await db.pool.query(`
    SELECT (SELECT count(*)::int FROM source_migration_holds) AS holds,
           (SELECT count(*)::int FROM source_migration_debits) AS debits,
           (SELECT count(*)::int FROM payout_jobs) AS payouts`
  )).rows[0];
  return {
    db, peer, config, ledger, policy, command, target, rpc, receipt, receiptAddress, counts,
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
