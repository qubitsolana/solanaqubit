import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Keypair } from "@solana/web3.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { createQuantumApplication } from "../src/quantum/server.js";
import { serviceFixture } from "./quantum-service-support.js";

async function quantumHttpFixture(t: TestContext) {
  const f = await serviceFixture();
  t.after(() => f.close());
  const server = createQuantumApplication(f.service, "http://localhost:3000");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async (
    path: string,
    data?: unknown,
    token?: string,
    origin = "http://localhost:3000",
  ) => {
    const response = await fetch(base + path, {
      method: data === undefined ? "GET" : "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    return { status: response.status, body: (await response.json()) as any };
  };
  return { f, request };
}

test("quantum HTTP accepts only separate-key authorization and isolates account data", async (t) => {
  const { f, request } = await quantumHttpFixture(t);
  const account = await f.enroll();
  t.after(() => account.key.destroy());
  assert.equal((await request("/v3/config")).body.algorithm, "ML-DSA-44");
  assert.equal(
    (
      await request(
        "/v3/config",
        undefined,
        undefined,
        "https://attacker.invalid",
      )
    ).status,
    403,
  );
  assert.equal((await request("/v3/account")).status, 401);
  assert.equal(
    (await request("/v3/account", undefined, "legacy-wallet-token")).status,
    401,
  );
  const challenge = (
    await request("/v3/auth/challenge", { policy: account.policy })
  ).body;
  assert.equal(
    (
      await request("/v3/auth/verify", {
        id: challenge.id,
        signature: Buffer.alloc(64).toString("base64"),
      })
    ).status,
    400,
  );
  const login = await request("/v3/auth/verify", {
    id: challenge.id,
    signature: Buffer.from(
      account.key.sign(Buffer.from(challenge.message, "base64")),
    ).toString("base64"),
  });
  assert.equal(login.status, 200);
  assert.equal(
    (await request("/v3/account", undefined, login.body.token)).body.policy,
    account.policy,
  );
  assert.equal(
    (await request("/v3/auth/logout", {}, login.body.token)).status,
    200,
  );
  assert.equal(
    (await request("/v3/account", undefined, login.body.token)).status,
    401,
  );
});

test("quantum HTTP verifies a different linked wallet only when requested", async (t) => {
  const { f, request } = await quantumHttpFixture(t);
  const account = await f.enroll();
  const rotationKey = RecoveryKey.generate();
  const replacementKey = RecoveryKey.generate();
  t.after(() => {
    account.key.destroy();
    rotationKey.destroy();
    replacementKey.destroy();
  });
  const linked = {
    policy: account.policy,
    newWallet: account.wallet,
    publicKey: Buffer.from(rotationKey.publicKey).toString("base64"),
  };
  const planCount = async () =>
    Number((await f.db.pool.query(
      "SELECT count(*) FROM quantum_plans WHERE kind='recover'",
    )).rows[0].count);
  const prepare = (data: unknown) => request("/v3/recovery/prepare", data);
  const complete = (plan: { id: string; message: string }, key: RecoveryKey) =>
    request("/v3/recovery/complete", {
      id: plan.id,
      signature: Buffer.from(key.sign(Buffer.from(plan.message, "base64"))).toString("base64"),
    });
  const rejected = await prepare({ ...linked, requireNewWallet: true });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.code, "same_recovery_wallet");
  assert.doesNotMatch(JSON.stringify(rejected.body), new RegExp(account.wallet));
  for (const requireNewWallet of ["true", null, 1]) {
    const invalid = await prepare({ ...linked, requireNewWallet });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, "invalid_recovery_mode");
  }
  assert.equal(await planCount(), 0);

  const legacy = await prepare(linked);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.command.destination, account.wallet);
  assert.equal(legacy.body.command.epoch, "0");
  assert.equal("newWalletVerified" in legacy.body, false);
  const rotated = await complete(legacy.body, account.key);
  assert.equal(rotated.status, 200);
  assert.equal(rotated.body.wallet, account.wallet);
  assert.equal(rotated.body.epoch, "1");
  assert.equal(await planCount(), 1);

  const explicitLegacy = await prepare({ ...linked, requireNewWallet: false });
  assert.equal(explicitLegacy.status, 200);
  assert.equal("newWalletVerified" in explicitLegacy.body, false);
  const newWallet = Keypair.generate().publicKey.toBase58();
  const moved = await prepare({
    policy: account.policy,
    newWallet,
    publicKey: Buffer.from(replacementKey.publicKey).toString("base64"),
    requireNewWallet: true,
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.newWalletVerified, true);
  assert.equal(moved.body.command.destination, newWallet);
  assert.equal(moved.body.command.epoch, "1");
  assert.doesNotMatch(JSON.stringify(moved.body), new RegExp(account.wallet));
  const result = await complete(moved.body, rotationKey);
  assert.equal(result.status, 200);
  assert.equal(result.body.wallet, newWallet);
  assert.equal(result.body.epoch, "2");
});
