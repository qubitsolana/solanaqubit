import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PublicKey, type AccountInfo, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { SOL_ASSET, writeU64 } from "../src/quantum/messages.js";
import {
  verifyReviewedSlhMigrationAfterOperatorRotation,
  type SlhOperatorRotationContinuation,
} from "../src/quantum/migration-successor-binding.js";
import { migrationStateHash, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { UPGRADEABLE_LOADER } from "../src/quantum/release-preflight.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const flip = (bytes: Buffer, offset: number) => { bytes[offset] = bytes[offset]! ^ 1; };

function fixture(recovered = false) {
  const program = key(13), seed = key(14);
  const domain = Buffer.alloc(32, 15), nonce = Buffer.alloc(32, 16);
  const ownerRaw = Buffer.alloc(32, 17), operatorRaw = Buffer.alloc(32, 18);
  const middleRaw = Buffer.alloc(32, 19), recoveredRaw = Buffer.alloc(32, 20), activeOperatorRaw = Buffer.alloc(32, 21);
  const originalWallet = key(22), middleWallet = key(23), activeWallet = key(24);
  const derive = (prefix: string, ...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(prefix), ...seeds], program);
  const [config, configBump] = derive("config", seed.toBuffer());
  const [policy, policyBump] = derive("policy", config.toBuffer(), nonce);
  const [vault, vaultBump] = derive("sol", config.toBuffer());
  const [owner] = derive("key", ownerRaw), [originalOperator] = derive("key", operatorRaw);
  const [middleOwner] = derive("key", middleRaw), [activeOwner] = derive("key", recoveredRaw);
  const [activeOperator] = derive("key", activeOperatorRaw);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const info = (data: Buffer, owner = program, executable = false): AccountInfo<Buffer> => ({
    owner, data, executable, lamports: 1_000_000,
  });
  const binary = Buffer.alloc(128, 25);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(binary);
  const deployed = Buffer.alloc(36), code = Buffer.alloc(45 + binary.length + 16);
  deployed.writeUInt32LE(2);
  programData.toBuffer().copy(deployed, 4);
  code.writeUInt32LE(3);
  code.writeBigUInt64LE(80n, 4);
  binary.copy(code, 45);
  const configuration = (record: PublicKey) => Buffer.concat([
    Buffer.from("QSLHCFG3"), seed.toBuffer(), record.toBuffer(), domain, Buffer.from([configBump, 1, 1]),
  ]);
  const policyData = (record: PublicKey, wallet: PublicKey, epoch: string) => Buffer.concat([
    Buffer.from("QSLHPOL1"), config.toBuffer(), record.toBuffer(), wallet.toBuffer(),
    writeU64(epoch), nonce, Buffer.from([policyBump]),
  ]);
  const reviewedPolicy = policyData(owner, originalWallet, "4");
  const cfg = info(configuration(activeOperator));
  const currentPolicy = info(recovered ? policyData(activeOwner, activeWallet, "6") : reviewedPolicy);
  const keyAccount = (raw: Buffer) => info(Buffer.concat([Buffer.from("QSLHKEY1"), raw, hash(raw)]));
  const activeOperatorAccount = keyAccount(activeOperatorRaw);
  const marker = (record: PublicKey) => ({
    address: derive("operator-history", config.toBuffer(), record.toBuffer())[0],
    account: info(Buffer.concat([Buffer.from("QSLHOPR1"), config.toBuffer(), record.toBuffer()])),
  });
  const prior = marker(originalOperator), active = marker(activeOperator);
  const recovery = (
    previousRecord: PublicKey, nextRecord: PublicKey, previousWallet: PublicKey, nextWallet: PublicKey,
    previousEpoch: string, nextEpoch: string, nonce: number,
  ) => ({
    address: derive("recovery", config.toBuffer(), policy.toBuffer(), writeU64(nextEpoch))[0],
    account: info(Buffer.concat([
      Buffer.from("QSLHREC1"), config.toBuffer(), policy.toBuffer(), previousRecord.toBuffer(), nextRecord.toBuffer(),
      previousWallet.toBuffer(), nextWallet.toBuffer(), writeU64(previousEpoch), writeU64(nextEpoch), Buffer.alloc(32, nonce),
    ])),
  });
  const first = recovery(owner, middleOwner, originalWallet, middleWallet, "4", "5", 27);
  const second = recovery(middleOwner, activeOwner, middleWallet, activeWallet, "5", "6", 28);
  const keys = [program, programData, config, policy, owner, originalOperator, vault];
  const value: (AccountInfo<Buffer> | null)[] = [
    info(deployed, UPGRADEABLE_LOADER, true), info(code, UPGRADEABLE_LOADER), cfg, currentPolicy,
    keyAccount(ownerRaw), keyAccount(operatorRaw),
    info(Buffer.concat([Buffer.from("QSLHSOL1"), config.toBuffer(), Buffer.from([vaultBump])])),
  ];
  if (recovered) {
    keys.push(activeOwner, first.address, second.address);
    value.push(keyAccount(recoveredRaw), first.account, second.account);
  }
  keys.push(activeOperator, prior.address, active.address);
  value.push(activeOperatorAccount, prior.account, active.account);
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "isolated-slh-operator-fixture",
    sourceProgramId: key(11).toBase58(), sourceConfigId: key(12).toBase58(),
    successorProgramId: program.toBase58(), successorConfigId: config.toBase58(),
  };
  const target: MigrationTarget = {
    program: program.toBase58(), config: config.toBase58(), policy: policy.toBase58(), vault: vault.toBase58(),
    codeHash: hash(binary), codeLength: binary.length, keyFingerprint: hash(ownerRaw),
    stateHash: migrationStateHash(configuration(originalOperator), reviewedPolicy), protocolVersion: 4, suiteId: 2,
  };
  const review = {
    domain, ownerKeyRecord: owner.toBase58(), operatorKeyRecord: originalOperator.toBase58(),
    operatorFingerprint: hash(operatorRaw),
  };
  const rotation: SlhOperatorRotationContinuation = {
    activeOperatorKeyRecord: activeOperator.toBase58(), activeOperatorFingerprint: hash(activeOperatorRaw),
  };
  if (recovered) rotation.recovery = {
    fromEpoch: "4", toEpoch: "6", activeOwnerKeyRecord: activeOwner.toBase58(), activeOwnerFingerprint: hash(recoveredRaw),
  };
  const requests: { keys: string[]; options: unknown }[] = [];
  const rpc = {
    async getGenesisHash() { return deployment.genesisHash; },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      requests.push({ keys: addresses.map((p) => p.toBase58()), options });
      return { context: { slot: 120 }, value };
    },
  };
  return {
    cfg, target, review, rotation, config, activeOperatorAccount, activeWallet, first, second, prior, active,
    programData, requests, value, reviewedPolicy, keys: keys.map((p) => p.toBase58()),
    verify: () => verifyReviewedSlhMigrationAfterOperatorRotation(rpc, deployment, target, review, SOL_ASSET, rotation, 115),
  };
}

