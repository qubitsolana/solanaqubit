import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PublicKey, type AccountInfo, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { verifyReviewedMigrationSuccessor, verifyReviewedSlhMigrationSuccessor } from "../src/quantum/migration-successor-binding.js";
import { migrationStateHash, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { UPGRADEABLE_LOADER } from "../src/quantum/release-preflight.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const flip = (bytes: Buffer, offset: number) => { bytes[offset] = bytes[offset]! ^ 1; };

function fixture(version: 2 | 3 | 4 = 2, mint?: PublicKey) {
  const program = key(13), seed = key(14), wallet = key(15);
  const nonce = Buffer.alloc(32, 16), domain = Buffer.alloc(32, 17);
  const ownerRaw = Buffer.alloc(32, 18), operatorRaw = Buffer.alloc(32, 19);
  const derive = (tag: string, ...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(tag), ...seeds], program);
  const [owner] = derive("key", ownerRaw), [operator] = derive("key", operatorRaw);
  const [config, configBump] = derive("config", seed.toBuffer());
  const [policy, policyBump] = derive("policy", config.toBuffer(), nonce);
  const [solVault, vaultBump] = derive("sol", config.toBuffer());
  const vault = mint ? tokenAddress(config, mint) : solVault;
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const info = (data: Buffer, owner = program, executable = false): AccountInfo<Buffer> => ({
    data, owner, executable, lamports: 1_000_000,
  });
  const binary = Buffer.alloc(128, 20);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(binary);
  const deployed = Buffer.alloc(36);
  deployed.writeUInt32LE(2);
  programData.toBuffer().copy(deployed, 4);
  const code = Buffer.alloc(45 + binary.length + 16);
  code.writeUInt32LE(3);
  code.writeBigUInt64LE(70n, 4);
  binary.copy(code, 45);
  const cfg = Buffer.concat([
    Buffer.from(`QSLHCFG${version - 1}`), seed.toBuffer(), operator.toBuffer(), domain,
    Buffer.from([configBump, ...Array<number>(version - 2).fill(1)]),
  ]);
  const pol = Buffer.concat([
    Buffer.from("QSLHPOL1"), config.toBuffer(), owner.toBuffer(), wallet.toBuffer(),
    Buffer.alloc(8), nonce, Buffer.from([policyBump]),
  ]);
  const keyBytes = (raw: Buffer) => Buffer.concat([Buffer.from("QSLHKEY1"), raw, hash(raw)]);
  const pool = mint
    ? Buffer.alloc(165)
    : Buffer.concat([Buffer.from("QSLHSOL1"), config.toBuffer(), Buffer.from([vaultBump])]);
  if (mint) {
    mint.toBuffer().copy(pool);
    config.toBuffer().copy(pool, 32);
    pool.writeBigUInt64LE(9_007_199_254_740_993n, 64);
    pool[108] = 1;
  }
  const cfgAccount = info(cfg), polAccount = info(pol);
  const vaultAccount = info(pool, mint ? TOKEN_PROGRAM : program);
  const ownerAccount = info(keyBytes(ownerRaw)), operatorAccount = info(keyBytes(operatorRaw));
  const codeAccount = info(code, UPGRADEABLE_LOADER);
  const value = [info(deployed, UPGRADEABLE_LOADER, true), codeAccount, cfgAccount, polAccount, ownerAccount, operatorAccount, vaultAccount];
  const keys = [program, programData, config, policy, owner, operator, vault].map((p) => p.toBase58());
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "isolated-slh-binding-fixture",
    sourceProgramId: key(11).toBase58(), sourceConfigId: key(12).toBase58(),
    successorProgramId: program.toBase58(), successorConfigId: config.toBase58(),
  };
  const target: MigrationTarget = {
    program: program.toBase58(), config: config.toBase58(), policy: policy.toBase58(), vault: vault.toBase58(),
    codeHash: hash(binary), stateHash: migrationStateHash(cfg, pol), keyFingerprint: hash(ownerRaw),
    codeLength: binary.length, protocolVersion: version, suiteId: 2,
  };
  const review = {
    domain, ownerKeyRecord: owner.toBase58(), operatorKeyRecord: operator.toBase58(), operatorFingerprint: hash(operatorRaw),
  };
  let genesis = deployment.genesisHash, genesisReads = 0;
  const context = { slot: 120 };
  const requests: { keys: string[]; options: unknown }[] = [];
  const rpc = {
    async getGenesisHash() { genesisReads++; return genesis; },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      requests.push({ keys: addresses.map((p) => p.toBase58()), options });
      return { context, value };
    },
  };
  return {
    cfgAccount, polAccount, vaultAccount, ownerAccount, operatorAccount, codeAccount,
    config, programData, context, target, deployment, review, rpc, keys, requests,
    get genesisReads() { return genesisReads; },
    setGenesis: (value: string) => { genesis = value; },
    recommit: () => { target.stateHash = migrationStateHash(cfgAccount.data, polAccount.data); },
    verify: (asset = mint?.toBase58() ?? SOL_ASSET) => verifyReviewedSlhMigrationSuccessor(rpc, deployment, target, review, asset, 115),
  };
}

