import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Keypair } from "@solana/web3.js";
import { Database } from "../src/database.js";
import { QuantumService } from "../src/quantum/service.js";
import { createQuantumApplication } from "../src/quantum/server.js";
import { QuantumWorker } from "../src/quantum/worker.js";
import { QuantumClient, type QuantumTransport } from "../src/quantum/client.js";
import { RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { quantumFixture } from "./quantum-fixture.js";
import { signed } from "./support.js";

test(
  "browser client, HTTP, database and compiled vault recover funds after the fresh wallet confirms control",
  { timeout: 180000 },
  async (t) => {
    const f = await quantumFixture(),
      schema = `test_pq_browser_${randomBytes(6).toString("hex")}`;
    const db = new Database(
      "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate",
      schema,
      [1, 2, 3, 21],
    );
    await db.migrate();
    t.after(async () => {
      await db.pool.query(`DROP SCHEMA ${schema} CASCADE`);
      await db.close();
      f.user.destroy();
      f.operator.destroy();
    });
    const service = new QuantumService(
      db,
      f.vault,
      f.domain,
      [{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }],
      "localnet",
    );
    await service.initialize();
    const server = createQuantumApplication(service, "http://localhost:3000");
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    t.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let token: string | undefined;
    const transport: QuantumTransport = async <T>(
      path: string,
      body?: unknown,
    ) => {
      assert.doesNotMatch(
        JSON.stringify(body ?? {}),
        /zer0-pq-v1:/,
        "Recovery material must never reach the API",
      );
      const response = await fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Origin: "http://localhost:3000",
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = (await response.json()) as Record<string, unknown>;
      if (!response.ok) throw new Error(`${response.status}: ${data.error}`);
      if (path === "/v3/auth/verify") {
        token = data.token as string;
        delete data.token;
      }
      if (path === "/v3/recovery/complete") token = undefined;
      return data as T;
    };
    let key = RecoveryKey.generate();
    const next = RecoveryKey.generate();
    t.after(() => {
      key.destroy();
      next.destroy();
    });
    const client = new QuantumClient(service.configuration(), transport);
    const enrolled = await client.enroll(key, f.payer.publicKey.toBase58());
    const offlineBackup = key.export();
    key.destroy();
    key = RecoveryKey.import(offlineBackup);
    await client.signIn(key, enrolled.policy);
    const oldToken = token;
    const deposit = await client.deposit(SOL_ASSET, "10000000", {
      address: () => f.payer.publicKey.toBase58(),
      async signTransaction(tx) {
        tx.sign(f.payer);
        return tx;
      },
    });
    await transport("/v3/deposits/observe", { receipt: deposit.receipt });
    assert.equal(
      (await client.account()).balances[0]!.availableAtoms,
      "10000000",
    );
    const replacement = Keypair.generate();
    const destination = replacement.publicKey;
    await assert.rejects(
      client.recover(key, enrolled.policy, enrolled.wallet, next, { requireNewWallet: true }),
      /Choose a different Solana wallet/,
    );
    assert.equal((await client.account()).wallet, enrolled.wallet);
    await client.recover(key, enrolled.policy, destination.toBase58(), next, {
      destinationSigner: {
        address: () => destination.toBase58(),
        async signMessage(message) {
          return Buffer.from(signed(replacement, Buffer.from(message).toString("utf8")), "base64");
        },
      },
    });
    assert.equal(
      (
        await fetch(base + "/v3/account", {
          headers: { Authorization: `Bearer ${oldToken}` },
        })
      ).status,
      401,
    );
    await assert.rejects(client.signIn(key, enrolled.policy), /401/);
    await client.signIn(next, enrolled.policy);
    assert.equal((await client.account()).wallet, destination.toBase58());
    await client.payment(
      next,
      "withdraw",
      destination.toBase58(),
      SOL_ASSET,
      "1000000",
    );
    const worker = new QuantumWorker(service, {
      publicKey: f.operator.publicKey,
      async sign(m) {
        return f.operator.sign(m);
      },
    });
    await worker.tick();
    const account = await client.account();
    assert.equal(account.balances[0]!.availableAtoms, "9000000");
    assert.equal(account.balances[0]!.reservedAtoms, "0");
    assert.equal(
      (await f.connection.getAccountInfo(destination))?.lamports,
      1000000,
    );
  },
);
