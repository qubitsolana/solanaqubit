import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PublicKey, type AccountInfo, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { PQ_PUBLIC_KEY_BYTES } from "../src/quantum/crypto.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { verifyReviewedMigrationSuccessor } from "../src/quantum/migration-successor-binding.js";
import { migrationStateHash, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { UPGRADEABLE_LOADER } from "../src/quantum/release-preflight.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { KEY_SPACE } from "../src/quantum/vault.js";
import { discriminator, TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const flip = (data: Buffer, offset: number) => { data[offset] = data[offset]! ^ 1; };

function account(owner: PublicKey, data: Buffer, executable = false): AccountInfo<Buffer> {
  return { owner, data, executable, lamports: 1_000_000, rentEpoch: 0 };
}

function fixture(native = true) {
  const program = key(13), seed = key(14), ownerKey = key(15), operatorKey = key(16), wallet = key(17);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const [config, configBump] = PublicKey.findProgramAddressSync([Buffer.from("config"), seed.toBuffer()], program);
  const nonce = Buffer.alloc(32, 18);
  const [policy, policyBump] = PublicKey.findProgramAddressSync([Buffer.from("policy"), config.toBuffer(), nonce], program);
  const [solPool, poolBump] = PublicKey.findProgramAddressSync([Buffer.from("sol"), config.toBuffer()], program);
  const mint = native ? new PublicKey(SOL_ASSET) : key(19);
  const vault = native ? solPool : tokenAddress(config, mint);

  const binary = Buffer.alloc(128, 20);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(binary);
  const domain = Buffer.alloc(32, 21);
  const ownerRaw = Buffer.alloc(PQ_PUBLIC_KEY_BYTES, 22);
  const operatorRaw = Buffer.alloc(PQ_PUBLIC_KEY_BYTES, 23);
  function keyAccount(raw: Buffer) {
    const data = Buffer.alloc(KEY_SPACE);
    discriminator("account", "QuantumKey").copy(data);
    seed.toBuffer().copy(data, 8);
    sha256(raw).copy(data, 40);
    data.writeBigUInt64LE(1n, 72);
    raw.copy(data, 80);
    return account(program, data);
  }

  const executableBytes = Buffer.alloc(36);
  executableBytes.writeUInt32LE(2);
  programData.toBuffer().copy(executableBytes, 4);
  const programDataBytes = Buffer.alloc(45 + binary.length + 24);
  programDataBytes.writeUInt32LE(3);
  programDataBytes.writeBigUInt64LE(80n, 4);
  binary.copy(programDataBytes, 45);

  const configBytes = Buffer.alloc(113);
  discriminator("account", "QuantumConfig").copy(configBytes);
  seed.toBuffer().copy(configBytes, 8);
  operatorKey.toBuffer().copy(configBytes, 40);
  domain.copy(configBytes, 72);
  configBytes[104] = configBump;
  configBytes.writeBigUInt64LE(2n, 105);

  const policyBytes = Buffer.alloc(145);
  discriminator("account", "QuantumPolicy").copy(policyBytes);
  config.toBuffer().copy(policyBytes, 8);
  ownerKey.toBuffer().copy(policyBytes, 40);
  wallet.toBuffer().copy(policyBytes, 72);
  policyBytes.writeBigUInt64LE(1n, 104);
  nonce.copy(policyBytes, 112);
  policyBytes[144] = policyBump;

  const vaultBytes = native
    ? Buffer.concat([discriminator("account", "SolPool"), config.toBuffer(), Buffer.from([poolBump])])
    : Buffer.alloc(165);
  if (!native) {
    mint.toBuffer().copy(vaultBytes);
    config.toBuffer().copy(vaultBytes, 32);
    vaultBytes.writeBigUInt64LE(9007199254740993n, 64);
    vaultBytes[108] = 1;
  }
  const programAccount = account(UPGRADEABLE_LOADER, executableBytes, true);
  const codeAccount = account(UPGRADEABLE_LOADER, programDataBytes);
  const configAccount = account(program, configBytes);
  const policyAccount = account(program, policyBytes);
  const ownerAccount = keyAccount(ownerRaw);
  const operatorAccount = keyAccount(operatorRaw);
  const vaultAccount = account(native ? program : TOKEN_PROGRAM, vaultBytes);
  const snapshot: (AccountInfo<Buffer> | null)[] = [
    programAccount, codeAccount, configAccount, policyAccount, ownerAccount, operatorAccount, vaultAccount,
  ];
  const keys = [program, programData, config, policy, ownerKey, operatorKey, vault].map((part) => part.toBase58());

  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "isolated-successor-binding-test",
    sourceProgramId: key(11).toBase58(), sourceConfigId: key(12).toBase58(),
    successorProgramId: program.toBase58(), successorConfigId: config.toBase58(),
  };
  const target: MigrationTarget = {
    program: program.toBase58(), config: config.toBase58(), policy: policy.toBase58(), vault: vault.toBase58(),
    codeHash: sha256(binary), stateHash: migrationStateHash(configBytes, policyBytes), keyFingerprint: sha256(ownerRaw),
    codeLength: binary.length, protocolVersion: 2, suiteId: 1,
  };
  const review = {
    domain, ownerKeyRecord: ownerKey.toBase58(), operatorKeyRecord: operatorKey.toBase58(),
    operatorFingerprint: sha256(operatorRaw),
  };
  const context = { slot: 120 };
  let rpcGenesis = deployment.genesisHash;
  const requests: { keys: string[]; options: unknown }[] = [];
  const rpc = {
    async getGenesisHash() { return rpcGenesis; },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      requests.push({ keys: addresses.map((address) => address.toBase58()), options });
      return { context, value: snapshot };
    },
  };
  return {
    deployment, target, review, context, keys, requests, snapshot,
    programAccount, codeAccount, configAccount, policyAccount, ownerAccount, operatorAccount, vaultAccount,
    programDataId: programData.toBase58(),
    setRpcGenesis: (value: string) => { rpcGenesis = value; },
    recommitState: () => { target.stateHash = migrationStateHash(configBytes, policyBytes); },
    verify: (minContextSlot = 115) => verifyReviewedMigrationSuccessor(rpc, deployment, target, review, mint.toBase58(), minContextSlot),
  };
}

