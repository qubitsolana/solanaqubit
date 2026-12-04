import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PublicKey, type AccountInfo, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { SOL_ASSET, writeU64 } from "../src/quantum/messages.js";
import { verifyReviewedSlhMigrationAfterRecovery } from "../src/quantum/migration-successor-binding.js";
import { migrationStateHash, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { UPGRADEABLE_LOADER } from "../src/quantum/release-preflight.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";

const key = (value: number) => new PublicKey(Buffer.alloc(32, value));
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const flip = (bytes: Buffer, index: number) => { bytes[index] = bytes[index]! ^ 1; };

function fixture() {
  const program = key(13), seed = key(14);
  const domain = Buffer.alloc(32, 15), policyNonce = Buffer.alloc(32, 16);
  const ownerRaw = Buffer.alloc(32, 17), operatorRaw = Buffer.alloc(32, 18);
  const intermediateRaw = Buffer.alloc(32, 19), activeRaw = Buffer.alloc(32, 20);
  const originalWallet = key(21), intermediateWallet = key(22), activeWallet = key(23);
  const derive = (prefix: string, ...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(prefix), ...seeds], program);
  const [config, configBump] = derive("config", seed.toBuffer());
  const [policy, policyBump] = derive("policy", config.toBuffer(), policyNonce);
  const [vault, vaultBump] = derive("sol", config.toBuffer());
  const [owner] = derive("key", ownerRaw), [operator] = derive("key", operatorRaw);
  const [intermediate] = derive("key", intermediateRaw), [active] = derive("key", activeRaw);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const info = (data: Buffer, owner = program, executable = false): AccountInfo<Buffer> => ({
    data, owner, executable, lamports: 1_000_000,
  });
  const binary = Buffer.alloc(128, 24);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(binary);
  const deployed = Buffer.alloc(36);
  deployed.writeUInt32LE(2);
  programData.toBuffer().copy(deployed, 4);
  const code = Buffer.alloc(45 + binary.length + 16);
  code.writeUInt32LE(3);
  code.writeBigUInt64LE(32n, 4);
  binary.copy(code, 45);
  const configuration = Buffer.concat([
    Buffer.from("QSLHCFG3"), seed.toBuffer(), operator.toBuffer(), domain, Buffer.from([configBump, 1, 1]),
  ]);
  const policyState = (record: PublicKey, wallet: PublicKey, epoch: string) => Buffer.concat([
    Buffer.from("QSLHPOL1"), config.toBuffer(), record.toBuffer(), wallet.toBuffer(),
    writeU64(epoch), policyNonce, Buffer.from([policyBump]),
  ]);
  const reviewedPolicy = policyState(owner, originalWallet, "3");
  const activePolicy = policyState(active, activeWallet, "5");
  const keyBytes = (raw: Buffer) => Buffer.concat([Buffer.from("QSLHKEY1"), raw, hash(raw)]);
  const pool = Buffer.concat([Buffer.from("QSLHSOL1"), config.toBuffer(), Buffer.from([vaultBump])]);
  const recoveryReceipt = (
    previousRecord: PublicKey, nextRecord: PublicKey, previousWallet: PublicKey, nextWallet: PublicKey,
    previousEpoch: string, nextEpoch: string, nonce: number,
  ) => {
    const [address] = derive("recovery", config.toBuffer(), policy.toBuffer(), writeU64(nextEpoch));
    const account = info(Buffer.concat([
      Buffer.from("QSLHREC1"), config.toBuffer(), policy.toBuffer(), previousRecord.toBuffer(), nextRecord.toBuffer(),
      previousWallet.toBuffer(), nextWallet.toBuffer(), writeU64(previousEpoch), writeU64(nextEpoch), Buffer.alloc(32, nonce),
    ]));
    return { address, account };
  };
  const one = recoveryReceipt(owner, intermediate, originalWallet, intermediateWallet, "3", "4", 27);
  const two = recoveryReceipt(intermediate, active, intermediateWallet, activeWallet, "4", "5", 28);
  const configAccount = info(configuration), policyAccount = info(activePolicy), activeAccount = info(keyBytes(activeRaw));
  const value: (AccountInfo<Buffer> | null)[] = [
    info(deployed, UPGRADEABLE_LOADER, true), info(code, UPGRADEABLE_LOADER), configAccount, policyAccount,
    info(keyBytes(ownerRaw)), info(keyBytes(operatorRaw)), info(pool), activeAccount, one.account, two.account,
  ];
  const keys = [program, programData, config, policy, owner, operator, vault, active, one.address, two.address]
    .map((p) => p.toBase58());
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "isolated-slh-recovery-fixture",
    sourceProgramId: key(11).toBase58(), sourceConfigId: key(12).toBase58(),
    successorProgramId: program.toBase58(), successorConfigId: config.toBase58(),
  };
  const target: MigrationTarget = {
    program: program.toBase58(), config: config.toBase58(), policy: policy.toBase58(), vault: vault.toBase58(),
    codeHash: hash(binary), stateHash: migrationStateHash(configuration, reviewedPolicy), keyFingerprint: hash(ownerRaw),
    codeLength: binary.length, protocolVersion: 4, suiteId: 2,
  };
  const review = { domain, ownerKeyRecord: owner.toBase58(), operatorKeyRecord: operator.toBase58(), operatorFingerprint: hash(operatorRaw) };
  const continuation = { fromEpoch: "3", toEpoch: "5", activeOwnerKeyRecord: active.toBase58(), activeOwnerFingerprint: hash(activeRaw) };
  const context = { slot: 120 };
  const requests: { keys: string[]; options: unknown }[] = [];
  const rpc = {
    async getGenesisHash() { return deployment.genesisHash; },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      requests.push({ keys: addresses.map((p) => p.toBase58()), options });
      return { context, value };
    },
  };
  return {
    configAccount, policyAccount, activeAccount, one, two, reviewedPolicy, keys, value,
    context, requests, target, review, continuation, programData, activeWallet,
    verify: () => verifyReviewedSlhMigrationAfterRecovery(rpc, deployment, target, review, SOL_ASSET, continuation, 115),
  };
}

