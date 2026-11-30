import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, realpath, writeFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request, createServer } from "node:http";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  RecoveryKey,
  verifyQuantum,
  keyFingerprint,
} from "../src/quantum/crypto.js";
import {
  quantumMessage,
  WITHDRAW,
  RECOVER,
  SOL_ASSET,
  type QuantumCommand,
} from "../src/quantum/messages.js";
import {
  RemoteQuantumSigner,
  startQuantumSigner,
  validateWithdrawalMessage,
  ReservedWithdrawalAuthorizer,
  PostgresReservationReader,
  type QuantumSigningProfile,
  signingProfileHash,
} from "../src/quantum/signer.js";
import { serviceFixture } from "./quantum-service-support.js";
import { loadCommand } from "../src/quantum/service.js";

async function environment() {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "zer0-signer-")));
  const socketPath = join(folder, "signer.sock"),
    tokenFile = join(folder, "signer.token"),
    clientToken = join(folder, "client.token");
  const token = randomBytes(32).toString("hex");
  await Promise.all([
    writeFile(tokenFile, token, { mode: 0o600 }),
    writeFile(clientToken, token, { mode: 0o600 }),
  ]);
  const profile: QuantumSigningProfile = {
    programId: Keypair.generate().publicKey.toBase58(),
    configId: Keypair.generate().publicKey.toBase58(),
    domain: randomBytes(32).toString("base64"),
    assets: [SOL_ASSET],
  };
  const policy = PublicKey.findProgramAddressSync(
    [randomBytes(32)],
    new PublicKey(profile.programId),
  )[0].toBase58();
  const command: QuantumCommand = {
    kind: WITHDRAW,
    policy,
    epoch: "2",
    nonce: randomBytes(32),
    asset: SOL_ASSET,
    amount: "1000",
    destination: Keypair.generate().publicKey.toBase58(),
    nextKey: SOL_ASSET,
    nextKeyHash: new Uint8Array(32),
    expiresAt: String(Math.floor(Date.now() / 1000) + 300),
  };
  const message = (c = command) =>
    quantumMessage(
      profile.programId,
      profile.configId,
      Buffer.from(profile.domain, "base64"),
      c,
    );
  return {
    folder,
    socketPath,
    tokenFile,
    clientToken,
    token,
    profile,
    command,
    message,
    async close() {
      await rm(folder, { recursive: true, force: true });
    },
  };
}
function unix(socketPath: string, token: string, data: unknown) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: "/v1/sign-withdrawal",
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () =>
          resolve({
            status: res.statusCode!,
            body: JSON.parse(Buffer.concat(chunks).toString()),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(data));
  });
}

test("remote quantum signer pins key and context, rotates scoped credentials, and never returns a private key", async (t) => {
  const e = await environment();
  t.after(() => e.close());
  const key = RecoveryKey.generate();
  let authorized = 0;
  const server = await startQuantumSigner({
    ...e,
    profile: e.profile,
    key,
    authorizer: {
      async authorize() {
        authorized++;
      },
    },
  });
  t.after(() => server.close());
  const client = await RemoteQuantumSigner.connect({
    socketPath: e.socketPath,
    tokenFile: e.clientToken,
    profile: e.profile,
    publicKey: key.publicKey,
  });
  const signature = await client.sign(e.message());
  assert(verifyQuantum(key.publicKey, e.message(), signature));
  assert.equal(authorized, 1);
  await assert.rejects(
    RemoteQuantumSigner.connect({
      socketPath: e.socketPath,
      tokenFile: e.clientToken,
      profile: e.profile,
      publicKey: RecoveryKey.generate().publicKey,
    }),
    /identity|scope/,
  );
  const invalid = await unix(e.socketPath, "a".repeat(64), {
    message: e.message().toString("base64"),
  });
  assert.equal(invalid.status, 401);
  assert.equal(authorized, 1);
  const response = await unix(e.socketPath, e.token, {
    message: e.message().toString("base64"),
  });
  assert(!JSON.stringify(response.body).includes("zer0-pq-v1:"));
  assert.equal(response.body.privateKey, undefined);
  const replacement = randomBytes(32).toString("hex");
  await writeFile(e.tokenFile, replacement, { mode: 0o600 });
  await assert.rejects(client.sign(e.message()), /refused/);
  await writeFile(e.clientToken, replacement, { mode: 0o600 });
  assert(
    verifyQuantum(key.publicKey, e.message(), await client.sign(e.message())),
  );
});

