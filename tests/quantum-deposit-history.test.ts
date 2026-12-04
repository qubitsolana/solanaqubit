import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { Keypair, Transaction, type SignatureStatus } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { encode58 } from "../src/vault.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { createQuantumApplication } from "../src/quantum/server.js";
import { QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS, QUANTUM_SCHEMA_VERSIONS, QuantumService } from "../src/quantum/service.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { serviceFixture } from "./quantum-service-support.js";

const origin = "http://localhost:3000";
const sign = (key: RecoveryKey, message: string) => Buffer.from(key.sign(Buffer.from(message, "base64"))).toString("base64");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t: TestContext, versions: readonly number[] = QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS) {
  const assets = [
    { mint: SOL_ASSET, symbol: "SOL", decimals: 9 },
    { mint: Keypair.generate().publicKey.toBase58(), symbol: "USDC", decimals: 6 },
  ];
  const port = process.env.TEST_PROTECTED_DEPOSIT_DATABASE_PORT;
  assert.ok(port === undefined || port === "55441");
  const f = await serviceFixture(versions, assets, port === "55441" ? 55441 : 55439);
  const server = createQuantumApplication(f.service, origin);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(async () => {
    await new Promise<void>((closed) => server.close(() => closed()));
    await f.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3/`;
  const vault = new QuantumVault(f.rail.connection, f.rail.program.toBase58(), f.rail.config.toBase58(), f.rail.payer.toBase58(), f.rail.submit);
  t.mock.method(f.rail, "depositInstruction", vault.depositInstruction.bind(vault));
  t.mock.method(f.rail, "receiptAddress", vault.receiptAddress.bind(vault));
  f.rail.connection.getLatestBlockhash = async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 200 });
  const statuses = new Map<string, SignatureStatus>();
  const signatureReads: string[] = [];
  f.rail.connection.getSignatureStatuses = async ([signature], config) => {
    assert.equal(config?.searchTransactionHistory, true);
    signatureReads.push(signature!);
    return { context: { slot: 120 }, value: [statuses.get(signature!) ?? null] };
  };
  const account = await f.enroll();
  const other = await f.enroll();
  t.after(() => { account.key.destroy(); other.key.destroy(); });
  const payer = Keypair.generate();
  async function request(path: string, data?: object, token?: string) {
    const response = await fetch(base + path, {
      method: data === undefined ? "GET" : "POST", headers: {
        Origin: origin, "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}),
      }, ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: await response.json() as any };
  }
  const approval = (tx: Transaction) => ({ transaction: tx.serialize().toString("base64"), signature: encode58(tx.signature!) });
  async function build(token = account.token, mint = assets[1]!.mint, amountAtoms = "1250000") {
    const built = await f.service.buildDeposit(token, { asset: mint, amountAtoms, payer: payer.publicKey.toBase58() });
    const tx = Transaction.from(Buffer.from(built.transaction, "base64"));
    tx.sign(payer);
    return { tx, ...approval(tx), receipt: built.receipt, mint, amountAtoms, nonce: tx.instructions[0]!.data.subarray(8, 40) };
  }
  function alternate(tx: Transaction) {
    const twin = new Transaction({ feePayer: payer.publicKey, recentBlockhash: Keypair.generate().publicKey.toBase58() }).add(...tx.instructions);
    twin.sign(payer);
    return approval(twin);
  }
  const submit = (transaction: string, token = account.token) => request("deposits/submit", { transaction }, token);
  const recent = (token = account.token) => request("deposits/recent", undefined, token);
  const status = (signature: string, token = account.token) => request("deposits/recorded-status", { signature }, token);
  return { ...f, account, other, payer, request, build, alternate, submit, recent, status, statuses, signatureReads };
}

test("deposit metadata is committed before relay, immutable, and independent of receipt credit", async (t) => {
  const f = await fixture(t);
  const first = await f.build();
  const alternate = f.alternate(first.tx);
  assert.notEqual(alternate.signature, first.signature);
  assert.equal((await f.request("config")).body.depositHistoryVersion, 1);
  assert.equal((await f.request("deposits/recent")).status, 401);
  assert.deepEqual((await f.recent()).body.attempts, []);
  const attempts = async () => (await f.db.pool.query("SELECT * FROM quantum_deposit_attempts ORDER BY recorded_at,signature")).rows;
  const relays: string[] = [];
  f.rail.connection.sendRawTransaction = async (wire) => {
    const tx = Transaction.from(Buffer.from(wire));
    const signature = encode58(tx.signature!);
    assert.ok((await attempts()).some((row) => row.signature === signature));
    relays.push(signature);
    if (relays.length === 1) throw new Error("fixture lost the reply after relay");
    return signature;
  };

  await f.db.pool.query(`CREATE FUNCTION force_deposit_record_rollback() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture write rejected'; END; $$;
    CREATE TRIGGER force_deposit_record_rollback BEFORE INSERT ON quantum_deposit_attempts
    FOR EACH ROW EXECUTE FUNCTION force_deposit_record_rollback();`);
  assert.equal((await f.submit(first.transaction)).status, 503);
  assert.deepEqual(await attempts(), []);
  assert.deepEqual(relays, []);
  await f.db.pool.query("DROP TRIGGER force_deposit_record_rollback ON quantum_deposit_attempts");
  await f.db.pool.query(`CREATE FUNCTION check_deposit_record_durability() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF current_setting('synchronous_commit') = 'off' THEN RAISE EXCEPTION 'fixture nondurable record'; END IF;
    RETURN NEW; END; $$;
    CREATE TRIGGER check_deposit_record_durability BEFORE INSERT ON quantum_deposit_attempts
    FOR EACH ROW EXECUTE FUNCTION check_deposit_record_durability();`);

  const atomic = f.db.atomic.bind(f.db);
  let loseCommitResponse = true;
  f.db.atomic = async (work, options) => {
    const result = await atomic(async (db) => {
      await db.query("SET LOCAL synchronous_commit TO 'off'");
      return work(db);
    }, options);
    if (loseCommitResponse && (await attempts()).length > 0) {
      loseCommitResponse = false;
      throw new Error("fixture lost the commit response");
    }
    return result;
  };
  assert.equal((await f.submit(first.transaction)).status, 503);
  f.db.atomic = atomic;
  assert.equal(loseCommitResponse, false);
  assert.deepEqual(relays, []);
  const [saved] = await attempts();
  assert.equal(saved.signature, first.signature);
  assert.equal(saved.receipt, first.receipt);
  assert.equal(saved.recorded_epoch, "0");
  assert.equal(saved.nonce_hash.toString("hex"), hash(first.nonce));
  assert.equal(saved.message_hash.toString("hex"), hash(first.tx.serializeMessage()));
  assert.deepEqual(Object.keys(saved).sort(), ["amount", "message_hash", "mint", "nonce_hash", "payer", "policy", "receipt", "recorded_at", "recorded_epoch", "signature"]);
  await assert.rejects(f.db.pool.query("UPDATE quantum_deposit_attempts SET amount=5 WHERE signature=$1", [first.signature]), /immutable/);
  const recoveredBeforeRelay = await f.status(first.signature);
  assert.equal(recoveredBeforeRelay.body.attemptState, "unresolved");
  assert.equal(recoveredBeforeRelay.body.receiptState, "not_observed");

  // An aborted PostgreSQL transaction answers COMMIT with the ROLLBACK command tag.
  // An already persisted exact row must not let this still authorize another relay.
  f.db.atomic = (work, options) => atomic(async (db) => {
    const result = await work(db);
    if (options?.requireCommitAcknowledgement) await assert.rejects(db.query("SELECT 1/0"), /division by zero/);
    return result;
  }, options);
  assert.equal((await f.submit(first.transaction)).status, 503);
  f.db.atomic = atomic;
  assert.deepEqual(relays, []);
  assert.deepEqual(await attempts(), [saved]);

  assert.equal((await f.submit(first.transaction)).status, 503);
  const exactRetries = await Promise.all([f.submit(first.transaction), f.submit(first.transaction)]);
  for (const result of exactRetries) assert.deepEqual(result, { status: 200, body: { signature: first.signature, receipt: first.receipt } });
  assert.deepEqual(await attempts(), [saved]);
  assert.deepEqual(relays, [first.signature, first.signature, first.signature]);

  const noSuchSignature = encode58(Buffer.alloc(64, 101));
  const beforeForeign = f.signatureReads.length;
  assert.deepEqual(await f.status(first.signature, f.other.token), await f.status(noSuchSignature));
  assert.equal((await f.status(first.signature, f.other.token)).status, 404);
  assert.equal(f.signatureReads.length, beforeForeign);
  assert.deepEqual((await f.recent(f.other.token)).body.attempts, []);
  assert.deepEqual(await f.submit(alternate.transaction), { status: 200, body: { signature: alternate.signature, receipt: first.receipt } });
  assert.equal((await attempts()).length, 2);

  f.statuses.set(first.signature, { slot: 105, confirmations: null, err: "AccountNotFound", confirmationStatus: "finalized" });
  f.statuses.set(alternate.signature, { slot: 110, confirmations: null, err: null, confirmationStatus: "finalized" });
  const findReceipt = f.rail.findReceipt.bind(f.rail);
  const receiptSlots: (number | undefined)[] = [];
  t.mock.method(f.rail, "findReceipt", async (receipt: string, minSlot?: number) => {
    receiptSlots.push(minSlot);
    return findReceipt(receipt);
  });
  assert.equal((await f.status(first.signature)).body.receiptState, "not_observed");
  assert.equal(receiptSlots.at(-1), 105);
  f.receipts.set(first.receipt, { policy: f.account.policy, asset: first.mint, amount: first.amountAtoms, direction: 0,
    wallet: f.payer.publicKey.toBase58(), nonce: Buffer.alloc(32) });
  assert.equal((await f.status(first.signature)).status, 503);
  f.receipts.get(first.receipt)!.nonce = first.nonce;
  const awaiting = await f.status(first.signature);
  assert.equal(awaiting.body.attemptState, "finalized_failure");
  assert.equal(awaiting.body.receiptState, "awaiting_credit");
  assert.equal((await f.service.ledger.balance(f.account.policy, first.mint)).privateAtoms, "0");
  await f.service.observeDeposit(first.receipt);
  await f.service.observeDeposit(first.receipt);
  const observed = await f.status(alternate.signature);
  assert.equal(observed.body.attemptState, "finalized_success");
  assert.equal(observed.body.receiptState, "credited");
  assert.equal(receiptSlots.at(-1), 110);
  assert.equal((await f.status(first.signature)).body.attemptState, "finalized_failure");
  assert.equal((await f.status(first.signature)).body.receiptState, "credited");
  assert.equal((await f.service.ledger.balance(f.account.policy, first.mint)).privateAtoms, first.amountAtoms);
  const operation = (await f.service.account(f.account.token)).operations.find(({ id }) => id === `deposit:${first.receipt}`);
  assert.equal(operation?.signature, `deposit:${first.receipt}`);
  assert.equal(relays.length, 4);
});

test("deposit relay refuses a database with fsync disabled", async (t) => {
  const f = await fixture(t);
  const deposit = await f.build();
  const atomic = f.db.atomic.bind(f.db);
  let relays = 0;
  f.rail.connection.sendRawTransaction = async () => {
    relays++;
    return deposit.signature;
  };
  const { rows: [settings] } = await f.db.pool.query<{ fsync: string }>("SHOW fsync");
  if (settings?.fsync === "on") {
    // Keep the shared CI fixture durable while exercising this one parameter check.
    f.db.atomic = (work, options) => atomic((db) => work(new Proxy(db, {
      get(target, property) {
        if (property !== "query") return Reflect.get(target, property);
        return (...args: unknown[]) => {
          const [sql] = args;
          if (typeof sql === "string" && sql.includes("pg_catalog.current_setting('fsync')"))
            return target.query("SELECT 'off'::text AS fsync");
          return Reflect.apply(target.query, target, args);
        };
      },
    })), options);
  }
  assert.equal((await f.submit(deposit.transaction)).status, 503);
  f.db.atomic = atomic;
  assert.deepEqual((await f.db.pool.query("SELECT signature FROM quantum_deposit_attempts")).rows, []);
  assert.equal(relays, 0);
});

test("a new session can check an older attempt after account recovery, without relying on the recent list", async (t) => {
  const f = await fixture(t);
  f.rail.connection.sendRawTransaction = async (wire) => encode58(Transaction.from(Buffer.from(wire)).signature!);
  const oldest = await f.build(f.account.token, SOL_ASSET, "42");
  assert.equal((await f.submit(oldest.transaction)).status, 200);
  for (let n = 0; n < 20; n++) {
    const deposit = await f.build();
    assert.equal((await f.submit(deposit.transaction)).status, 200);
  }
  const recent = (await f.recent()).body.attempts;
  assert.equal(recent.length, 20);
  assert.ok(!recent.some(({ signature }: { signature: string }) => signature === oldest.signature));
  assert.deepEqual(Object.keys(recent[0]).sort(), ["amountAtoms", "asset", "payer", "policy", "receipt", "recordedAt", "recordedEpoch", "signature"]);
  const replacement = RecoveryKey.generate();
  t.after(() => replacement.destroy());
  const replacementWallet = Keypair.generate().publicKey.toBase58();
  const plan = await f.service.prepareRecovery({
    policy: f.account.policy, newWallet: replacementWallet, publicKey: Buffer.from(replacement.publicKey).toString("base64"),
  });
  await f.service.completePlan("recover", plan.id, sign(f.account.key, plan.message));
  const freshService = new QuantumService(f.db, f.rail, f.service.domain, f.service.assets, "localnet");
  const challenge = await freshService.challenge(f.account.policy);
  const fresh = await freshService.login(challenge.id, sign(replacement, challenge.message));
  assert.equal((await f.recent(f.account.token)).status, 401);
  assert.equal((await f.status(oldest.signature, f.account.token)).status, 401);
  const later = await freshService.recordedDepositStatus(fresh.token, oldest.signature);
  assert.equal(later.wallet, replacementWallet);
  assert.equal(later.epoch, "1");
  assert.equal(later.recordedEpoch, "0");
  assert.equal(later.policy, f.account.policy);
  assert.equal(later.asset, SOL_ASSET);
  assert.equal(later.receipt, oldest.receipt);
  assert.equal(later.attemptState, "unresolved");
  assert.equal(later.receiptState, "not_observed");
  assert.equal((await f.recent(fresh.token)).body.attempts.length, 20);
  t.mock.method(f.rail, "findReceipt", async () => {
    await freshService.logout(fresh.token);
    return null;
  });
  assert.equal((await f.status(oldest.signature, fresh.token)).status, 401);
});

test("the original protected schema can submit and check V1 while optional migration preserves existing credit", async (t) => {
  const f = await fixture(t, QUANTUM_SCHEMA_VERSIONS);
  const old = await f.build();
  f.rail.connection.sendRawTransaction = async (wire) => encode58(Transaction.from(Buffer.from(wire)).signature!);
  assert.equal((await f.request("config")).body.depositHistoryVersion, undefined);
  assert.equal((await f.request("config")).body.depositStatusVersion, 1);
  assert.equal((await f.recent()).status, 404);
  assert.equal((await f.status(old.signature)).status, 404);
  assert.equal((await f.submit(old.transaction)).status, 200);
  f.receipts.set(old.receipt, { policy: f.account.policy, asset: old.mint, amount: old.amountAtoms, direction: 0,
    wallet: f.payer.publicKey.toBase58(), nonce: old.nonce });
  await f.service.observeDeposit(old.receipt);
  const url = f.db.pool.options.connectionString;
  assert.ok(url);
  const upgraded = new Database(url, f.db.schema, QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS);
  t.after(() => upgraded.close());
  await upgraded.migrate();
  await upgraded.migrate();
  const service = new QuantumService(upgraded, f.rail, f.service.domain, f.service.assets, "localnet");
  assert.equal(service.configuration().depositHistoryVersion, 1);
  assert.deepEqual((await service.recentDepositAttempts(f.account.token)).attempts, []);
  assert.equal((await service.depositStatus(f.account.token, old.transaction, old.signature)).receiptState, "credited");
  assert.equal((await f.recent()).status, 404);
  assert.equal((await f.service.ledger.balance(f.account.policy, old.mint)).privateAtoms, old.amountAtoms);
});