type Fixture = ReturnType<typeof fixture>;

test("operator rotation reconstructs the original commitment with or without two owner recoveries", async () => {
  for (const recovered of [false, true]) {
    const f = fixture(recovered);
    const evidence = await f.verify();
    assert.equal(evidence.finalizedSlot, 120);
    assert.equal(evidence.targetHash, migrationTargetHash(f.target).toString("hex"));
    assert.equal(evidence.ownerKeyRecord, f.review.ownerKeyRecord);
    assert.equal(evidence.operatorKeyRecord, f.review.operatorKeyRecord);
    assert.equal(evidence.programDataId, f.programData.toBase58());
    assert.deepEqual(evidence.operatorRotation, {
      activeOperatorKeyRecord: f.rotation.activeOperatorKeyRecord,
      priorHistoryAddress: f.prior.address.toBase58(), activeHistoryAddress: f.active.address.toBase58(),
    });
    if (recovered) {
      assert.deepEqual(evidence.recovery, {
        fromEpoch: "4", toEpoch: "6", activeOwnerKeyRecord: f.rotation.recovery?.activeOwnerKeyRecord,
        activeWallet: f.activeWallet.toBase58(), receiptAddresses: [f.first.address.toBase58(), f.second.address.toBase58()],
      });
    } else assert.equal(evidence.recovery, undefined);
    assert.deepEqual(f.requests, [{ keys: f.keys, options: { commitment: "finalized", minContextSlot: 115 } }]);
  }
});