type Fixture = ReturnType<typeof fixture>;

test("verifies an independently reviewed SLH successor in exactly one finalized snapshot", async () => {
  const f = fixture();
  assert.deepEqual(await f.verify(), {
    finalizedSlot: 120, programDataId: f.programData.toBase58(),
    ownerKeyRecord: f.review.ownerKeyRecord, operatorKeyRecord: f.review.operatorKeyRecord,
    targetHash: migrationTargetHash(f.target).toString("hex"),
  });
  assert.deepEqual(f.requests, [{ keys: f.keys, options: { commitment: "finalized", minContextSlot: 115 } }]);
  assert.equal(f.genesisReads, 1);
});

test("SLH and ML-DSA entry points reject the other suite and version two SLH rejects SPL before RPC", async () => {
  const f = fixture();
  await assert.rejects(verifyReviewedMigrationSuccessor(f.rpc, f.deployment, f.target, f.review, SOL_ASSET));
  f.target.suiteId = 1;
  await assert.rejects(f.verify());
  f.target.suiteId = 2;
  f.target.protocolVersion = 5;
  await assert.rejects(f.verify());
  f.target.protocolVersion = 2;
  const mint = key(99);
  f.target.vault = tokenAddress(f.config, mint).toBase58();
  await assert.rejects(f.verify(mint.toBase58()));
  assert.equal(f.genesisReads, 0);
  assert.deepEqual(f.requests, []);
});

test("token-enabled SLH versions each verify SOL and a classic SPL ATA in one finalized read", async () => {
  for (const [version, mint] of [[3, undefined], [3, key(98)], [4, undefined], [4, key(98)]] as const) {
    const f = fixture(version, mint);
    assert.deepEqual(await f.verify(), {
      finalizedSlot: 120, programDataId: f.programData.toBase58(),
      ownerKeyRecord: f.review.ownerKeyRecord, operatorKeyRecord: f.review.operatorKeyRecord,
      targetHash: migrationTargetHash(f.target).toString("hex"),
    });
    assert.deepEqual(f.requests, [{ keys: f.keys, options: { commitment: "finalized", minContextSlot: 115 } }]);
    assert.equal(f.genesisReads, 1);
  }
  const f = fixture(3);
  f.target.suiteId = 1;
  await assert.rejects(verifyReviewedMigrationSuccessor(f.rpc, f.deployment, f.target, f.review, SOL_ASSET));
  assert.deepEqual(f.requests, []);
});

test("requires the exact version three capability and rejects relabeled version two state", async () => {
  const mint = key(98);
  const oldConfig = fixture(3, mint);
  oldConfig.cfgAccount.data = oldConfig.cfgAccount.data.subarray(0, 105);
  Buffer.from("QSLHCFG1").copy(oldConfig.cfgAccount.data);
  oldConfig.recommit();
  await assert.rejects(oldConfig.verify(), /configuration/i);
  for (const flag of [0, 2]) {
    const f = fixture(3, mint);
    f.cfgAccount.data[105] = flag;
    f.recommit();
    await assert.rejects(f.verify(), /configuration|capability/i);
  }
  const wrongTag = fixture(3);
  Buffer.from("QSLHCFG1").copy(wrongTag.cfgAccount.data);
  wrongTag.recommit();
  await assert.rejects(wrongTag.verify(), /configuration/i);
  const wrongDescriptor = fixture(3);
  wrongDescriptor.target.protocolVersion = 2;
  await assert.rejects(wrongDescriptor.verify(), /configuration/i);
});

test("version three rejects wrong or delegated SPL custody and substituted assets", async () => {
  const mint = key(98);
  const changes: [string, (f: Fixture) => void][] = [
    ["token program", (f) => { f.vaultAccount.owner = key(99); }],
    ["mint", (f) => { flip(f.vaultAccount.data, 0); }],
    ["vault authority", (f) => { flip(f.vaultAccount.data, 32); }],
    ["uninitialized state", (f) => { f.vaultAccount.data[108] = 0; }],
    ["frozen state", (f) => { f.vaultAccount.data[108] = 2; }],
    ["delegate", (f) => {
      f.vaultAccount.data.writeUInt32LE(1, 72);
      key(99).toBuffer().copy(f.vaultAccount.data, 76);
    }],
    ["delegated amount", (f) => { f.vaultAccount.data.writeBigUInt64LE(1n, 121); }],
    ["close authority", (f) => {
      f.vaultAccount.data.writeUInt32LE(1, 129);
      key(99).toBuffer().copy(f.vaultAccount.data, 133);
    }],
  ];
  for (const [name, mutate] of changes) {
    const f = fixture(3, mint);
    mutate(f);
    await assert.rejects(f.verify(), /SPL vault/i, name);
  }
  const f = fixture(3, mint);
  await assert.rejects(f.verify(key(99).toBase58()), /canonical/i);
  await assert.rejects(f.verify(SOL_ASSET), /canonical/i);
  assert.equal(f.genesisReads, 0);
  assert.deepEqual(f.requests, []);
});

