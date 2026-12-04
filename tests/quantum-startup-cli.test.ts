import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { Pool } from "pg";
import { keyFingerprint, RecoveryKey } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { signingProfileHash } from "../src/quantum/signer.js";
import { KEY_SPACE } from "../src/quantum/vault.js";
import { discriminator } from "../src/vault.js";

const cli = fileURLToPath(new URL("../src/quantum/cli.js", import.meta.url));
const hardenedRuntime = ["--jitless", "--disable-proto=throw"];
const databaseFixture = "postgresql://zer0_candidate:local-test-only@127.0.0.1:55439/zer0_candidate";

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ status: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [...hardenedRuntime, cli, ...argv], { env, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolve({ status: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
}

async function listen(t: TestContext, server: Server, path?: string) {
  const ready = once(server, "listening");
  if (path) server.listen(path);
  else server.listen(0, "127.0.0.1");
  await ready;
  t.after(() => closeServer(server));
}

async function closeServer(server: Server) {
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function fixture(t: TestContext, signerMatches = true) {
  const dir = await mkdtemp(join(tmpdir(), "qs-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, "s.sock");
  const tokenFile = join(dir, "token");
  const token = randomBytes(32).toString("hex");
  await writeFile(tokenFile, token, { mode: 0o600 });

  const program = Keypair.generate().publicKey;
  const administrator = Keypair.generate().publicKey;
  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), administrator.toBuffer()], program,
  );
  const domain = randomBytes(32);
  const recovery = RecoveryKey.generate();
  const publicKey = Buffer.from(recovery.publicKey);
  recovery.destroy();
  const fingerprint = Buffer.from(keyFingerprint(publicKey));
  const [operator] = PublicKey.findProgramAddressSync(
    [Buffer.from("operator-key"), config.toBuffer(), fingerprint], program,
  );
  const profile = {
    programId: program.toBase58(),
    configId: config.toBase58(),
    domain: domain.toString("base64"),
    assets: [SOL_ASSET],
  };
  const configData = Buffer.alloc(113);
  discriminator("account", "QuantumConfig").copy(configData);
  administrator.toBuffer().copy(configData, 8);
  operator.toBuffer().copy(configData, 40);
  domain.copy(configData, 72);
  configData[104] = bump;
  configData.writeBigUInt64LE(3n, 105);
  const operatorData = Buffer.alloc(KEY_SPACE);
  discriminator("account", "QuantumKey").copy(operatorData);
  administrator.toBuffer().copy(operatorData, 8);
  fingerprint.copy(operatorData, 40);
  operatorData.writeBigUInt64LE(1n, 72);
  publicKey.copy(operatorData, 80);
  const accounts = new Map([
    [config.toBase58(), configData],
    [operator.toBase58(), operatorData],
  ]);
  const rpcCalls: string[] = [];
  const rpc = createServer(async (req, res) => {
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const { id, method, params } = JSON.parse(Buffer.concat(body).toString());
    rpcCalls.push(method);
    const data = accounts.get(params?.[0]);
    let result: unknown;
    if (method === "getGenesisHash") {
      result = administrator.toBase58();
    } else if (method === "getAccountInfo" && data && params[1]?.commitment === "finalized") {
      result = { context: { slot: 123 }, value: {
        data: [data.toString("base64"), "base64"], executable: false,
        owner: program.toBase58(), lamports: 1, rentEpoch: 0,
      } };
    } else if (method === "getMinimumBalanceForRentExemption") {
      result = 1_000;
    } else if (method === "getProgramAccounts" && params?.[0] === program.toBase58() && params[1]?.commitment === "finalized") {
      result = [];
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result === undefined
      ? { jsonrpc: "2.0", id, error: { code: -32601, message: "Unexpected fixture RPC request" } }
      : { jsonrpc: "2.0", id, result }));
  });
  await listen(t, rpc);
  const signerCalls: string[] = [];
  const signer = createServer((req, res) => {
    signerCalls.push(`${req.method} ${req.url}`);
    if (req.method !== "GET" || req.url !== "/v1/public-key" || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end();
      return;
    }
    res.end(JSON.stringify({
      algorithm: "ML-DSA-44",
      publicKey: publicKey.toString("base64"),
      fingerprint: fingerprint.toString("base64"),
      profileHash: signingProfileHash(signerMatches ? profile : {
        ...profile, domain: Buffer.alloc(32, 99).toString("base64"),
      }),
    }));
  });
  await listen(t, signer, socketPath);
  let databaseConnections = 0;
  const database = createTcpServer((socket) => {
    databaseConnections++;
    socket.destroy();
  });
  await listen(t, database);
  const databasePort = (database.address() as AddressInfo).port;
  const env = {
    ZER0_QUANTUM_ENABLED: "true",
    ZER0_QUANTUM_NETWORK: "localnet",
    ZER0_QUANTUM_SCHEMA: "zer0_quantum",
    ZER0_QUANTUM_RPC_URL: `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`,
    ZER0_QUANTUM_PROGRAM_ID: profile.programId,
    ZER0_QUANTUM_CONFIG_ID: profile.configId,
    ZER0_QUANTUM_DOMAIN: profile.domain,
    ZER0_QUANTUM_ASSETS: JSON.stringify([{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }]),
    ZER0_QUANTUM_SIGNER_SOCKET: socketPath,
    ZER0_QUANTUM_SIGNER_TOKEN_FILE: tokenFile,
    ZER0_QUANTUM_ENROLL_DAILY_BUDGET_LAMPORTS: "10000000",
    ZER0_QUANTUM_RECOVERY_DAILY_BUDGET_LAMPORTS: "10000000",
    ZER0_QUANTUM_FEE_RESERVE_LAMPORTS: "10000000",
    ZER0_QUANTUM_ORIGIN: "https://example.test",
    ZER0_QUANTUM_DATABASE_URL: `postgresql://test:test@127.0.0.1:${databasePort}/fixture`,
    ZER0_QUANTUM_PAYER_FILE: join(dir, "absent-payer.json"),
    ZER0_QUANTUM_PORT: String(databasePort),
  };
  return {
    env, signerCalls, rpcCalls, databaseConnections: () => databaseConnections,
    releasePort: () => closeServer(database),
  };
}

test("startup CLI help and invalid invocations require no runtime settings", async () => {
  const help = await run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--preflight/);
  for (const argv of [["--private-argument"], ["--preflight", "--help"], ["serve", "--preflight"]]) {
    const rejected = await run(argv);
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /usage/i);
    assert.doesNotMatch(rejected.stderr, /private-argument|disabled|missing configuration/i);
  }
});

