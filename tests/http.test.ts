import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createApplication } from "../src/server.js";
import { Intents } from "../src/intents.js";
import { VaultClient } from "../src/vault.js";
import { Connection, Keypair } from "@solana/web3.js";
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
  const publicSlot = { jsonrpc: "2.0", id: 1, method: "getSlot" };
  const expectedSlot = { status: 200, body: { jsonrpc: "2.0", id: 1, result: slot } };
  assert.deepEqual(await request("/rpc", publicSlot), expectedSlot);
  assert.equal((await request("/v1/zer0/balances?owner=" + owner)).status, 401);
  const c = (await request("/auth/wallet-login/challenge", { pubkey: owner }))
    .body;
  const login = (
    await request("/auth/wallet-login/verify", {
      pubkey: owner,
      nonce: c.nonce,
      signature: signed(f.alice, c.message),
    })
  ).body;
  assert.equal(
    (await request("/auth/wallets", undefined, login.token)).body[0].pubkey,
    owner,
  );
  assert.equal(
    (
      await request(
        "/v1/zer0/balances?owner=" + recipient,
        undefined,
        login.token,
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
        login.token,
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
      login.token,
    )
  ).body;
  const execution = await request(
    "/v2/intents/execute",
    { id: intent.id, signature: signed(f.alice, intent.message) },
    login.token,
  );
  assert.equal(execution.status, 200);
  assert.equal(execution.body.operation.status, "confirmed");
  assert.deepEqual(await request("/rpc", publicSlot), expectedSlot);
  assert.ok(readSlot.mock.calls.length > 0);
  for (const call of readSlot.mock.calls) assert.deepEqual(call.arguments, ["finalized"]);
  assert.equal(
    (await request("/v1/zer0/balances?owner=" + owner, undefined, login.token))
      .body.privateAtoms,
    "70",
  );
  const noCredit = await request(
    "/v2/deposits/credit",
    { owner, amountAtoms: "999999999" },
    login.token,
  );
  assert.equal(noCredit.status, 404);
});