test("rejects foreign or stale banks, modified code, and an upgrade authority", async () => {
  const stale = fixture();
  stale.context.slot = 114;
  await assert.rejects(stale.verify());
  const foreign = fixture();
  foreign.setGenesis("different-isolated-chain");
  await assert.rejects(foreign.verify());
  assert.deepEqual(foreign.requests, []);
  const publicChain = fixture();
  publicChain.deployment.genesisHash = SOLANA_GENESIS["mainnet-beta"];
  publicChain.setGenesis(publicChain.deployment.genesisHash);
  await assert.rejects(publicChain.verify());
  assert.deepEqual(publicChain.requests, []);
  for (const offset of [12, 45, 45 + stale.target.codeLength]) {
    const f = fixture();
    flip(f.codeAccount.data, offset);
    await assert.rejects(f.verify(), /ProgramData|code differs/, `ProgramData byte ${offset}`);
  }
});

test("requires exact successor-owned SLH account layouts and independently reviewed state", async () => {
  const wrongState = fixture();
  flip(wrongState.polAccount.data, 104);
  await assert.rejects(wrongState.verify());
  const changes: [string, (f: Fixture) => void][] = [
    ["legacy configuration size", (f) => { f.cfgAccount.data = Buffer.concat([f.cfgAccount.data, Buffer.alloc(8)]); }],
    ["configuration owner", (f) => { f.cfgAccount.owner = key(99); }],
    ["configuration tag", (f) => { flip(f.cfgAccount.data, 0); }],
    ["configuration domain", (f) => { flip(f.cfgAccount.data, 72); }],
    ["policy tag", (f) => { flip(f.polAccount.data, 0); }],
    ["policy configuration", (f) => { flip(f.polAccount.data, 8); }],
    ["policy nonce", (f) => { flip(f.polAccount.data, 112); }],
    ["pool owner", (f) => { f.vaultAccount.owner = key(99); }],
    ["pool executable", (f) => { f.vaultAccount.executable = true; }],
    ["pool tag", (f) => { flip(f.vaultAccount.data, 0); }],
    ["pool configuration", (f) => { flip(f.vaultAccount.data, 8); }],
    ["pool bump", (f) => { flip(f.vaultAccount.data, 40); }],
  ];
  for (const [name, mutate] of changes) {
    const f = fixture();
    mutate(f);
    f.recommit();
    await assert.rejects(f.verify(), /successor (configuration|policy|SOL vault)/i, name);
  }
});

test("binds separate owner and operator fingerprints to exact key bytes and canonical record PDAs", async () => {
  for (const role of ["ownerAccount", "operatorAccount"] as const) {
    for (const offset of [0, 8, 40]) {
      const f = fixture();
      flip(f[role].data, offset);
      await assert.rejects(f.verify(), /SLH .* key (layout|record|fingerprint)/, `${role} byte ${offset}`);
    }
    const foreign = fixture();
    foreign[role].owner = key(99);
    await assert.rejects(foreign.verify());
    const wronglyAddressed = fixture();
    const address = key(99);
    if (role === "ownerAccount") {
      wronglyAddressed.review.ownerKeyRecord = address.toBase58();
      address.toBuffer().copy(wronglyAddressed.polAccount.data, 40);
    } else {
      wronglyAddressed.review.operatorKeyRecord = address.toBase58();
      address.toBuffer().copy(wronglyAddressed.cfgAccount.data, 40);
    }
    wronglyAddressed.recommit();
    await assert.rejects(wronglyAddressed.verify(), /key record is not canonical/, `${role} noncanonical key record`);
  }
  const changedOwner = fixture();
  changedOwner.target.keyFingerprint = Buffer.alloc(32, 99);
  await assert.rejects(changedOwner.verify());
  const changedOperator = fixture();
  changedOperator.review.operatorFingerprint.fill(99);
  await assert.rejects(changedOperator.verify());
  const sameRole = fixture();
  sameRole.review.operatorKeyRecord = sameRole.review.ownerKeyRecord;
  await assert.rejects(sameRole.verify());
  const sameFingerprint = fixture();
  sameFingerprint.review.operatorFingerprint = Buffer.from(sameFingerprint.target.keyFingerprint);
  await assert.rejects(sameFingerprint.verify());
});