test("signer rejects recovery, wrong scope, malformed withdrawals and public secret files before signing", async (t) => {
  const e = await environment();
  t.after(() => e.close());
  const key = RecoveryKey.generate();
  let authorized = 0;
  const server = await startQuantumSigner({
    ...e,
    profile: e.profile,
    key,
    authorizer: {
      async authorize() {
        authorized++;
      },
    },
  });
  t.after(() => server.close());
  const invalid: QuantumCommand[] = [
    { ...e.command, kind: RECOVER },
    { ...e.command, amount: "0" },
    { ...e.command, asset: Keypair.generate().publicKey.toBase58() },
    { ...e.command, expiresAt: "1" },
    { ...e.command, expiresAt: String(Math.floor(Date.now() / 1000) + 901) },
    { ...e.command, nextKeyHash: randomBytes(32) },
  ];
  for (const command of invalid) {
    assert.throws(() =>
      validateWithdrawalMessage(e.message(command), e.profile),
    );
    const res = await unix(e.socketPath, e.token, {
      message: e.message(command).toString("base64"),
    });
    assert.equal(res.status, 403);
  }
  const wrongScope = e.message();
  wrongScope[64] = wrongScope[64]! ^ 1;
  assert.equal(
    (
      await unix(e.socketPath, e.token, {
        message: wrongScope.toString("base64"),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await unix(e.socketPath, e.token, {
        message: e.message().toString("base64"),
        secret: "not-accepted",
      })
    ).status,
    403,
  );
  assert.equal(authorized, 0);
  await chmod(e.clientToken, 0o644);
  await assert.rejects(
    RemoteQuantumSigner.connect({
      socketPath: e.socketPath,
      tokenFile: e.clientToken,
      profile: e.profile,
      publicKey: key.publicKey,
    }),
    /owner-only/,
  );
});

test("independent signer authorizer requires a reserved matching payout and current owner PQ approval", async (t) => {
  const f = await serviceFixture();
  t.after(() => f.close());
  const a = await f.enroll();
  t.after(() => a.key.destroy());
  await f.credit(a.policy);
  const plan = await f.service.prepareIntent(a.token, {
    action: "withdraw",
    recipient: a.wallet,
    asset: SOL_ASSET,
    amountAtoms: "100",
  });
  const signature = a.key.sign(Buffer.from(plan.message, "base64"));
  await f.service.executeIntent(
    a.token,
    plan.id,
    Buffer.from(signature).toString("base64"),
  );
  const reader = new PostgresReservationReader(
    "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate",
    f.db.schema,
  );
  t.after(() => reader.close());
  await assert.rejects(reader.verifyReadOnlyRole(), /read-only/);
  const profile = {
    programId: f.rail.program.toBase58(),
    configId: f.rail.config.toBase58(),
    domain: f.service.configuration().domain,
    assets: [SOL_ASSET],
  };
  const authorizer = new ReservedWithdrawalAuthorizer(profile, reader, f.rail);
  const command = loadCommand(plan.command),
    message = Buffer.from(plan.message, "base64");
  await authorizer.authorize(message, command, f.operator.publicKey);
  await f.db.pool.query("UPDATE operations SET amount='101' WHERE id=$1", [
    plan.id,
  ]);
  await assert.rejects(
    authorizer.authorize(message, command, f.operator.publicKey),
    /matching/,
  );
  await f.db.pool.query("UPDATE operations SET amount='100' WHERE id=$1", [
    plan.id,
  ]);
  const original = f.policies.get(a.policy)!;
  f.policies.set(a.policy, { ...original, epoch: "1" });
  await assert.rejects(
    authorizer.authorize(message, command, f.operator.publicKey),
    /stale/,
  );
  f.policies.set(a.policy, original);
  await f.db.pool.query(
    "UPDATE quantum_payouts SET owner_signature=$2 WHERE id=$1",
    [plan.id, Buffer.alloc(2420)],
  );
  await assert.rejects(
    authorizer.authorize(message, command, f.operator.publicKey),
    /invalid/,
  );
});

test("signer database connection rejects write grants and accepts a dedicated SELECT-only role", async (t) => {
  const f = await serviceFixture();
  const role = `pq_signer_${randomBytes(6).toString("hex")}`,
    password = randomBytes(20).toString("hex");
  await f.db.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  let reader: PostgresReservationReader | undefined;
  t.after(async () => {
    await reader?.close();
    await f.db.pool.query(`DROP OWNED BY ${role}`);
    await f.db.pool.query(`DROP ROLE ${role}`);
    await f.close();
  });
  await f.db.pool.query(`GRANT USAGE ON SCHEMA ${f.db.schema} TO ${role}`);
  for (const table of [
    "operations",
    "quantum_payouts",
    "payout_jobs",
    "balances",
  ])
    await f.db.pool.query(`GRANT SELECT ON ${table} TO ${role}`);
  reader = new PostgresReservationReader(
    `postgresql://${role}:${password}@127.0.0.1:55439/zer0_candidate`,
    f.db.schema,
  );
  await reader.verifyReadOnlyRole();
  await assert.rejects(
    reader.pool.query("UPDATE operations SET state='released'"),
  );
  await f.db.pool.query(`GRANT UPDATE ON operations TO ${role}`);
  await assert.rejects(reader.verifyReadOnlyRole(), /SELECT-only/);
});

test("remote client rejects a matching descriptor with a forged signature", async (t) => {
  const e = await environment();
  t.after(() => e.close());
  const key = RecoveryKey.generate();
  t.after(() => key.destroy());
  const descriptor = {
    algorithm: "ML-DSA-44",
    publicKey: Buffer.from(key.publicKey).toString("base64"),
    fingerprint: Buffer.from(keyFingerprint(key.publicKey)).toString("base64"),
    profileHash: signingProfileHash(e.profile),
  };
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.end(JSON.stringify(descriptor));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { message } = JSON.parse(Buffer.concat(chunks).toString());
    res.end(
      JSON.stringify({
        ...descriptor,
        messageHash: createHash("sha256")
          .update(Buffer.from(message, "base64"))
          .digest("hex"),
        signature: Buffer.alloc(2420).toString("base64"),
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(e.socketPath, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const client = await RemoteQuantumSigner.connect({
    socketPath: e.socketPath,
    tokenFile: e.clientToken,
    profile: e.profile,
    publicKey: key.publicKey,
  });
  await assert.rejects(client.sign(e.message()), /invalid signature/);
});
