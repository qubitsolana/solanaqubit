import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Keypair,
  PublicKey,
  type AccountInfo,
  type Connection,
} from "@solana/web3.js";
import {
  UPGRADEABLE_LOADER,
  verifyQuantumRelease,
  isVerifiedQuantumRelease,
  type QuantumReleaseManifest,
  type QuantumReleaseRpc,
} from "../src/quantum/release-preflight.js";
import { discriminator } from "../src/vault.js";
import { RecoveryKey, keyFingerprint } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { checkQuantumStartup } from "../src/quantum/startup.js";
import { KEY_SPACE } from "../src/quantum/vault.js";
import { assertSolanaGenesis, SOLANA_GENESIS } from "../src/network.js";

const rpcMainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
type FixtureRpcContext = { slot?: unknown } | null;

function fixture() {
  const program = Keypair.generate().publicKey;
  const seed = Keypair.generate().publicKey;
  const operator = Keypair.generate().publicKey;
  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), seed.toBuffer()],
    program,
  );
  const [programData] = PublicKey.findProgramAddressSync(
    [program.toBuffer()],
    UPGRADEABLE_LOADER,
  );
  const recovery = RecoveryKey.generate();
  const publicKey = Buffer.from(recovery.publicKey);
  recovery.destroy();
  const binary = Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    randomBytes(128),
  ]);
  const domain = randomBytes(32);
  const manifest: QuantumReleaseManifest = {
    protocolVersion: 1,
    signatureSuite: "ml-dsa-44",
    programId: program.toBase58(),
    configId: config.toBase58(),
    domain: domain.toString("base64"),
    operatorKeyRecord: operator.toBase58(),
    operatorPublicKey: publicKey.toString("base64"),
    operatorEpoch: "3",
    binarySha256: createHash("sha256").update(binary).digest("hex"),
    binaryByteLength: binary.length,
  };
  const info = (
    owner: PublicKey,
    data: Buffer,
    executable = false,
  ): AccountInfo<Buffer> => ({
    owner,
    data,
    executable,
    lamports: 1,
    rentEpoch: 0,
  });
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2);
  programData.toBuffer().copy(programBytes, 4);
  const dataBytes = Buffer.alloc(45 + binary.length + 400);
  dataBytes.writeUInt32LE(3);
  dataBytes.writeBigUInt64LE(12n, 4);
  dataBytes[12] = 0;
  binary.copy(dataBytes, 45);
  const configBytes = Buffer.alloc(113);
  discriminator("account", "QuantumConfig").copy(configBytes);
  seed.toBuffer().copy(configBytes, 8);
  operator.toBuffer().copy(configBytes, 40);
  domain.copy(configBytes, 72);
  configBytes[104] = bump;
  configBytes.writeBigUInt64LE(3n, 105);
  const operatorBytes = Buffer.alloc(KEY_SPACE);
  discriminator("account", "QuantumKey").copy(operatorBytes);
  seed.toBuffer().copy(operatorBytes, 8);
  Buffer.from(keyFingerprint(publicKey)).copy(operatorBytes, 40);
  operatorBytes.writeBigUInt64LE(1n, 72);
  publicKey.copy(operatorBytes, 80);
  const entries = new Map([
    [program.toBase58(), info(UPGRADEABLE_LOADER, programBytes, true)],
    [programData.toBase58(), info(UPGRADEABLE_LOADER, dataBytes)],
    [config.toBase58(), info(program, configBytes)],
    [operator.toBase58(), info(program, operatorBytes)],
  ]);
  const cloneEntries = () =>
    new Map(
      [...entries].map(([id, account]) => [
        id,
        { ...account, data: Buffer.from(account.data) },
      ]),
    );
  const seen: { provider: number; commitment?: unknown; minContextSlot?: number }[] = [];
  const sources = [cloneEntries(), cloneEntries()];
  let genesis = [rpcMainnetGenesis, rpcMainnetGenesis];
  const programContexts: FixtureRpcContext[] = [{ slot: 100 }, { slot: 100 }];
  const snapshotContexts: FixtureRpcContext[] = [{ slot: 103 }, { slot: 103 }];
  const rpcs = sources.map((accounts, i) => ({
    provider: `Provider ${i + 1}`,
    connection: {
      rpcEndpoint: `https://rpc${i + 1}.example.test/private?api-key=never-report-this`,
      async getGenesisHash() {
        return genesis[i]!;
      },
      async getAccountInfoAndContext(address: PublicKey, commitment: unknown) {
        seen.push({ provider: i + 1, commitment });
        return {
          context: programContexts[i],
          value: accounts.get(address.toBase58()) ?? null,
        };
      },
      async getMultipleAccountsInfoAndContext(
        addresses: PublicKey[],
        options: { commitment: string; minContextSlot: number },
      ) {
        seen.push({ provider: i + 1, ...options });
        return {
          context: snapshotContexts[i],
          value: addresses.map(
            (address) => accounts.get(address.toBase58()) ?? null,
          ),
        };
      },
    } as unknown as QuantumReleaseRpc["connection"],
  })) as [QuantumReleaseRpc, QuantumReleaseRpc];
  return {
    manifest,
    binary,
    rpcs,
    sources,
    seen,
    program: program.toBase58(),
    programData: programData.toBase58(),
    config: config.toBase58(),
    operator: operator.toBase58(),
    wrongGenesis: (value = "not-mainnet") => {
      genesis = [rpcMainnetGenesis, value];
    },
    setProgramContext: (context: FixtureRpcContext) => {
      programContexts[1] = context;
    },
    setSnapshotContext: (context: FixtureRpcContext) => {
      snapshotContexts[1] = context;
    },
  };
}

