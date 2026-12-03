import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createQuantumApplication } from "../src/quantum/server.js";
import { serviceFixture } from "./quantum-service-support.js";

test("quantum HTTP accepts only separate-key authorization and isolates account data", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const account = await f.enroll();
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
  account.key.destroy();
});
