import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";

const cli = fileURLToPath(new URL("../src/quantum/resume-migration-cli.js", import.meta.url));
const receipt = new PublicKey(Buffer.alloc(32, 13)).toBase58();
const schema = "qubit_source_rehearsal_cli_fixture";
const args = ["--schema", schema, "--receipt", receipt];

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, ...argv], { env, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

test("migration recovery help runs without database or RPC settings", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--schema .*--receipt/);
  assert.match(result.stdout, /not_found/);
  assert.match(result.stdout, /MIGRATION_WITNESS_RPC_URL/);
  assert.match(result.stdout, /--fenced-receiver/);
  assert.equal(result.stderr, "");
});

test("migration recovery CLI rejects invalid or repeated options before connecting", () => {
  for (const [argv, message] of [
    [["--schema", "serving", "--receipt", receipt], /dedicated source rehearsal schema/],
    [["--schema", schema, "--receipt", "invalid:receipt"], /canonical migration receipt address/],
    [[...args, "--min-context-slot", "9007199254740992"], /safe integer/],
    [[...args, "--receipt", receipt], /each recovery option once/],
    [[...args, "--pinned-receiver", "--fenced-receiver"], /Choose either --pinned-receiver or --fenced-receiver/],
    [[...args, "--token=private-argument"], /documented migration recovery options/],
  ] as const) {
    const result = run([...argv]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /private-argument/);
  }
});

test("fenced source recovery needs a TCP source and a witness", () => {
  const argv = [...args, "--fenced-receiver"];
  for (const [source, message] of [
    ["postgresql:///rehearsal", /Set DATABASE_URL to the authoritative source PostgreSQL TCP connection/],
    ["postgresql://fixture:local-only@127.0.0.1:1/rehearsal", /Set MIGRATION_WITNESS_RPC_URL for a fenced receiving ledger/],
  ] as const) {
    const result = run(argv, { DATABASE_URL: source, MIGRATION_RPC_URL: "https://localhost/primary" });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
  }
});

test("invalid operator configuration does not disclose endpoint credentials", () => {
  const badDb = run(args, { DATABASE_URL: "https://operator:private-db-password@127.0.0.1/rehearsal" });
  assert.equal(badDb.status, 2);
  assert.match(badDb.stderr, /Set DATABASE_URL/);
  assert.doesNotMatch(badDb.stderr, /private-db-password/);
  const badRpc = run(args, {
    DATABASE_URL: "postgresql://fixture:local-only@127.0.0.1:1/rehearsal",
    MIGRATION_RPC_URL: "https://operator:private-rpc-password@localhost/",
  });
  assert.equal(badRpc.status, 2);
  assert.match(badRpc.stderr, /Set MIGRATION_RPC_URL/);
  assert.doesNotMatch(badRpc.stderr, /private-rpc-password/);
  assert.equal(badRpc.stdout, "");
});

test("migration witness configuration requires a distinct valid RPC origin", () => {
  const common = {
    DATABASE_URL: "postgresql://fixture:local-only@127.0.0.1:1/rehearsal",
    MIGRATION_RPC_URL: "https://localhost:443/primary?token=private-primary-token",
  };
  const sameOrigin = run(args, {
    ...common, MIGRATION_WITNESS_RPC_URL: "https://localhost/witness?token=private-witness-token",
  });
  assert.equal(sameOrigin.status, 2);
  assert.equal(sameOrigin.stdout, "");
  assert.match(sameOrigin.stderr, /distinct primary and witness RPC origins/);
  assert.doesNotMatch(sameOrigin.stderr, /private-primary-token|private-witness-token/);

  for (const endpoint of ["", "https://operator:private-witness-password@localhost:444/"]) {
    const invalid = run(args, { ...common, MIGRATION_WITNESS_RPC_URL: endpoint });
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /Set MIGRATION_WITNESS_RPC_URL/);
    assert.doesNotMatch(invalid.stderr, /private-witness-password/);
  }
});
