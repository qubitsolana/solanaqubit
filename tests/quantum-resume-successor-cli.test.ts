import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";

const cli = fileURLToPath(new URL("../src/quantum/resume-successor-cli.js", import.meta.url));
const receipt = new PublicKey(Buffer.alloc(32, 17)).toBase58();
const descriptor = {
  version: 1,
  suite: "ml-dsa-44",
  review: {
    domain: "ac".repeat(32),
    ownerKeyRecord: new PublicKey(Buffer.alloc(32, 18)).toBase58(),
    operatorKeyRecord: new PublicKey(Buffer.alloc(32, 19)).toBase58(),
    operatorFingerprint: "bf".repeat(32),
  },
};
const args = [
  "--source-schema", "qubit_source_rehearsal_cli_fixture",
  "--successor-schema", "qubit_successor_rehearsal_cli_fixture", "--receipt", receipt,
];

function reviewFile(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "qubit-successor-cli-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "private-fixture-path.json");
  writeFileSync(file, JSON.stringify(descriptor, null, 2));
  return file;
}

function run(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, ...argv], { env, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

test("successor recovery command help needs no database, review file or RPC", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /--source-schema .*--successor-schema .*--receipt .*--review-file/);
  assert.match(result.stdout, /--fenced-receiver/);
  assert.match(result.stdout, /--confirmed-rollback/);
  assert.match(result.stdout, /awaiting_source.*awaiting_successor.*credited/);
  assert.equal(result.stderr, "");
});

test("successor recovery rejects malformed or duplicate options before loading a review", () => {
  for (const [argv, message] of [
    [["--source-schema", "serving", ...args.slice(2)], /dedicated source rehearsal schema/],
    [[...args.slice(0, 3), "qubit_source_rehearsal_fixture", ...args.slice(4)], /dedicated successor rehearsal schema/],
    [[...args.slice(0, -1), "bad-address"], /canonical migration receipt address/],
    [args, /reviewed successor JSON file/],
    [[...args, "--review-file", "ignored", "--min-context-slot", "9007199254740992"], /safe integer/],
    [[...args, "--receipt", receipt], /each successor recovery option once/],
    [[...args, "--pinned-receiver", "--fenced-receiver"], /Choose either --pinned-receiver or --fenced-receiver/],
    [[...args, "--confirmed-rollback"], /Use --confirmed-rollback with --fenced-receiver/],
    [[...args, "--token=private-argument"], /documented successor recovery options/],
  ] as const) {
    const result = run([...argv]);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /private-argument/);
  }
});

test("fenced successor recovery requires a separate TCP receiver setting", (t) => {
  const argv = [...args, "--review-file", reviewFile(t), "--fenced-receiver"];
  const source = "postgresql://fixture:private-db-password@127.0.0.1:1/rehearsal";
  for (const successor of [undefined, "postgresql:///rehearsal", "https://u:private-receiver-password@localhost/"]) {
    const result = run(argv, {
      DATABASE_URL: source,
      ...(successor === undefined ? {} : { SUCCESSOR_DATABASE_URL: successor }),
    });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Set SUCCESSOR_DATABASE_URL to its reviewed PostgreSQL TCP connection/);
    assert.doesNotMatch(result.stderr, /private-(db|receiver)-password/);
  }
});

test("only a bounded review of public successor fields reaches configuration checks", (t) => {
  const file = reviewFile(t);
  const argv = [...args, "--review-file", file];
  assert.match(run(argv).stderr, /Set DATABASE_URL/);
  const recovery = {
    fromEpoch: "0", toEpoch: "1", activeOwnerKeyRecord: receipt, activeOwnerFingerprint: "35".repeat(32),
  };
  const slh = { ...descriptor, suite: "slh-dsa-sha2-128s" };
  for (const continuation of [
    { kind: "recovery", recovery },
    { kind: "rotation", rotation: { activeOperatorKeyRecord: receipt, activeOperatorFingerprint: "57".repeat(32), recovery } },
  ]) {
    writeFileSync(file, JSON.stringify({ ...slh, continuation }));
    assert.match(run(argv).stderr, /Set DATABASE_URL/);
  }
  for (const contents of [
    '{"private-secret-content":',
    JSON.stringify({ ...descriptor, privateSeed: "private-secret-content" }),
    JSON.stringify({ ...descriptor, review: { ...descriptor.review, domain: "ac".repeat(31) } }),
    JSON.stringify({ ...descriptor, continuation: { kind: "recovery", recovery } }),
    JSON.stringify({ ...slh, continuation: { kind: "recovery", recovery: { ...recovery, toEpoch: "18446744073709551616" } } }),
    JSON.stringify(descriptor).replace('"version":1', '"version":1,"version":1'),
    JSON.stringify(descriptor) + " ".repeat(8192),
  ]) {
    writeFileSync(file, contents);
    const result = run(argv);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /valid version 1 successor review JSON file/);
    assert.doesNotMatch(result.stderr, /private-fixture-path|private-secret-content/);
  }
});

test("successor recovery requires both RPC origins and sanitizes operator errors", (t) => {
  const argv = [...args, "--review-file", reviewFile(t)];
  const connection = "postgresql://fixture:private-db-password@127.0.0.1:1/rehearsal";
  const primary = "https://localhost:443/primary?token=private-primary-token";
  for (const [env, message] of [
    [{ DATABASE_URL: "https://u:private-db-password@localhost/" }, /Set DATABASE_URL/],
    [{ DATABASE_URL: connection }, /Set MIGRATION_RPC_URL/],
    [{ DATABASE_URL: connection, MIGRATION_RPC_URL: primary }, /Set MIGRATION_WITNESS_RPC_URL/],
    [{ DATABASE_URL: connection, MIGRATION_RPC_URL: primary, MIGRATION_WITNESS_RPC_URL: "http://test.invalid/private-witness-token" }, /Set MIGRATION_WITNESS_RPC_URL/],
    [{ DATABASE_URL: connection, MIGRATION_RPC_URL: primary, MIGRATION_WITNESS_RPC_URL: "https://localhost/witness?token=private-witness-token" }, /distinct primary and witness RPC origins/],
  ] as const) {
    const result = run(argv, env);
    assert.equal(result.status, 2);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stderr, /private-(db-password|primary-token|witness-token)/);
    assert.equal(result.stdout, "");
  }
});