test("release preflight verifies immutable exact program and pinned config through two finalized RPC snapshots", async () => {
  const f = fixture();
  const result = await verifyQuantumRelease(f.manifest, f.binary, f.rpcs);
  assert.equal(result.programDataId, f.programData);
  assert.equal(result.immutable, true);
  assert(isVerifiedQuantumRelease(result));
  assert(Object.isFrozen(result));
  assert(!isVerifiedQuantumRelease({ ...result }));
  assert.equal(result.binaryByteLength, f.binary.length);
  assert.equal(result.operatorEpoch, "3");
  assert.equal(result.observations.length, 2);
  assert.ok(result.observations.every((o) => o.finalizedSlot === 103));
  assert.ok(
    f.seen.some(
      (o) => o.commitment === "finalized" && o.minContextSlot === 100,
    ),
  );
  assert.ok(!JSON.stringify(result).includes("never-report-this"));
});

test("release preflight rejects malformed finalized slot evidence before trusting the accounts", async () => {
  const malformedContexts = [null, {}, { slot: -1 }, { slot: 100.5 }, { slot: NaN },
    { slot: Number.MAX_SAFE_INTEGER + 1 }, { slot: "100" }];
  for (const context of malformedContexts) {
    const f = fixture();
    f.setProgramContext(context);
    await assert.rejects(verifyQuantumRelease(f.manifest, f.binary, f.rpcs), /Release RPC 2: .*invalid finalized program slot/);
    assert.deepEqual(f.seen.filter(({ provider }) => provider === 2), [{ provider: 2, commitment: "finalized" }]);

    const g = fixture();
    g.setSnapshotContext(context);
    await assert.rejects(verifyQuantumRelease(g.manifest, g.binary, g.rpcs), /Release RPC 2: .*stale finalized snapshot/);
    assert.deepEqual(g.seen.filter(({ provider }) => provider === 2).at(-1), {
      provider: 2, commitment: "finalized", minContextSlot: 100,
    });
  }

  const zero = fixture();
  zero.setProgramContext({ slot: 0 });
  zero.setSnapshotContext({ slot: 0 });
  const release = await verifyQuantumRelease(zero.manifest, zero.binary, zero.rpcs);
  assert.equal(release.observations[1]?.finalizedSlot, 0);
});

