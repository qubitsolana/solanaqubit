import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { Ledger } from "../src/ledger.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { MIGRATE, SOL_ASSET, type QuantumCommand } from "../src/quantum/messages.js";
import {
  encodeMigrationTarget,
  migrationTargetHash,
  type MigrationTarget,
} from "../src/quantum/migration.js";
import {
  creditSuccessorReceipt,
  pinSuccessorReceiptRehearsal,
  type SuccessorReceiptRehearsal,
} from "../src/quantum/successor-receipt-credit.js";
import { discriminator } from "../src/vault.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const key = (number: number) => new PublicKey(Buffer.alloc(32, number));
const address = (number: number) => key(number).toBase58();

async function fixture(t: TestContext) {
  const schema = `qubit_successor_rehearsal_${randomBytes(6).toString("hex")}`;
  const db = new Database(DATABASE, schema, [1, 2, 5]);
  t.after(async () => {
    try {
      await db.pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await db.close();
    }
  });
  await db.migrate();

  const config: SuccessorReceiptRehearsal = {
    mode: "rehearsal",
    genesisHash: "isolated-successor-test",
    sourceProgramId: address(1),
    sourceConfigId: address(2),
    successorProgramId: address(5),
    successorConfigId: address(6),
  };
  await pinSuccessorReceiptRehearsal(db, config);
  const ledger = new Ledger(db, config.successorConfigId, (value) => {
    assert.equal(typeof value, "string");
    return new PublicKey(value as string).toBase58();
  });
  await ledger.addAsset(SOL_ASSET, "SOL", 9);
  const [vault] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), key(6).toBuffer()],
    key(5),
  );
  const target: MigrationTarget = {
    program: config.successorProgramId,
    config: config.successorConfigId,
    policy: address(7),
    vault: vault.toBase58(),
    codeHash: Buffer.alloc(32, 8),
    stateHash: Buffer.alloc(32, 9),
    keyFingerprint: Buffer.alloc(32, 10),
    codeLength: 5000,
    protocolVersion: 2,
    suiteId: 3,
  };
  const nonce = Buffer.alloc(32, 4);
  const [receiptAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from("out"), key(2).toBuffer(), nonce],
    key(1),
  );
  const command: QuantumCommand = {
    kind: MIGRATE,
    policy: address(3),
    epoch: "2",
    nonce,
    asset: SOL_ASSET,
    amount: "9007199254740993",
    destination: target.vault,
    nextKey: target.program,
    nextKeyHash: migrationTargetHash(target),
    expiresAt: "1",
  };
  const data = Buffer.alloc(376);
  discriminator("account", "MigrationReceipt").copy(data);
  key(2).toBuffer().copy(data, 8);
  key(3).toBuffer().copy(data, 40);
  nonce.copy(data, 72);
  data.writeBigUInt64LE(BigInt(command.amount), 136);
  encodeMigrationTarget(target).copy(data, 144);
  let present = true;
  let slot = 120;
  const rpc = {
    async getGenesisHash() {
      return config.genesisHash;
    },
    async getAccountInfoAndContext(key: PublicKey) {
      assert.equal(key.toBase58(), receiptAddress.toBase58());
      return {
        context: { slot },
        value: present ? {
          executable: false,
          owner: new PublicKey(config.sourceProgramId),
          data,
          lamports: 1,
          rentEpoch: 0,
        } : null,
      };
    },
  };
  const credit = (connection = db) =>
    creditSuccessorReceipt(connection, config, rpc, command, target, 115);
  const counts = async () => {
    const { rows } = await db.pool.query(
      `SELECT (SELECT count(*)::int FROM successor_receipt_credits) AS claims,
              (SELECT count(*)::int FROM operations) AS operations,
              (SELECT count(*)::int FROM journal) AS journal`,
    );
    return rows[0];
  };
  return {
    db, schema, config, ledger, target, command, data, rpc, counts, credit,
    setSlot: (value: number) => { slot = value; },
    hideReceipt: () => { present = false; },
  };
}

test("concurrent observers credit one exact receipt and later retries return the original operation", async (t) => {
  const f = await fixture(t);
  const concurrent = new Database(DATABASE, f.schema, [1, 2, 5]);
  t.after(() => concurrent.close());
  const credits = await Promise.all(
    Array.from({ length: 6 }, (_, i) => f.credit(i % 2 === 0 ? f.db : concurrent)),
  );
  const first = credits[0];
  assert.ok(first);
  assert.ok(credits.every((result) => result?.operationId === first.operationId));
  f.setSlot(135);
  assert.deepEqual(await f.credit(concurrent), first);
  assert.equal(first.finalizedSlot, 120);
  assert.deepEqual(await f.counts(), { claims: 1, operations: 1, journal: 1 });
  assert.deepEqual(await f.ledger.balance(f.target.policy, SOL_ASSET), {
    privateAtoms: f.command.amount,
    reservedAtoms: "0",
  });
  assert.deepEqual(await f.ledger.audit(), [{
    mint: SOL_ASSET,
    backing: f.command.amount,
    liabilities: f.command.amount,
    balanced: true,
  }]);
});