type Fixture = ReturnType<typeof fixture>;

test("reconstructs the reviewed policy through two finalized recovery hops in one snapshot", async () => {
  const f = fixture();
  const result = await f.verify();
  assert.equal(result.finalizedSlot, 120);
  assert.equal(result.targetHash, migrationTargetHash(f.target).toString("hex"));
  assert.equal(result.programDataId, f.programData.toBase58());
  assert.equal(result.ownerKeyRecord, f.review.ownerKeyRecord);
  assert.equal(result.operatorKeyRecord, f.review.operatorKeyRecord);
  assert.deepEqual(result.recovery, {
    fromEpoch: "3",
    toEpoch: "5",
    activeOwnerKeyRecord: f.continuation.activeOwnerKeyRecord,
    activeWallet: f.activeWallet.toBase58(),
    receiptAddresses: [f.one.address.toBase58(), f.two.address.toBase58()],
  });
  assert.deepEqual(f.requests, [{ keys: f.keys, options: { commitment: "finalized", minContextSlot: 115 } }]);
});

test("rejects missing, foreign, malformed, or stale recovery observations", async () => {
  const stale = fixture();
  stale.context.slot = 114;
  await assert.rejects(stale.verify());
  const changes: [string, (f: Fixture) => void][] = [
    ["missing first receipt", (f) => { f.value[8] = null; }],
    ["missing second receipt", (f) => { f.value[9] = null; }],
    ["incomplete snapshot", (f) => { f.value.pop(); }],
    ["foreign receipt", (f) => { f.one.account.owner = key(98); }],
    ["executable receipt", (f) => { f.one.account.executable = true; }],
    ["truncated receipt", (f) => { f.two.account.data = f.two.account.data.subarray(0, 247); }],
    ["wrong receipt tag", (f) => { flip(f.two.account.data, 0); }],
    ["wrong receipt config", (f) => { flip(f.one.account.data, 8); }],
    ["wrong receipt policy", (f) => { flip(f.two.account.data, 40); }],
  ];
  for (const [name, mutate] of changes) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify(), /./, name);
  }
});

test("requires consecutive epochs and uninterrupted key and wallet links to the reviewed policy", async () => {
  const changes: [string, (f: Fixture) => void][] = [
    ["first owner does not match original enrollment", (f) => { flip(f.one.account.data, 72); }],
    ["first wallet diverges from original commitment", (f) => { flip(f.one.account.data, 136); }],
    ["key link between hops", (f) => { flip(f.two.account.data, 72); }],
    ["wallet link between hops", (f) => { flip(f.two.account.data, 136); }],
    ["first receipt skips an epoch", (f) => { f.one.account.data.writeBigUInt64LE(5n, 208); }],
    ["current owner diverges from last receipt", (f) => { flip(f.policyAccount.data, 40); }],
    ["current wallet diverges from last receipt", (f) => { flip(f.policyAccount.data, 72); }],
    ["current epoch diverges from last receipt", (f) => { f.policyAccount.data.writeBigUInt64LE(4n, 104); }],
    ["equal start and end epochs", (f) => { f.continuation.fromEpoch = "5"; }],
    ["noncanonical epoch", (f) => { f.continuation.toEpoch = "05"; }],
  ];
  for (const [name, mutate] of changes) {
    const f = fixture();
    mutate(f);
    await assert.rejects(f.verify(), /./, name);
  }
});

test("requires independently reviewed active key bytes and recovery-enabled committed state", async () => {
  const changedFingerprint = fixture();
  changedFingerprint.continuation.activeOwnerFingerprint.fill(99);
  await assert.rejects(changedFingerprint.verify());
  for (const index of [8, 40]) {
    const f = fixture();
    flip(f.activeAccount.data, index);
    await assert.rejects(f.verify());
  }
  const wrongAddress = fixture();
  const replacement = key(98);
  wrongAddress.continuation.activeOwnerKeyRecord = replacement.toBase58();
  replacement.toBuffer().copy(wrongAddress.policyAccount.data, 40);
  replacement.toBuffer().copy(wrongAddress.two.account.data, 104);
  await assert.rejects(wrongAddress.verify());

  const disabled = fixture();
  disabled.configAccount.data[106] = 0;
  disabled.target.stateHash = migrationStateHash(disabled.configAccount.data, disabled.reviewedPolicy);
  await assert.rejects(disabled.verify());
  const relabeled = fixture();
  relabeled.target.protocolVersion = 3;
  await assert.rejects(relabeled.verify());
});