test("mainnet startup rejects operator changes after both providers verify the release", async (t) => {
  const f = fixture();
  const directory = await mkdtemp(join(tmpdir(), "qubit-release-startup-"));
  const manifestFile = join(directory, "manifest.json");
  const binaryFile = join(directory, "vault.so");
  const settings = Object.entries({
    ZER0_QUANTUM_ASSETS: JSON.stringify([{ mint: SOL_ASSET, symbol: "SOL", decimals: 9 }]),
    ZER0_QUANTUM_PROGRAM_ID: f.manifest.programId,
    ZER0_QUANTUM_CONFIG_ID: f.manifest.configId,
    ZER0_QUANTUM_DOMAIN: f.manifest.domain,
    ZER0_QUANTUM_ENROLL_DAILY_BUDGET_LAMPORTS: "10000000",
    ZER0_QUANTUM_RECOVERY_DAILY_BUDGET_LAMPORTS: "10000000",
    ZER0_QUANTUM_FEE_RESERVE_LAMPORTS: "10000000",
    ZER0_QUANTUM_RELEASE_MANIFEST: manifestFile,
    ZER0_QUANTUM_RELEASE_BINARY: binaryFile,
    ZER0_QUANTUM_PRIMARY_PROVIDER: f.rpcs[0].provider,
    ZER0_QUANTUM_FALLBACK_PROVIDER: f.rpcs[1].provider,
  });
  const previous = settings.map(([key]) => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all([
    writeFile(manifestFile, JSON.stringify(f.manifest), { mode: 0o600 }),
    writeFile(binaryFile, f.binary, { mode: 0o600 }),
  ]);
  for (const [key, value] of settings) process.env[key] = value;

  const differentKey = RecoveryKey.generate();
  const differentPublicKey = Buffer.from(differentKey.publicKey);
  differentKey.destroy();
  const accountReads: string[] = [];
  const rentQuotes: number[] = [];
  let changed: "epoch" | "key" | undefined;
  const primary = {
    ...f.rpcs[0].connection,
    async getAccountInfo(address: PublicKey, commitment: string) {
      assert.equal(commitment, "finalized");
      const id = address.toBase58();
      accountReads.push(id);
      const account = f.sources[0]!.get(id);
      assert.ok(account);
      const data = Buffer.from(account.data);
      if (changed === "epoch" && id === f.config) data.writeBigUInt64LE(4n, 105);
      if (changed === "key" && id === f.operator) {
        differentPublicKey.copy(data, 80);
        Buffer.from(keyFingerprint(differentPublicKey)).copy(data, 40);
      }
      return { ...account, data };
    },
    async getMinimumBalanceForRentExemption(bytes: number) {
      rentQuotes.push(bytes);
      return 1000;
    },
  } as Connection;
  const run = () => checkQuantumStartup("mainnet-beta", primary, async () => f.rpcs[1].connection as Connection);
  const verified = await run();
  assert.ok(isVerifiedQuantumRelease(verified.release));
  assert.deepEqual(Buffer.from(verified.publicKey), Buffer.from(f.manifest.operatorPublicKey, "base64"));
  assert.deepEqual(accountReads, [f.config, f.operator]);
  assert.deepEqual(rentQuotes, [KEY_SPACE, 2747, 145]);

  for (const mismatch of ["epoch", "key"] as const) {
    changed = mismatch;
    accountReads.length = 0;
    rentQuotes.length = 0;
    const seenBefore = f.seen.length;
    await assert.rejects(run(), { message: "Quantum vault operator differs from the verified release." });
    assert.deepEqual(accountReads, mismatch === "epoch" ? [f.config] : [f.config, f.operator]);
    assert.deepEqual(rentQuotes, []);
    assert.deepEqual(f.seen.slice(seenBefore).filter(({ minContextSlot }) => minContextSlot === 100)
      .map(({ provider }) => provider).sort(), [1, 2]);
  }
});

test("cluster guards require full RPC hashes and keep public networks out of local mode", async () => {
  const candidate = fixture();
  const shortMainnetId = rpcMainnetGenesis.slice(0, 32);
  candidate.wrongGenesis(shortMainnetId);
  await assert.rejects(
    verifyQuantumRelease(candidate.manifest, candidate.binary, candidate.rpcs),
    /Release RPC 2: Release RPC is not Solana mainnet/,
  );
  assert.doesNotThrow(() => assertSolanaGenesis("mainnet-beta", rpcMainnetGenesis));
  assert.doesNotThrow(() => assertSolanaGenesis("devnet", SOLANA_GENESIS.devnet));
  assert.throws(() => assertSolanaGenesis("mainnet-beta", shortMainnetId));
  assert.throws(() => assertSolanaGenesis("devnet", SOLANA_GENESIS.devnet.slice(0, 32)));
  assert.throws(() => assertSolanaGenesis("mainnet-beta", SOLANA_GENESIS.devnet));
  for (const publicHash of Object.values(SOLANA_GENESIS))
    assert.throws(() => assertSolanaGenesis("localnet", publicHash));
  assert.doesNotThrow(() => assertSolanaGenesis("localnet", Keypair.generate().publicKey.toBase58()));
});

function flip(bytes: Buffer, offset: number) {
  bytes[offset] = bytes[offset]! ^ 1;
}

test("release preflight rejects unsupported or missing protocol metadata before using RPC", async () => {
  for (const patch of [
    { protocolVersion: undefined },
    { protocolVersion: 2 },
    { signatureSuite: undefined },
    { signatureSuite: "ml-dsa-44+slh-dsa-sha2-256s" },
  ]) {
    const f = fixture();
    const invalid = {
      ...f.manifest,
      ...patch,
    } as unknown as QuantumReleaseManifest;
    await assert.rejects(
      verifyQuantumRelease(invalid, f.binary, f.rpcs),
      /signature suite/,
    );
    assert.equal(f.seen.length, 0);
  }
});

test("release preflight rejects any code, authority, configuration or operator mismatch on either RPC", async () => {
  const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
    [
      "mutable program",
      (f) => {
        f.sources[1]!.get(f.programData)!.data[12] = 1;
      },
    ],
    [
      "nonexecutable program",
      (f) => {
        f.sources[1]!.get(f.program)!.executable = false;
      },
    ],
    [
      "wrong loader",
      (f) => {
        f.sources[1]!.get(f.programData)!.owner = Keypair.generate().publicKey;
      },
    ],
    [
      "changed code",
      (f) => {
        flip(f.sources[1]!.get(f.programData)!.data, 50);
      },
    ],
    [
      "nonzero extra bytes",
      (f) => {
        f.sources[1]!.get(f.programData)!.data[45 + f.binary.length] = 1;
      },
    ],
    [
      "truncated program",
      (f) => {
        f.sources[1]!.get(f.programData)!.data = Buffer.alloc(45);
      },
    ],
    [
      "wrong domain",
      (f) => {
        flip(f.sources[1]!.get(f.config)!.data, 80);
      },
    ],
    [
      "wrong epoch",
      (f) => {
        f.sources[1]!.get(f.config)!.data.writeBigUInt64LE(4n, 105);
      },
    ],
    [
      "wrong config derivation",
      (f) => {
        flip(f.sources[1]!.get(f.config)!.data, 8);
      },
    ],
    [
      "different operator",
      (f) => {
        flip(f.sources[1]!.get(f.config)!.data, 40);
      },
    ],
    [
      "unsealed operator",
      (f) => {
        f.sources[1]!.get(f.operator)!.data.writeBigUInt64LE(0n, 72);
      },
    ],
    [
      "wrong operator fingerprint",
      (f) => {
        flip(f.sources[1]!.get(f.operator)!.data, 40);
      },
    ],
    [
      "wrong operator public key",
      (f) => {
        flip(f.sources[1]!.get(f.operator)!.data, 81);
      },
    ],
  ];
  for (const [name, mutate] of cases) {
    const f = fixture();
    mutate(f);
    await assert.rejects(
      verifyQuantumRelease(f.manifest, f.binary, f.rpcs),
      /Release RPC 2:/,
      name,
    );
  }
});