type Fixture = ReturnType<typeof fixture>;

test("verifies reviewed SOL and classic SPL successors in one finalized account snapshot each", async () => {
  for (const native of [true, false]) {
    const f = fixture(native);
    assert.deepEqual(await f.verify(), {
      finalizedSlot: 120,
      targetHash: migrationTargetHash(f.target).toString("hex"),
      ownerKeyRecord: f.review.ownerKeyRecord,
      operatorKeyRecord: f.review.operatorKeyRecord,
      programDataId: f.programDataId,
    });
    assert.deepEqual(f.requests, [{ keys: f.keys, options: { commitment: "finalized", minContextSlot: 115 } }]);
  }
});

test("requires the pinned isolated cluster and a fresh, complete snapshot", async () => {
  for (const genesis of Object.values(SOLANA_GENESIS)) {
    const f = fixture();
    f.deployment.genesisHash = genesis;
    f.setRpcGenesis(genesis);
    await assert.rejects(f.verify());
    assert.deepEqual(f.requests, []);
  }
  for (const mutate of [
    (f: Fixture) => { f.setRpcGenesis("different-isolated-chain"); },
    (f: Fixture) => { f.deployment.successorConfigId = key(99).toBase58(); },
    (f: Fixture) => { f.deployment.successorProgramId = key(99).toBase58(); },
    (f: Fixture) => { f.target.suiteId = 2; },
    (f: Fixture) => { f.target.protocolVersion = 3; },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify());
    assert.deepEqual(f.requests, []);
  }

  const f = fixture();
  await assert.rejects(f.verify(121));
  for (let i = 0; i < f.snapshot.length; i++) {
    const missing = fixture();
    missing.snapshot[i] = null;
    await assert.rejects(missing.verify(), /Invalid successor/, `missing account ${i}`);
  }
  const truncated = fixture();
  truncated.snapshot.pop();
  await assert.rejects(truncated.verify());
});

test("rejects a stale code commitment, loader substitution, upgrade authority, or an unreviewed program tail", async () => {
  const cases: [string, (f: Fixture) => void][] = [
    ["program executable flag", (f) => { f.programAccount.executable = false; }],
    ["program loader", (f) => { f.programAccount.owner = key(99); }],
    ["ProgramData pointer", (f) => { flip(f.programAccount.data, 4); }],
    ["ProgramData loader", (f) => { f.codeAccount.owner = key(99); }],
    ["ProgramData upgrade authority", (f) => { f.codeAccount.data[12] = 1; }],
    ["committed program bytes", (f) => { flip(f.codeAccount.data, 49); }],
    ["nonzero tail beyond reviewed program", (f) => { flip(f.codeAccount.data, 45 + f.target.codeLength); }],
    ["truncated ProgramData", (f) => { f.codeAccount.data = f.codeAccount.data.subarray(0, 45 + f.target.codeLength - 1); }],
  ];
  for (const [name, mutate] of cases) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify(), /successor (program loader|ProgramData|code)/i, name);
  }
});

