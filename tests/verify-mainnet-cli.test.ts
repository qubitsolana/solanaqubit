import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../src/network.js";
import {
  UPGRADEABLE_LOADER,
  type QuantumReleaseReport,
} from "../src/quantum/release-preflight.js";
import { KEY_SPACE } from "../src/quantum/vault.js";
import { discriminator } from "../src/vault.js";

const cli = new URL("../../scripts/verify-mainnet.mjs", import.meta.url);
const { verifyMainnetDeployment } = (await import(cli.href)) as {
  verifyMainnetDeployment(
    args: string[],
    env: Record<string, string>,
    connect: (endpoint: string) => unknown,
  ): Promise<QuantumReleaseReport & { artifactSource: string }>;
};

const environment = {
  QUBIT_RPC_PRIMARY_NAME: "Example A",
  QUBIT_RPC_PRIMARY_URL: "https://primary.example.test/private?key=secret-primary",
  QUBIT_RPC_SECONDARY_NAME: "Example B",
  QUBIT_RPC_SECONDARY_URL: "https://secondary.example.test/secret-secondary",
};

async function fixture(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "qubit-release-fixture-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const program = new PublicKey(Buffer.alloc(32, 1));
  const seed = Buffer.alloc(32, 2);
  const operator = new PublicKey(Buffer.alloc(32, 3));
  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), seed],
    program,
  );
  const [programData] = PublicKey.findProgramAddressSync(
    [program.toBuffer()],
    UPGRADEABLE_LOADER,
  );
  const domain = Buffer.alloc(32, 4);
  const publicKey = Buffer.alloc(1312, 5);
  const sha256 = (value: Buffer) => createHash("sha256").update(value).digest();
  const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4]);
  const manifest = {
    protocolVersion: 1,
    signatureSuite: "ml-dsa-44",
    programId: program.toBase58(),
    configId: config.toBase58(),
    domain: domain.toString("base64"),
    operatorKeyRecord: operator.toBase58(),
    operatorPublicKey: publicKey.toString("base64"),
    operatorEpoch: "0",
    binarySha256: sha256(elf).toString("hex"),
    binaryByteLength: elf.length,
  };
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2);
  programData.toBuffer().copy(programBytes, 4);
  const programDataBytes = Buffer.alloc(45 + elf.length + 16);
  programDataBytes.writeUInt32LE(3);
  elf.copy(programDataBytes, 45);
  const configBytes = Buffer.alloc(113);
  discriminator("account", "QuantumConfig").copy(configBytes);
  seed.copy(configBytes, 8);
  operator.toBuffer().copy(configBytes, 40);
  domain.copy(configBytes, 72);
  configBytes[104] = bump;
  const operatorBytes = Buffer.alloc(KEY_SPACE);
  discriminator("account", "QuantumKey").copy(operatorBytes);
  sha256(publicKey).copy(operatorBytes, 40);
  operatorBytes.writeBigUInt64LE(1n, 72);
  publicKey.copy(operatorBytes, 80);
  const accounts = new Map([
    [program.toBase58(), { owner: UPGRADEABLE_LOADER, data: programBytes, executable: true }],
    [programData.toBase58(), { owner: UPGRADEABLE_LOADER, data: programDataBytes, executable: false }],
    [config.toBase58(), { owner: program, data: configBytes, executable: false }],
    [operator.toBase58(), { owner: program, data: operatorBytes, executable: false }],
  ]);
  const artifactPath = join(directory, "reviewed.so");
  const manifestPath = join(directory, "release.json");
  await writeFile(artifactPath, elf);
  await writeFile(manifestPath, JSON.stringify(manifest));
  const contextSlot = { slot: 101 };
  const observedReads: string[] = [];
  const connect = (endpoint: string) => ({
    rpcEndpoint: endpoint,
    async getGenesisHash() {
      return SOLANA_GENESIS["mainnet-beta"];
    },
    async getAccountInfoAndContext(address: PublicKey, commitment: string) {
      assert.equal(commitment, "finalized");
      observedReads.push(address.toBase58());
      return { context: contextSlot, value: accounts.get(address.toBase58()) };
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options: unknown) {
      assert.deepEqual(options, { commitment: "finalized", minContextSlot: 101 });
      return { context: contextSlot, value: addresses.map((address) => accounts.get(address.toBase58())) };
    },
  });
  return {
    manifestPath, artifactPath, manifest, connect, observedReads,
    programData: programData.toBase58(), programDataBytes,
  };
}

test("CLI distinguishes a local ELF from chain bytes while verifying the same pinned deployment", async (t) => {
  const f = await fixture(t);
  const args = ["--manifest", f.manifestPath];
  const local = await verifyMainnetDeployment([...args, "--artifact", f.artifactPath], environment, f.connect);
  assert.equal(local.artifactSource, "local-artifact");
  assert.deepEqual(f.observedReads, [f.manifest.programId, f.manifest.programId]);
  f.observedReads.length = 0;
  const chain = await verifyMainnetDeployment([...args, "--from-chain"], environment, f.connect);
  assert.equal(chain.artifactSource, "on-chain-bytes");
  assert.equal(chain.binarySha256, local.binarySha256);
  assert.equal(chain.immutable, true);
  assert.equal(chain.observations.length, 2);
  assert.deepEqual(f.observedReads, [f.programData, f.manifest.programId, f.manifest.programId]);
  assert.doesNotMatch(JSON.stringify(chain), /secret-primary|secret-secondary|\/private/);
  f.programDataBytes.writeUInt8(0x7e, 45);
  await assert.rejects(
    verifyMainnetDeployment([...args, "--from-chain"], environment, f.connect),
    /artifact does not match/,
  );
});

test("CLI requires explicit evidence mode and rejects duplicate hosts before connecting", async (t) => {
  const f = await fixture(t);
  const rejectConnect = () => assert.fail("Verification should not connect.");
  const args = ["--manifest", f.manifestPath];
  await assert.rejects(verifyMainnetDeployment(args, environment, rejectConnect), /exactly one/);
  await assert.rejects(
    verifyMainnetDeployment([...args, "--from-chain", "--artifact", f.artifactPath], environment, rejectConnect),
    /exactly one/,
  );
  await assert.rejects(verifyMainnetDeployment([...args, "--from-chain"], {
    ...environment,
    QUBIT_RPC_SECONDARY_URL: "https://primary.example.test/another-path",
  }, rejectConnect), /different names and hostnames/);
});

test("CLI provides help and omits malformed endpoint strings from stderr", async (t) => {
  const f = await fixture(t);
  const command = fileURLToPath(cli);
  const help = spawnSync(process.execPath, [command, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /QUBIT_RPC_PRIMARY_URL/);
  const invalid = spawnSync(process.execPath, [command, "--manifest", f.manifestPath, "--from-chain"], {
    env: { ...process.env, ...environment, QUBIT_RPC_PRIMARY_URL: "malformed-secret-endpoint" },
    encoding: "utf8",
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /valid HTTPS URL/);
  assert.doesNotMatch(invalid.stderr, /malformed-secret-endpoint/);
});
