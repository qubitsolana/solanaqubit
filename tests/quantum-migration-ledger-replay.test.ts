import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { PublicKey, type GetAccountInfoConfig, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { Ledger } from "../src/ledger.js";
import { MIGRATE, type QuantumCommand } from "../src/quantum/messages.js";
import { encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { captureMigrationCustodyBefore, verifyMigrationCustodyTransfer } from "../src/quantum/migration-custody.js";
import { pinSourceMigrationRehearsal, reserveSourceMigration, settleSourceMigration } from "../src/quantum/source-migration-rehearsal.js";
import { creditSuccessorReceipt, pinSuccessorReceiptRehearsal, type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { outboundReceiptAddress } from "../src/quantum/vault.js";
import { discriminator, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

const DATABASE = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";
const key = (n: number) => new PublicKey(Buffer.alloc(32, n));

test("an interrupted successor credit resumes after source settlement without duplicating liabilities", async (t) => {
  const suffix = randomBytes(6).toString("hex");
  const sourceSchema = `qubit_source_rehearsal_${suffix}`;
  const successorSchema = `qubit_successor_rehearsal_${suffix}`;
  const sourceDb = new Database(DATABASE, sourceSchema, [1, 2, 6]);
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
  function checkFinality(options: GetAccountInfoConfig | GetMultipleAccountsConfig | string | undefined) {
    assert.ok(options && typeof options === "object");
    assert.equal(options.commitment, "finalized");
    assert.ok(slot >= (options.minContextSlot ?? 0));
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
      checkFinality(options);
      return { context: { slot }, value: present ? receipt : null };
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      assert.deepEqual(addresses.map((address) => address.toBase58()), [
        sourceVault.toBase58(), target.vault, receiptAddress.toBase58(),
      ]);
      checkFinality(options);
      return {
        context: { slot },
        value: [
          tokenPool(key(2), present ? sourceInitial - amount : sourceInitial),
          tokenPool(key(5), present ? successorInitial + amount : successorInitial),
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

  assert.equal(await creditSuccessorReceipt(successorDb, config, rpc, command, target), null);
  const hold = await reserveSourceMigration(sourceDb, config, rpc, command, target);
  assert.equal(hold.finalizedSlot, null);
  assert.deepEqual(await source.balance(policy, asset), { privateAtoms: "5", reservedAtoms: amount.toString() });
  await checkLiabilities(sourceInitial, successorInitial);
  const baseline = await captureMigrationCustodyBefore(
    rpc, config, command, target, hold.observedAbsentSlot,
  );

  // The simulated source transfer first becomes observable at a later finalized slot.
  slot = 101;
  present = true;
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
  slot = 102;
  assert.deepEqual(await settleSourceMigration(resumedSource, config, rpc, command, target, 101), debit);
  const credit = await creditSuccessorReceipt(resumedSuccessor, config, rpc, command, target, 101);
  assert.equal(credit?.receiptAddress, debit?.receiptAddress);
  assert.equal(credit?.finalizedSlot, 102);
  assert.equal(credit?.successorPolicy, successorPolicy);
  assert.deepEqual(await successor.balance(successorPolicy, asset), { privateAtoms: (successorInitial + amount).toString(), reservedAtoms: "0" });
  await checkLiabilities(5n, successorInitial + amount);

  slot = 105;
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