test("requires both original and active marker accounts with their exact recognized history contents", async () => {
  const changes: [string, (f: Fixture) => void][] = [
    ["missing original", (f) => { f.value[8] = null; }],
    ["missing active", (f) => { f.value[9] = null; }],
    ["missing both", (f) => { f.value[8] = null; f.value[9] = null; }],
    ["swapped markers", (f) => { f.value[8] = f.active.account; f.value[9] = f.prior.account; }],
    ["foreign owner", (f) => { f.prior.account.owner = key(98); }],
    ["executable marker", (f) => { f.active.account.executable = true; }],
    ["wrong length", (f) => { f.active.account.data = f.active.account.data.subarray(0, 71); }],
    ["wrong tag", (f) => { flip(f.prior.account.data, 0); }],
    ["wrong config", (f) => { flip(f.active.account.data, 8); }],
    ["wrong operator", (f) => { flip(f.active.account.data, 40); }],
  ];
  for (const [name, mutate] of changes) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify(), /operator history/i, name);
  }
  const combined = fixture(true);
  combined.value[9] = null;
  await assert.rejects(combined.verify(), /recovery receipt/i);
});

test("checks the independent active key, committed prior state and exact v4 capability", async () => {
  for (const protocol of [2, 3]) {
    const f = fixture();
    f.target.protocolVersion = protocol;
    await assert.rejects(f.verify(), /does not support reviewed operator rotation/);
    assert.deepEqual(f.requests, []);
  }
  for (const fingerprint of [new Uint8Array(), new Uint8Array(32)]) {
    const f = fixture();
    f.rotation.activeOperatorFingerprint = fingerprint;
    await assert.rejects(f.verify(), /distinct reviewed operator key and fingerprint/);
    assert.deepEqual(f.requests, []);
  }
  const substitutedFingerprint = fixture();
  substitutedFingerprint.rotation.activeOperatorFingerprint = Buffer.alloc(32, 99);
  await assert.rejects(substitutedFingerprint.verify(), /SLH operator key fingerprint/);
  const changedKey = fixture();
  flip(changedKey.activeOperatorAccount.data, 8);
  await assert.rejects(changedKey.verify(), /SLH operator key/);
  const liveCommitment = fixture();
  liveCommitment.target.stateHash = migrationStateHash(liveCommitment.cfg.data, liveCommitment.reviewedPolicy);
  await assert.rejects(liveCommitment.verify(), /state differs from the reviewed commitment/);
  const wrongPointer = fixture();
  flip(wrongPointer.cfg.data, 40);
  await assert.rejects(wrongPointer.verify(), /configuration does not match the reviewed domain and operator/);
});

test("rejects identical active roles and excessive history before reading accounts", async () => {
  const recovered = fixture(true);
  const activeOwner = recovered.rotation.recovery!;
  recovered.rotation.activeOperatorKeyRecord = activeOwner.activeOwnerKeyRecord;
  recovered.rotation.activeOperatorFingerprint = activeOwner.activeOwnerFingerprint;
  await assert.rejects(recovered.verify(), /active owner and operator must use distinct keys/);
  assert.deepEqual(recovered.requests, []);

  const unchanged = fixture();
  unchanged.rotation.activeOperatorKeyRecord = unchanged.review.operatorKeyRecord;
  unchanged.rotation.activeOperatorFingerprint = unchanged.review.operatorFingerprint;
  await assert.rejects(unchanged.verify(), /distinct reviewed operator key and fingerprint/);
  assert.deepEqual(unchanged.requests, []);

  const excessive = fixture(true);
  excessive.rotation.recovery!.toEpoch = "93";
  await assert.rejects(excessive.verify(), /fit in one finalized snapshot/);
  assert.deepEqual(excessive.requests, []);
});