test("requires the committed state and verifies config, policy and independent review even when state is recommitted", async () => {
  const stale = fixture();
  flip(stale.policyAccount.data, 104);
  await assert.rejects(stale.verify());

  const cases: [string, (f: Fixture) => void][] = [
    ["configuration seed", (f) => { flip(f.configAccount.data, 8); }],
    ["configuration operator", (f) => { flip(f.configAccount.data, 40); }],
    ["configuration domain", (f) => { flip(f.configAccount.data, 72); }],
    ["configuration bump", (f) => { flip(f.configAccount.data, 104); }],
    ["policy config", (f) => { flip(f.policyAccount.data, 8); }],
    ["policy owner record", (f) => { flip(f.policyAccount.data, 40); }],
    ["policy nonce", (f) => { flip(f.policyAccount.data, 112); }],
    ["policy bump", (f) => { flip(f.policyAccount.data, 144); }],
    ["independently reviewed owner record", (f) => { f.review.ownerKeyRecord = key(99).toBase58(); }],
    ["independently reviewed operator record", (f) => { f.review.operatorKeyRecord = key(99).toBase58(); }],
  ];
  for (const [name, mutate] of cases) {
    const f = fixture();
    mutate(f);
    f.recommitState();
    await assert.rejects(f.verify(), /Successor (configuration|policy)/, name);
  }
});

test("binds the owner and independently reviewed operator to their sealed ML-DSA key bytes", async () => {
  for (const role of ["ownerAccount", "operatorAccount"] as const) {
    const mutations: [string, (record: AccountInfo<Buffer>) => void][] = [
      ["wrong owner", (record) => { record.owner = key(99); }],
      ["wrong discriminator", (record) => { flip(record.data, 0); }],
      ["unsealed", (record) => { record.data.writeBigUInt64LE(0n, 72); }],
      ["wrong raw key with unchanged stored fingerprint", (record) => { flip(record.data, 80); }],
      ["wrong stored fingerprint with unchanged raw key", (record) => { flip(record.data, 40); }],
      ["wrong length", (record) => { record.data = record.data.subarray(0, KEY_SPACE - 1); }],
    ];
    for (const [name, mutate] of mutations) {
      const f = fixture();
      mutate(f[role]);
      await assert.rejects(f.verify(), /key (account|is not sealed|fingerprint)/, `${role}: ${name}`);
    }
  }
  const owner = fixture();
  owner.target.keyFingerprint = Buffer.alloc(32, 99);
  await assert.rejects(owner.verify());
  const operator = fixture();
  operator.review.operatorFingerprint.fill(99);
  await assert.rejects(operator.verify());
});

test("requires canonical vault addresses and verified SOL or initialized classic SPL custody accounts", async () => {
  for (const native of [true, false]) {
    const wrongAddress = fixture(native);
    wrongAddress.target.vault = key(99).toBase58();
    await assert.rejects(wrongAddress.verify());
    const wrongOwner = fixture(native);
    wrongOwner.vaultAccount.owner = key(99);
    await assert.rejects(wrongOwner.verify());
    const executable = fixture(native);
    executable.vaultAccount.executable = true;
    await assert.rejects(executable.verify());
    const wrongLength = fixture(native);
    wrongLength.vaultAccount.data = wrongLength.vaultAccount.data.subarray(1);
    await assert.rejects(wrongLength.verify());
  }
  for (const offset of [0, 8, 40]) {
    const f = fixture();
    flip(f.vaultAccount.data, offset);
    await assert.rejects(f.verify(), /SOL vault/, `SOL vault byte ${offset}`);
  }
  for (const offset of [0, 32, 72, 108, 121, 129]) {
    const f = fixture(false);
    flip(f.vaultAccount.data, offset);
    await assert.rejects(f.verify(), /SPL vault/, `SPL vault byte ${offset}`);
  }
});
