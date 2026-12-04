import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApplication } from "../src/server.js";
import { Intents } from "../src/intents.js";
import { VaultClient, encode58 } from "../src/vault.js";
import { Connection, Keypair, Transaction } from "@solana/web3.js";
import { fixture, signed } from "./support.js";

test("HTTP wallet flow preserves ownership boundaries and ignores fabricated activity", async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  const owner = f.alice.publicKey.toBase58(),
    recipient = f.bob.publicKey.toBase58();
  const vault = new VaultClient(
    new Connection("http://127.0.0.1:18991"),
    Keypair.generate().publicKey.toBase58(),
    Keypair.generate().publicKey.toBase58(),
  );
  const slot = 424_242;
  const readSlot = t.mock.method(vault.connection, "getSlot", async () => slot);
  const intents = new Intents(f.db, f.ledger, "localhost:4400", "localnet", {
    async assertDestination() {},
  });
  const server = createApplication({
    db: f.db,
    ledger: f.ledger,
    auth: f.auth,
    intents,
    vault,
    mint: f.mint,
    symbol: "TEST",
    decimals: 6,
    network: "localnet",
    origin: "http://localhost:3000",
    feeAtoms: "0",
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  async function request(
    path: string,
    data?: unknown,
    token?: string,
    origin?: string,
  ) {
    const res = await fetch(base + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  }
  async function signIn(key: Keypair) {
    const pubkey = key.publicKey.toBase58();
    const challenge = await request("/auth/wallet-login/challenge", { pubkey });
    assert.equal(challenge.status, 200);
    const { status, body } = await request("/auth/wallet-login/verify", {
      pubkey,
      nonce: challenge.body.nonce,
      signature: signed(key, challenge.body.message),
    });
    assert.equal(status, 200);
    return body.token as string;
  }
  const publicSlot = { jsonrpc: "2.0", id: 1, method: "getSlot" };
  const expectedSlot = { status: 200, body: { jsonrpc: "2.0", id: 1, result: slot } };
  assert.deepEqual(await request("/rpc", publicSlot), expectedSlot);
  assert.equal((await request("/v1/zer0/balances?owner=" + owner)).status, 401);
  const payerToken = await signIn(f.alice);
  assert.equal(
    (await request("/auth/wallets", undefined, payerToken)).body[0].pubkey,
    owner,
  );
  assert.equal(
    (
      await request(
        "/v1/zer0/balances?owner=" + recipient,
        undefined,
        payerToken,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/v1/zer0/config",
        undefined,
        undefined,
        "https://attacker.invalid",
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/v1/zer0/operations",
        { owner, signature: "fake-deposit" },
        payerToken,
      )
    ).status,
    404,
  );
  assert.equal((await f.ledger.balance(owner, f.mint)).privateAtoms, "0");
  await f.ledger.deposit(
    {
      id: "deposit:http",
      owner,
      recipient: owner,
      mint: f.mint,
      amount: "100",
    },
    "receipt-http",
  );
  const intent = (
    await request(
      "/v2/intents",
      { action: "send", recipient, mint: f.mint, amountAtoms: "30" },
      payerToken,
    )
  ).body;
  const execution = await request(
    "/v2/intents/execute",
    { id: intent.id, signature: signed(f.alice, intent.message) },
    payerToken,
  );
  assert.equal(execution.status, 200);
  assert.equal(execution.body.operation.status, "confirmed");
  assert.deepEqual(await request("/rpc", publicSlot), expectedSlot);
  assert.ok(readSlot.mock.calls.length > 0);
  for (const call of readSlot.mock.calls) assert.deepEqual(call.arguments, ["finalized"]);
  assert.equal(
    (await request("/v1/zer0/balances?owner=" + owner, undefined, payerToken))
      .body.privateAtoms,
    "70",
  );
  const noCredit = await request(
    "/v2/deposits/credit",
    { owner, amountAtoms: "999999999" },
    payerToken,
  );
  assert.equal(noCredit.status, 404);

  await t.test("payouts are payer-only and internal sends are shared in activity", async () => {
    const recipientToken = await signIn(f.bob);
    const payout = await request(
      "/v2/intents",
      { action: "withdraw", recipient, mint: f.mint, amountAtoms: "20" },
      payerToken,
    );
    assert.equal(payout.status, 200);
    const pending = await request(
      "/v2/intents/execute",
      { id: payout.body.id, signature: signed(f.alice, payout.body.message) },
      payerToken,
    );
    assert.equal(pending.status, 200);
    const operation = pending.body.operation;
    assert.equal(operation.status, "pending");
    assert.deepEqual(await f.ledger.balance(owner, f.mint), {
      privateAtoms: "50",
      reservedAtoms: "20",
    });

    const activityPath = "/v1/zer0/operations";
    const destinationLookup = { owner: recipient, signature: operation.id };
    const internalSend = execution.body.operation;
    const recipientActivity = {
      status: 200,
      body: { operations: [internalSend] },
    };
    assert.deepEqual(
      await request(activityPath, undefined, recipientToken),
      recipientActivity,
    );
    assert.equal(
      (await request(activityPath, destinationLookup, recipientToken)).status,
      404,
    );
    assert.deepEqual(
      await request(activityPath, { owner, signature: operation.id }, payerToken),
      { status: 200, body: { operation } },
    );

    const released = await f.ledger.settle(
      operation.id,
      "fixture-payout-signature",
    );
    assert.equal(released.status, "released");
    assert.deepEqual(
      await request(activityPath, undefined, recipientToken),
      recipientActivity,
    );
    assert.equal(
      (await request(activityPath, destinationLookup, recipientToken)).status,
      404,
    );
    assert.deepEqual(
      await request(
        activityPath,
        { owner: recipient, signature: internalSend.id },
        recipientToken,
      ),
      { status: 200, body: { operation: internalSend } },
    );
    const payerActivity = await request(activityPath, undefined, payerToken);
    assert.equal(payerActivity.status, 200);
    assert.ok(
      payerActivity.body.operations.some((row: { id: string }) => row.id === internalSend.id),
    );
    assert.deepEqual(
      payerActivity.body.operations.find((row: { id: string }) => row.id === released.id),
      released,
    );
  });

  function signDeposit(nonce: Buffer) {
    const transaction = new Transaction({
      feePayer: f.alice.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
    }).add(vault.depositInstruction(owner, f.mint, "5", nonce));
    transaction.sign(f.alice);
    return transaction.serialize().toString("base64");
  }

  await t.test("deposit submission replays the recorded transaction and rejects a replacement wire", async (t) => {
    const broadcast = t.mock.method(vault, "broadcast", async (wire: string) =>
      encode58(Transaction.from(Buffer.from(wire, "base64")).signature!),
    );
    const nonce = Buffer.alloc(32, 1);
    const transaction = signDeposit(nonce);
    const admission = await request(
      "/v2/deposits/submit",
      { transaction },
      payerToken,
    );
    assert.equal(admission.status, 200);
    assert.deepEqual(
      await request("/v2/deposits/submit", { transaction }, payerToken),
      admission,
    );
    await f.db.pool.query(
      "UPDATE pending_deposits SET state='expired' WHERE receipt=$1",
      [admission.body.receipt],
    );
    const replacement = await request(
      "/v2/deposits/submit",
      { transaction: signDeposit(nonce) },
      payerToken,
    );
    assert.equal(replacement.status, 409);
    assert.equal(replacement.body.code, "deposit_conflict");
    assert.equal(broadcast.mock.callCount(), 2);
    const recorded = await f.db.pool.query(
      "SELECT state,signature FROM pending_deposits WHERE receipt=$1",
      [admission.body.receipt],
    );
    assert.deepEqual(recorded.rows[0], {
      state: "expired",
      signature: admission.body.signature,
    });
  });

  await t.test("deposit admission cannot pass a freeze that commits after HTTP approval", async (t) => {
    const nonce = Buffer.alloc(32, 2);
    const transaction = signDeposit(nonce);
    const receipt = vault.depositAddress(owner, nonce).toBase58();
    let reachedValidation!: () => void;
    const validating = new Promise<void>((resolve) => {
      reachedValidation = resolve;
    });
    const originalInstruction = vault.depositInstruction.bind(vault);
    t.mock.method(
      vault,
      "depositInstruction",
      (...args: Parameters<typeof originalInstruction>) => {
        reachedValidation();
        return originalInstruction(...args);
      },
    );
    const broadcast = t.mock.method(vault, "broadcast", async (wire: string) =>
      encode58(Transaction.from(Buffer.from(wire, "base64")).signature!),
    );
    const freezer = await f.db.pool.connect();
    let submitted: ReturnType<typeof request> | undefined;
    try {
      await freezer.query("BEGIN");
      await freezer.query("UPDATE deployment_state SET mode='frozen'");
      submitted = request("/v2/deposits/submit", { transaction }, payerToken);
      await Promise.race([
        validating,
        submitted.then(() => assert.fail("The deposit did not reach validation")),
      ]);
      await freezer.query("COMMIT");
    } catch (error) {
      await freezer.query("ROLLBACK");
      throw error;
    } finally {
      freezer.release();
    }
    const result = await submitted;
    assert.equal(result.status, 503);
    assert.equal(result.body.code, "isolated");
    assert.equal(broadcast.mock.callCount(), 0);
    assert.equal(
      (
        await f.db.pool.query(
          "SELECT 1 FROM pending_deposits WHERE receipt=$1",
          [receipt],
        )
      ).rowCount,
      0,
    );
  });
});