test("startup preflight checks the chain and signer without opening the payer or database", async (t) => {
  const f = await fixture(t);
  const result = await run(["--preflight"], f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout.trim(), "Quantum startup preflight passed.");
  assert.ok(f.rpcCalls.includes("getGenesisHash"));
  assert.ok(f.rpcCalls.includes("getAccountInfo"));
  assert.ok(f.rpcCalls.includes("getMinimumBalanceForRentExemption"));
  assert.deepEqual(f.signerCalls, ["GET /v1/public-key"]);
  assert.equal(f.databaseConnections(), 0);
});

test("startup rejects a mismatched signer scope before touching the database or payer", async (t) => {
  const f = await fixture(t, false);
  for (const argv of [["--preflight"], ["serve"], []]) {
    const result = await run(argv, f.env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /signer identity or scope mismatch/i);
    assert.doesNotMatch(result.stderr, /absent-payer\.json|postgresql:\/\//);
  }
  assert.deepEqual(f.signerCalls, Array.from({ length: 3 }, () => "GET /v1/public-key"));
  assert.equal(f.databaseConnections(), 0);
});

test("startup migration reaches the database without opening the payer or signer", async (t) => {
  const f = await fixture(t);
  const result = await run(["--migrate"], f.env);
  assert.notEqual(result.status, 0);
  assert.equal(f.databaseConnections(), 1);
  assert.ok(f.rpcCalls.includes("getGenesisHash"));
  assert.ok(f.rpcCalls.includes("getAccountInfo"));
  assert.ok(f.rpcCalls.includes("getMinimumBalanceForRentExemption"));
  assert.deepEqual(f.signerCalls, []);
});

async function disposableDatabase(t: TestContext) {
  const url = new URL(process.env.TEST_DATABASE_URL ?? databaseFixture);
  if (!["postgresql:", "postgres:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost"].includes(url.hostname) || url.port !== "55439" ||
    url.pathname !== "/zer0_candidate" || url.username !== "zer0_candidate" || url.search || url.hash) {
    throw new Error("Startup tests require the isolated local candidate database owner.");
  }
  url.hostname = "127.0.0.1";
  const database = `test_quantum_startup_${randomBytes(8).toString("hex")}`;
  const admin = new Pool({ connectionString: url.toString(), connectionTimeoutMillis: 5_000 });
  let created = false;
  t.after(async () => {
    try {
      if (created) await admin.query(`DROP DATABASE ${database}`);
    } finally {
      await admin.end();
    }
  });
  await admin.query(`CREATE DATABASE ${database}`);
  created = true;
  url.pathname = `/${database}`;
  return url.toString();
}

test("startup migrates a fresh database and serves health until a clean shutdown", async (t) => {
  const database = await disposableDatabase(t);
  const f = await fixture(t);
  const env = { ...f.env, ZER0_QUANTUM_DATABASE_URL: database };
  const migrated = await run(["--migrate"], env);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.deepEqual(f.signerCalls, []);
  const db = new Pool({ connectionString: database, connectionTimeoutMillis: 5_000 });
  try {
    const { rows } = await db.query<{ version: number }>("SELECT version FROM zer0_quantum.schema_migrations ORDER BY version");
    assert.deepEqual(rows.map(({ version }) => version), [1, 2, 3, 4, 21]);
  } finally {
    await db.end();
  }

  const payer = Keypair.generate();
  await writeFile(env.ZER0_QUANTUM_PAYER_FILE, JSON.stringify(Array.from(payer.secretKey)), { mode: 0o600 });
  const blocked = await run(["serve"], env);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Quantum HTTP listener failed to start/);
  assert.ok(!f.rpcCalls.includes("getProgramAccounts"));
  assert.deepEqual(f.signerCalls, ["GET /v1/public-key"]);
  await f.releasePort();
  const child = spawn(process.execPath, [...hardenedRuntime, cli], { env, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
  try {
    const listening = (async () => {
      child.stdout.setEncoding("utf8");
      let output = "";
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        output += chunk;
        if (output.includes("listening")) return true;
      }
      return false;
    })();
    assert.equal(await Promise.race([listening, delay(10_000, false, { ref: false })]), true, stderr);
    const health = await fetch(`http://127.0.0.1:${env.ZER0_QUANTUM_PORT}/health`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    assert.deepEqual(f.signerCalls, ["GET /v1/public-key", "GET /v1/public-key"]);
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await Promise.race([closed, delay(5_000, null, { ref: false })]), [0, null], stderr);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
  }
});

test("protected history activation requires a durable, exact v21 precursor and leaves the default compatible", async (t) => {
  const connectionString = await disposableDatabase(t);
  const f = await fixture(t);
  const base = { ...f.env, ZER0_QUANTUM_DATABASE_URL: connectionString };
  const enabled = { ...base, ZER0_QUANTUM_DEPOSIT_HISTORY_ENABLED: "true" };
  const verify = { ZER0_QUANTUM_ENABLED: "true", ZER0_QUANTUM_SCHEMA: "zer0_quantum",
    ZER0_QUANTUM_DEPOSIT_HISTORY_ENABLED: "true", ZER0_QUANTUM_DATABASE_URL: connectionString };
  const db = new Pool({ connectionString, connectionTimeoutMillis: 5_000 });
  try {
    const schema = "zer0_quantum";
    const versions = async () => (await db.query<{ version: number }>(
      "SELECT version FROM zer0_quantum.schema_migrations ORDER BY version")).rows.map(({ version }) => version);
    const historyPresent = async () => (await db.query<{ present: boolean }>(
      "SELECT to_regclass('zer0_quantum.quantum_deposit_attempts') IS NOT NULL AS present")).rows[0]!.present;
    assert.notEqual((await run(["--migrate"], enabled)).status, 0);
    assert.equal((await db.query("SELECT to_regnamespace($1) AS schema", [schema])).rows[0]!.schema, null);
    assert.equal((await run(["--migrate"], base)).status, 0);
    assert.deepEqual(await versions(), [1, 2, 3, 4, 21]);
    assert.notEqual((await run(["--verify-deposit-history"], verify)).status, 0);
    assert.equal(await historyPresent(), false);

    const payer = Keypair.generate();
    await writeFile(base.ZER0_QUANTUM_PAYER_FILE, JSON.stringify(Array.from(payer.secretKey)), { mode: 0o600 });
    const premature = await run(["serve"], enabled);
    assert.notEqual(premature.status, 0);
    assert.match(premature.stderr, /Quantum deposit history verification failed/);
    assert.equal(await historyPresent(), false);

    const policy = Keypair.generate().publicKey.toBase58();
    await db.query(`INSERT INTO zer0_quantum.assets(mint,symbol,decimals,backing) VALUES($1,'SOL',9,42)`, [SOL_ASSET]);
    await db.query(`INSERT INTO zer0_quantum.balances(mint,owner,available) VALUES($1,$2,42)`, [SOL_ASSET, policy]);
    await db.query("INSERT INTO zer0_quantum.schema_migrations(version,checksum) VALUES(22,'fixture-unexpected')");
    assert.notEqual((await run(["--migrate"], enabled)).status, 0);
    assert.equal(await historyPresent(), false);
    await db.query("DELETE FROM zer0_quantum.schema_migrations WHERE version=22");

    const locker = await db.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT pg_advisory_xact_lock(hashtextextended('schema:zer0_quantum',0))");
      const start = Date.now();
      assert.notEqual((await run(["--migrate"], enabled)).status, 0);
      assert.ok(Date.now() - start < 7_000, "activation should use the bounded schema lock timeout");
      assert.deepEqual(await versions(), [1, 2, 3, 4, 21]);
      assert.equal(await historyPresent(), false);
      await locker.query("ROLLBACK");
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE zer0_quantum.quantum_accounts IN ROW EXCLUSIVE MODE");
      assert.notEqual((await run(["--migrate"], enabled)).status, 0);
      assert.deepEqual(await versions(), [1, 2, 3, 4, 21]);
      assert.equal(await historyPresent(), false);
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const migrated = await run(["--migrate"], enabled);
      assert.equal(migrated.status, 0, migrated.stderr);
    }
    assert.deepEqual(await versions(), [1, 2, 3, 4, 21, 23]);
    const rpcCount = f.rpcCalls.length;
    const signerCount = f.signerCalls.length;
    const installed = await run(["--verify-deposit-history"], verify);
    assert.equal(installed.status, 0, installed.stderr);
    assert.equal(installed.stdout.trim(), "Quantum deposit history schema verified.");
    assert.equal(f.rpcCalls.length, rpcCount);
    assert.equal(f.signerCalls.length, signerCount);

    async function rejectsDrift(change: string, restore: string) {
      await db.query(change);
      try {
        assert.notEqual((await run(["--verify-deposit-history"], verify)).status, 0, change);
      } finally {
        await db.query(restore);
      }
    }
    await rejectsDrift(
      "ALTER TABLE zer0_quantum.quantum_deposit_attempts ADD COLUMN extra_note text",
      "ALTER TABLE zer0_quantum.quantum_deposit_attempts DROP COLUMN extra_note",
    );
    await rejectsDrift(
      "ALTER TABLE zer0_quantum.quantum_deposit_attempts RENAME COLUMN message_hash TO altered_hash",
      "ALTER TABLE zer0_quantum.quantum_deposit_attempts RENAME COLUMN altered_hash TO message_hash",
    );
    await rejectsDrift(
      "ALTER TABLE zer0_quantum.quantum_deposit_attempts DISABLE TRIGGER immutable_quantum_deposit_attempts",
      "ALTER TABLE zer0_quantum.quantum_deposit_attempts ENABLE TRIGGER immutable_quantum_deposit_attempts",
    );
    await rejectsDrift(
      `DROP INDEX zer0_quantum.quantum_deposit_attempts_recent;
       CREATE INDEX quantum_deposit_attempts_recent ON zer0_quantum.quantum_deposit_attempts(policy,recorded_at,signature DESC)`,
      `DROP INDEX zer0_quantum.quantum_deposit_attempts_recent;
       CREATE INDEX quantum_deposit_attempts_recent ON zer0_quantum.quantum_deposit_attempts(policy,recorded_at DESC,signature DESC)`,
    );
    await rejectsDrift(
      `ALTER TABLE zer0_quantum.quantum_deposit_attempts DROP CONSTRAINT quantum_deposit_attempts_pkey,
         ADD CONSTRAINT quantum_deposit_attempts_pkey PRIMARY KEY (policy,signature)`,
      `ALTER TABLE zer0_quantum.quantum_deposit_attempts DROP CONSTRAINT quantum_deposit_attempts_pkey,
         ADD CONSTRAINT quantum_deposit_attempts_pkey PRIMARY KEY (signature)`,
    );
    await rejectsDrift(
      `ALTER TABLE zer0_quantum.quantum_deposit_attempts DROP CONSTRAINT quantum_deposit_attempts_policy_fkey,
         ADD CONSTRAINT quantum_deposit_attempts_policy_fkey FOREIGN KEY (payer) REFERENCES zer0_quantum.quantum_accounts(policy)`,
      `ALTER TABLE zer0_quantum.quantum_deposit_attempts DROP CONSTRAINT quantum_deposit_attempts_policy_fkey,
         ADD CONSTRAINT quantum_deposit_attempts_policy_fkey FOREIGN KEY (policy) REFERENCES zer0_quantum.quantum_accounts(policy)`,
    );
    await rejectsDrift(
      `CREATE OR REPLACE TRIGGER immutable_quantum_deposit_attempts BEFORE UPDATE ON zer0_quantum.quantum_deposit_attempts
         FOR EACH ROW EXECUTE FUNCTION zer0_quantum.reject_journal_mutation()`,
      `CREATE OR REPLACE TRIGGER immutable_quantum_deposit_attempts BEFORE UPDATE OR DELETE ON zer0_quantum.quantum_deposit_attempts
         FOR EACH ROW EXECUTE FUNCTION zer0_quantum.reject_journal_mutation()`,
    );
    const { rows: [{ checksum }] } = await db.query("SELECT checksum FROM zer0_quantum.schema_migrations WHERE version=23");
    await db.query("UPDATE zer0_quantum.schema_migrations SET checksum='fixture-changed' WHERE version=23");
    assert.notEqual((await run(["--verify-deposit-history"], verify)).status, 0);
    await db.query("UPDATE zer0_quantum.schema_migrations SET checksum=$1 WHERE version=23", [checksum]);

    await f.releasePort();
    for (const [env, expected] of [[enabled, 1], [base, undefined]] as const) {
      const child = spawn(process.execPath, [...hardenedRuntime, cli], { env, stdio: ["ignore", "pipe", "pipe"] });
      const closed = once(child, "close");
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (value: string) => { stderr += value; });
      try {
        const listening = (async () => {
          let output = "";
          for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
            output += chunk;
            if (output.includes("listening")) return true;
          }
          return false;
        })();
        assert.equal(await Promise.race([listening, delay(8_000, false, { ref: false })]), true, stderr);
        const response = await fetch(`http://127.0.0.1:${env.ZER0_QUANTUM_PORT}/v3/config`, { signal: AbortSignal.timeout(5_000) });
        assert.equal(response.status, 200);
        const config = await response.json();
        assert.equal(config.depositHistoryVersion, expected);
        assert.equal(config.depositStatusVersion, 1);
        assert.equal(child.kill("SIGTERM"), true);
        assert.deepEqual(await Promise.race([closed, delay(5_000, null, { ref: false })]), [0, null], stderr);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
      }
    }
    assert.deepEqual(await versions(), [1, 2, 3, 4, 21, 23]);
    assert.equal((await db.query("SELECT available FROM zer0_quantum.balances WHERE mint=$1 AND owner=$2", [SOL_ASSET, policy])).rows[0]!.available, "42");
  } finally {
    await db.end();
  }
});