test("release preflight fails closed for untrusted artifacts, network, provider duplication and stale RPC state", async () => {
  const a = fixture();
  flip(a.binary, 9);
  await assert.rejects(
    verifyQuantumRelease(a.manifest, a.binary, a.rpcs),
    /artifact/,
  );
  const b = fixture();
  b.wrongGenesis();
  await assert.rejects(
    verifyQuantumRelease(b.manifest, b.binary, b.rpcs),
    /not Solana mainnet/,
  );
  const c = fixture();
  c.rpcs[1].provider = c.rpcs[0].provider;
  await assert.rejects(
    verifyQuantumRelease(c.manifest, c.binary, c.rpcs),
    /independently/,
  );
  const d = fixture();
  Object.defineProperty(d.rpcs[1].connection, "rpcEndpoint", {
    value: d.rpcs[0].connection.rpcEndpoint,
  });
  await assert.rejects(
    verifyQuantumRelease(d.manifest, d.binary, d.rpcs),
    /independently/,
  );
  const e = fixture();
  Object.defineProperty(e.rpcs[1].connection, "rpcEndpoint", {
    value: "http://unsafe.example.test",
  });
  await assert.rejects(
    verifyQuantumRelease(e.manifest, e.binary, e.rpcs),
    /HTTPS/,
  );
  const f = fixture();
  f.setSnapshotContext({ slot: 99 });
  await assert.rejects(
    verifyQuantumRelease(f.manifest, f.binary, f.rpcs),
    /stale finalized/,
  );
  const g = fixture();
  g.rpcs[1].connection.getGenesisHash = async () => {
    throw new Error("https://private/?api-key=never-report-this");
  };
  await assert.rejects(
    verifyQuantumRelease(g.manifest, g.binary, g.rpcs),
    (error: Error) =>
      error.message === "Release RPC 2 could not be verified." &&
      !error.message.includes("never-report-this"),
  );
});