test("receipt-only historical credits also require their recorded operation and journal", async (t) => {
  const f = await fixture(t);
  const original = await f.credit();
  assert.ok(original);
  await f.db.pool.query("UPDATE operations SET amount=amount+1 WHERE id=$1", [original.operationId]);
  await assert.rejects(f.credit(), /recorded successor operation does not match/i);
  await f.db.pool.query("UPDATE operations SET amount=$2 WHERE id=$1", [original.operationId, f.command.amount]);
  await f.db.pool.query("ALTER TABLE journal DISABLE TRIGGER immutable_journal");
  try {
    await f.db.pool.query("UPDATE journal SET event_type='reserve' WHERE operation_id=$1", [original.operationId]);
    await assert.rejects(f.credit(), /recorded successor journal does not match/i);
  } finally {
    await f.db.pool.query("UPDATE journal SET event_type='credit' WHERE operation_id=$1", [original.operationId]);
    await f.db.pool.query("ALTER TABLE journal ENABLE TRIGGER immutable_journal");
  }
  assert.deepEqual(await f.credit(), original);
  assert.deepEqual(await f.counts(), { claims: 1, operations: 1, journal: 1 });
});

test("an interrupted journal credit rolls back the receipt claim, balance and backing together", async (t) => {
  const f = await fixture(t);
  await f.db.pool.query(`
    CREATE FUNCTION reject_rehearsal_credit() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated journal write failure'; END; $$;
    CREATE TRIGGER reject_rehearsal_credit BEFORE INSERT ON journal
    FOR EACH ROW EXECUTE FUNCTION reject_rehearsal_credit();
  `);
  await assert.rejects(f.credit(), /simulated journal write failure/);
  assert.deepEqual(await f.counts(), { claims: 0, operations: 0, journal: 0 });
  assert.equal((await f.ledger.balance(f.target.policy, SOL_ASSET)).privateAtoms, "0");
  assert.equal((await f.ledger.audit())[0]?.backing, "0");
  await f.db.pool.query("DROP TRIGGER reject_rehearsal_credit ON journal");
  assert.ok(await f.credit());
  assert.deepEqual(await f.counts(), { claims: 1, operations: 1, journal: 1 });
});

test("a receipt cannot be credited to an unpinned target or replayed with a changed commitment", async (t) => {
  const f = await fixture(t);
  const neverRead = {
    async getGenesisHash(): Promise<string> { return assert.fail("Unexpected RPC read"); },
    async getAccountInfoAndContext() { return assert.fail("Unexpected account read"); },
  };
  await assert.rejects(
    creditSuccessorReceipt(f.db, f.config, neverRead, f.command, {
      ...f.target, config: address(11),
    }),
    /pinned successor/,
  );
  assert.deepEqual(await f.counts(), { claims: 0, operations: 0, journal: 0 });
  assert.ok(await f.credit());
  const changed = { ...f.target, stateHash: Buffer.alloc(32, 11) };
  encodeMigrationTarget(changed).copy(f.data, 144);
  await assert.rejects(
    creditSuccessorReceipt(f.db, f.config, f.rpc, {
      ...f.command, nextKeyHash: migrationTargetHash(changed),
    }, changed),
    /different evidence/,
  );
  assert.deepEqual(await f.counts(), { claims: 1, operations: 1, journal: 1 });
});

test("rejects public networks and v1 schemas before any credit", async (t) => {
  const f = await fixture(t);
  const v1 = new Database(DATABASE, "zer0_quantum", [1, 2, 3, 4]);
  t.after(() => v1.close());
  await assert.rejects(pinSuccessorReceiptRehearsal(v1, f.config), /dedicated rehearsal ledger/);
  const wrongSchema = new Database(DATABASE, `test_pq_${randomBytes(6).toString("hex")}`, [1, 2, 5]);
  t.after(() => wrongSchema.close());
  await assert.rejects(wrongSchema.migrate(), /dedicated rehearsal schema/);
  await assert.rejects(pinSuccessorReceiptRehearsal(f.db, {
    ...f.config, genesisHash: SOLANA_GENESIS["mainnet-beta"],
  }), /isolated Solana chain/);
  await assert.rejects(pinSuccessorReceiptRehearsal(f.db, {
    ...f.config, successorConfigId: address(11),
  }), /not pinned/);
  await f.db.pool.query("UPDATE deployment_state SET mode='serving' WHERE singleton");
  await assert.rejects(f.credit(), /requires an isolated ledger/);
  await f.db.pool.query("UPDATE deployment_state SET mode='isolated' WHERE singleton");
  f.hideReceipt();
  assert.equal(await f.credit(), null);
  assert.deepEqual(await f.counts(), { claims: 0, operations: 0, journal: 0 });
});
