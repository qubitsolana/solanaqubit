import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdtemp, realpath, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Keypair } from "@solana/web3.js";
import { RecoveryKey, verifyQuantum } from "../src/quantum/crypto.js";
import {
  sealQuantumOperator,
  unsealQuantumOperator,
} from "../src/quantum/signer-vault.js";
import { signingProfileHash } from "../src/quantum/signer.js";

test("Vault Transit storage keeps operator material sealed and binds the decrypted key to its profile", async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "zer0-seal-"))),
    tokenFile = join(directory, "vault.token"),
    file = join(directory, "operator.sealed.json");
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(tokenFile, "local-vault-fixture", { mode: 0o600 });
  const aes = randomBytes(32);
  let decryptions = 0;
  const server = createServer(async (req, res) => {
    if (req.headers["x-vault-token"] !== "local-vault-fixture") {
      res.writeHead(403);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url?.includes("/encrypt/")) {
      const nonce = randomBytes(12),
        cipher = createCipheriv("aes-256-gcm", aes, nonce),
        encrypted = Buffer.concat([
          cipher.update(Buffer.from(body.plaintext, "base64")),
          cipher.final(),
        ]);
      res.end(
        JSON.stringify({
          data: {
            ciphertext: `vault:v1:${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64")}`,
          },
        }),
      );
    } else {
      decryptions++;
      const wire = Buffer.from(body.ciphertext.split(":")[2], "base64"),
        decipher = createDecipheriv("aes-256-gcm", aes, wire.subarray(0, 12));
      decipher.setAuthTag(wire.subarray(12, 28));
      res.end(
        JSON.stringify({
          data: {
            plaintext: Buffer.concat([
              decipher.update(wire.subarray(28)),
              decipher.final(),
            ]).toString("base64"),
          },
        }),
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const transit = {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    keyName: "dedicated-zer0-test",
    tokenFile,
  };
  const key = RecoveryKey.generate();
  t.after(() => key.destroy());
  const profile = {
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    domain: randomBytes(32).toString("base64"),
    assets: [Keypair.generate().publicKey.toBase58()],
  };
  await sealQuantumOperator(key, file, profile, transit);
  const stored = await readFile(file, "utf8");
  assert(!stored.includes("zer0-pq-v1:"));
  assert(!stored.includes(key.export()));
  const loaded = await unsealQuantumOperator(file, profile, transit);
  t.after(() => loaded.destroy());
  const message = randomBytes(50);
  assert(verifyQuantum(key.publicKey, message, loaded.sign(message)));
  const restoredFile = join(directory, "restored-operator.sealed.json");
  await writeFile(restoredFile, stored, { flag: "wx", mode: 0o600 });
  const restored = await unsealQuantumOperator(restoredFile, profile, transit);
  assert.deepEqual(restored.publicKey, key.publicKey);
  assert(verifyQuantum(key.publicKey, message, restored.sign(message)));
  restored.destroy();
  await assert.rejects(
    sealQuantumOperator(key, file, profile, transit),
    /EEXIST/,
  );
  await assert.rejects(
    unsealQuantumOperator(
      file,
      { ...profile, domain: randomBytes(32).toString("base64") },
      transit,
    ),
    /profile/,
  );
  assert.equal(decryptions, 2);
  const anotherProfile = {
    ...profile,
    domain: randomBytes(32).toString("base64"),
  };
  const changedScope = JSON.parse(stored);
  changedScope.profileHash = signingProfileHash(anotherProfile);
  await writeFile(restoredFile, JSON.stringify(changedScope), { mode: 0o600 });
  await assert.rejects(
    unsealQuantumOperator(restoredFile, anotherProfile, transit),
    /different signing profile/,
  );
  const tampered = JSON.parse(stored);
  tampered.fingerprint = randomBytes(32).toString("base64");
  await writeFile(file, JSON.stringify(tampered), { mode: 0o600 });
  await assert.rejects(
    unsealQuantumOperator(file, profile, transit),
    /fingerprint/,
  );
});

test("native Vault transport rejects redirects, oversized and incomplete responses without exposing credentials", async (t) => {
  const directory = await realpath(
    await mkdtemp(join(tmpdir(), "zer0-transit-faults-")),
  );
  const tokenFile = join(directory, "vault.token");
  await writeFile(tokenFile, "test-only-never-expose-this-token", {
    mode: 0o600,
  });
  t.after(() => rm(directory, { recursive: true, force: true }));
  let redirectedRequests = 0;
  const sink = createServer((_req, res) => {
    redirectedRequests++;
    res.end();
  });
  await new Promise<void>((resolve) => sink.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => sink.close(() => resolve())));
  let behavior = "redirect";
  const server = createServer((_req, res) => {
    if (behavior === "redirect") {
      res.writeHead(307, {
        Location: `http://127.0.0.1:${(sink.address() as AddressInfo).port}/stolen`,
      });
      res.end();
    } else if (behavior === "oversize") {
      res.end("x".repeat(16385));
    } else if (behavior === "partial") {
      res.writeHead(200, { "Content-Length": 100 });
      res.flushHeaders();
      res.write('{"data":');
      setImmediate(() => res.destroy());
    } else if (behavior === "invalid") {
      res.end("test-only-never-expose-this-token invalid response");
    } else {
      res.writeHead(403);
      res.end("test-only-never-expose-this-token denied");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const options = {
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    keyName: "test",
    tokenFile,
  };
  const key = RecoveryKey.generate();
  t.after(() => key.destroy());
  const profile = {
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    domain: randomBytes(32).toString("base64"),
    assets: [Keypair.generate().publicKey.toBase58()],
  };
  for (const [mode, expected] of [
    ["redirect", /refused/],
    ["oversize", /exceeds/],
    ["partial", /interrupted|failed/],
    ["invalid", /invalid response/],
    ["denied", /refused/],
  ] as const) {
    behavior = mode;
    await assert.rejects(
      sealQuantumOperator(
        key,
        join(directory, `${mode}.json`),
        profile,
        options,
      ),
      (error: Error) => {
        assert.match(error.message, expected);
        assert.ok(!error.message.includes("never-expose-this-token"));
        assert.ok(!error.message.includes(options.address));
        return true;
      },
    );
  }
  assert.equal(redirectedRequests, 0);
});

test(
  "native Vault transport enforces a ten-second total deadline including the response body",
  { timeout: 15000 },
  async (t) => {
    const directory = await realpath(
      await mkdtemp(join(tmpdir(), "zer0-transit-timeout-")),
    );
    const tokenFile = join(directory, "vault.token");
    await writeFile(tokenFile, "test-only-timeout-token", { mode: 0o600 });
    t.after(() => rm(directory, { recursive: true, force: true }));
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.flushHeaders();
      res.write('{"data":');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    t.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const key = RecoveryKey.generate();
    t.after(() => key.destroy());
    const profile = {
      programId: Keypair.generate().publicKey.toBase58(),
      configId: Keypair.generate().publicKey.toBase58(),
      domain: randomBytes(32).toString("base64"),
      assets: [Keypair.generate().publicKey.toBase58()],
    };
    const started = Date.now();
    await assert.rejects(
      sealQuantumOperator(key, join(directory, "operator.json"), profile, {
        address: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        keyName: "test",
        tokenFile,
      }),
      /timed out/,
    );
    assert.ok(Date.now() - started >= 9900);
    assert.ok(Date.now() - started < 14000);
  },
);
