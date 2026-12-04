import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { Keypair } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { createQuantumApplication } from "../src/quantum/server.js";
import { QUANTUM_SCHEMA_VERSIONS, QuantumService } from "../src/quantum/service.js";
import { serviceFixture } from "./quantum-service-support.js";

const origin = "http://localhost:3000";
const signed = (key: RecoveryKey, message: string) =>
  Buffer.from(key.sign(Buffer.from(message, "base64"))).toString("base64");

async function fixture(t: TestContext) {
  const f = await serviceFixture();
  const server = createQuantumApplication(f.service, origin);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(async () => {
    await new Promise<void>((closed) => server.close(() => closed()));
    await f.close();
  });
  const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3/intents`;
  assert.equal(f.service.configuration().paymentStatusVersion, 1);
  async function request(path: string, data?: object, token?: string) {
    const response = await fetch(root + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: await response.json() as any };
  }
  const post = (path: string, data: object, token?: string) => request(path, data, token);
  const recent = (token?: string) => request("/recent", undefined, token);
  const sender = await f.enroll();
  const recipient = await f.enroll();
  t.after(() => {
    sender.key.destroy();
    recipient.key.destroy();
  });
  await f.credit(sender.policy);
  async function approve(action: "send" | "withdraw" = "send") {
    const to = action === "send" ? recipient.policy : recipient.wallet;
    const plan = await f.service.prepareIntent(sender.token, {
      action, recipient: to, asset: SOL_ASSET, amountAtoms: "100",
    });
    return { id: plan.id, signature: signed(sender.key, plan.message), to, action, expiresAt: plan.expiresAt };
  }
  const status = (id: string, token = sender.token) => post("/status", { id }, token);
  const execute = ({ id, signature }: Awaited<ReturnType<typeof approve>>) =>
    post("/execute", { id, signature }, sender.token);
  const makeExpired = (id: string) => f.db.pool.query(
    "UPDATE quantum_intents SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id],
  );
  const readClosure = async (id: string) => (await f.db.pool.query(
    "SELECT closed_at,consumed_at,operation_id FROM quantum_intents WHERE id=$1", [id],
  )).rows[0];
  return { ...f, server, sender, recipient, approve, request, recent, post, status, execute, makeExpired, readClosure };
}

test("recent approvals are scoped, bounded, and do not execute or seal the listed intents", async (t) => {
  const f = await fixture(t);
  assert.equal(f.service.configuration().paymentHistoryVersion, 1);
  assert.equal((await f.recent()).status, 401);
  const approvals = [];
  for (let index = 0; index < 24; index++) {
    const approval = await f.approve(index % 2 === 0 ? "send" : "withdraw");
    // Equal timestamps exercise the deterministic tie-breaker.
    const expiresAt = new Date(Date.UTC(2020, 0, 1, 0, 0, Math.floor(index / 2))).toISOString();
    await f.db.pool.query("UPDATE quantum_intents SET expires_at=$2 WHERE id=$1", [approval.id, expiresAt]);
    approvals.push({
      id: approval.id, type: approval.action, recipient: approval.to,
      amountAtoms: "100", mint: SOL_ASSET, expiresAt,
    });
  }
  approvals.sort((a, b) => b.expiresAt.localeCompare(a.expiresAt) || b.id.localeCompare(a.id));
  const expected = {
    policy: f.sender.policy, wallet: f.sender.wallet, epoch: "0", approvals: approvals.slice(0, 20),
  };
  const first = await f.recent(f.sender.token);
  assert.deepEqual(first, { status: 200, body: expected });
  assert.deepEqual(await f.recent(f.sender.token), first);
  const foreign = await f.request(`/recent?policy=${f.sender.policy}`, undefined, f.recipient.token);
  assert.deepEqual(foreign, {
    status: 200,
    body: { policy: f.recipient.policy, wallet: f.recipient.wallet, epoch: "0", approvals: [] },
  });
  assert.equal((await f.db.pool.query(
    "SELECT 1 FROM quantum_intents WHERE consumed_at IS NOT NULL OR operation_id IS NOT NULL OR closed_at IS NOT NULL",
  )).rowCount, 0);
  assert.deepEqual(await f.service.ledger.balance(f.sender.policy, SOL_ASSET), { privateAtoms: "1000", reservedAtoms: "0" });

  const session = f.service.session.bind(f.service);
  let calls = 0;
  t.mock.method(f.service, "session", async (token: unknown) => {
    const result = await session(token);
    if (++calls === 2) await f.service.logout(f.sender.token);
    return result;
  });
  assert.equal((await f.recent(f.sender.token)).status, 401);
});

test("protected intent status verifies ownership, payee, and the original recorded operation", async (t) => {
  const f = await fixture(t);
  const approval = await f.approve("withdraw");
  assert.equal((await f.post("/status", { id: approval.id })).status, 401);
  assert.equal((await f.status("------------------------------------")).status, 400);
  const foreign = await f.status(approval.id, f.recipient.token);
  assert.equal(foreign.status, 404);
  assert.deepEqual(foreign, await f.status(randomUUID(), f.recipient.token));
  const owner = { id: approval.id, policy: f.sender.policy, wallet: f.sender.wallet, epoch: "0" };
  assert.deepEqual(await f.status(approval.id), { status: 200, body: { ...owner, state: "open" } });
  assert.deepEqual(await f.readClosure(approval.id), { closed_at: null, consumed_at: null, operation_id: null });

  const executed = await f.execute(approval);
  assert.equal(executed.status, 200);
  const { signature: _signature, settlementSignature: _settlementSignature, ...operation } = executed.body.operation;
  assert.equal(operation.type, "withdraw");
  assert.equal(operation.status, "pending");
  assert.equal(operation.recipient, f.recipient.wallet);
  await f.makeExpired(approval.id);
  assert.deepEqual(await f.status(approval.id), { status: 200, body: { ...owner, state: "recorded", operation } });
  assert.deepEqual(await f.execute(approval), executed);

  await f.db.pool.query("UPDATE operations SET recipient=$2 WHERE id=$1", [approval.id, f.sender.wallet]);
  assert.equal((await f.status(approval.id)).status, 503);
});

test("an expiry seal survives a changed clock and a legacy execution transaction", async (t) => {
  const f = await fixture(t);
  for (const sealBy of ["status", "execute"] as const) {
    const approval = await f.approve();
    await f.makeExpired(approval.id);
    if (sealBy === "status") assert.equal((await f.status(approval.id)).body.state, "expired");
    else assert.equal((await f.execute(approval)).body.code, "expired_intent");

    const closure = await f.readClosure(approval.id);
    assert.ok(closure.closed_at instanceof Date);
    assert.equal(closure.consumed_at, null);
    await f.db.pool.query("UPDATE quantum_intents SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [approval.id]);
    assert.equal((await f.status(approval.id)).body.state, "expired");
    assert.equal((await f.execute(approval)).body.code, "expired_intent");
    assert.deepEqual(await f.readClosure(approval.id), closure);

    await assert.rejects(f.db.atomic(async (tx) => {
      await f.service.ledger.transfer({
        id: approval.id, owner: f.sender.policy, recipient: approval.to,
        mint: SOL_ASSET, amount: "100",
      }, tx);
      await tx.query("UPDATE quantum_intents SET consumed_at=now(),operation_id=$2 WHERE id=$1", [approval.id, approval.id]);
    }), { code: "23514" });
    assert.equal((await f.db.pool.query("SELECT 1 FROM operations WHERE id=$1", [approval.id])).rowCount, 0);
  }
  assert.deepEqual(await f.service.ledger.balance(f.sender.policy, SOL_ASSET), { privateAtoms: "1000", reservedAtoms: "0" });
});

test("a status check races the original execute under the same policy lock", async (t) => {
  const f = await fixture(t);
  const approval = await f.approve();
  const transfer = f.service.ledger.transfer.bind(f.service.ledger);
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(f.service.ledger, "transfer", async (...args: Parameters<typeof transfer>) => {
    markEntered();
    await barrier;
    return transfer(...args);
  });

  const execution = f.execute(approval);
  await Promise.race([
    entered,
    execution.then((reply) => { throw new Error(`Execution finished before the barrier with status ${reply.status}.`); }),
  ]);
  const received = new Promise<void>((resolve) => f.server.once("request", () => resolve()));
  const checking = f.status(approval.id);
  await received;
  release();
  assert.equal((await execution).status, 200);
  const reported = await checking;
  assert.equal(reported.status, 200);
  assert.equal(reported.body.state, "recorded");
  assert.equal(reported.body.operation.id, approval.id);
  assert.equal(reported.body.operation.recipient, f.recipient.policy);
});

test("the replacement key can see recorded approvals but cannot revive an earlier unconsumed intent", async (t) => {
  const f = await fixture(t);
  const recorded = await f.approve();
  const unconsumed = await f.approve();
  assert.equal((await f.execute(recorded)).status, 200);

  const replacement = RecoveryKey.generate();
  t.after(() => replacement.destroy());
  const newWallet = Keypair.generate().publicKey.toBase58();
  const plan = await f.service.prepareRecovery({
    policy: f.sender.policy, newWallet,
    publicKey: Buffer.from(replacement.publicKey).toString("base64"),
  });
  await f.service.completePlan("recover", plan.id, signed(f.sender.key, plan.message));
  const challenge = await f.service.challenge(f.sender.policy);
  const current = await f.service.login(challenge.id, signed(replacement, challenge.message));
  assert.equal((await f.status(recorded.id)).status, 401);
  assert.equal((await f.execute(unconsumed)).status, 401);
  assert.equal((await f.recent(f.sender.token)).status, 401);
  const recent = await f.recent(current.token);
  assert.deepEqual(recent, {
    status: 200,
    body: {
      policy: f.sender.policy, wallet: newWallet, epoch: "1",
      approvals: [recorded, unconsumed].map(({ id, action, to, expiresAt }) => ({
        id, type: action, recipient: to, amountAtoms: "100", mint: SOL_ASSET, expiresAt,
      })).sort((a, b) => b.expiresAt.localeCompare(a.expiresAt) || b.id.localeCompare(a.id)),
    },
  });
  const after = await f.status(recorded.id, current.token);
  assert.equal(after.status, 200);
  assert.equal(after.body.state, "recorded");
  assert.equal(after.body.wallet, newWallet);
  assert.equal(after.body.epoch, "1");
  assert.deepEqual(await f.status(unconsumed.id, current.token), {
    status: 200,
    body: { id: unconsumed.id, policy: f.sender.policy, wallet: newWallet, epoch: "1", state: "revoked" },
  });
  const invalid = await f.post("/execute", { id: unconsumed.id, signature: unconsumed.signature }, current.token);
  assert.equal(invalid.status, 401);
  assert.equal(invalid.body.code, "invalid_signature");
});

test("the additive expiry migration preserves existing approvals and recorded transfers", async (t) => {
  const f = await serviceFixture([1, 2, 3, 4]);
  t.after(() => f.close());
  const sender = await f.enroll();
  const recipient = await f.enroll();
  t.after(() => {
    sender.key.destroy();
    recipient.key.destroy();
  });
  await f.credit(sender.policy);
  assert.equal(f.service.configuration().paymentStatusVersion, undefined);
  assert.equal(f.service.configuration().paymentHistoryVersion, undefined);

  const command = {
    action: "send" as const, recipient: recipient.policy, asset: SOL_ASSET, amountAtoms: "100",
  };
  const prior = await f.service.prepareIntent(sender.token, command);
  const open = await f.service.prepareIntent(sender.token, command);
  await f.db.atomic(async (tx) => {
    await f.service.ledger.transfer({
      id: prior.id, mint: SOL_ASSET, owner: sender.policy, recipient: recipient.policy, amount: "100",
    }, tx);
    await tx.query("UPDATE quantum_intents SET consumed_at=now(),operation_id=$2 WHERE id=$1", [prior.id, prior.id]);
  });

  const connectionString = f.db.pool.options.connectionString;
  assert.ok(connectionString);
  const upgraded = new Database(connectionString, f.db.schema, QUANTUM_SCHEMA_VERSIONS);
  t.after(() => upgraded.close());
  await upgraded.migrate();
  await upgraded.migrate();
  const service = new QuantumService(upgraded, f.rail, f.service.domain, f.service.assets, "localnet");
  const recorded = await service.paymentStatus(sender.token, prior.id);
  assert.equal(recorded.state, "recorded");
  assert.equal(service.configuration().paymentStatusVersion, 1);
  assert.equal((await service.paymentStatus(sender.token, open.id)).state, "open");
  assert.deepEqual(await service.ledger.balance(sender.policy, SOL_ASSET), { privateAtoms: "900", reservedAtoms: "0" });
  const replay = await service.executeIntent(sender.token, prior.id, signed(sender.key, prior.message));
  assert.equal(replay.operation.id, prior.id);
  assert.deepEqual(await service.ledger.balance(sender.policy, SOL_ASSET), { privateAtoms: "900", reservedAtoms: "0" });
});
