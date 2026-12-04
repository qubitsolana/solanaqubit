import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey, type AccountInfo, type GetMultipleAccountsConfig } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../src/network.js";
import {
  captureMigrationCustodyBefore,
  verifyMigrationCustodyTransfer,
} from "../src/quantum/migration-custody.js";
import { encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "../src/quantum/migration.js";
import { MIGRATE, SOL_ASSET, type QuantumCommand, writeU64 } from "../src/quantum/messages.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { outboundReceiptAddress } from "../src/quantum/vault.js";
import { discriminator, TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));
const account = (owner: PublicKey, data: Buffer, lamports = 1): AccountInfo<Buffer> => ({
  executable: false, owner, data, lamports,
});

function fixture(native = true) {
  const sourceProgram = key(11), sourceConfig = key(12);
  const successorProgram = key(13), successorConfig = key(14);
  const asset = native ? new PublicKey(SOL_ASSET) : key(15);
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "local-custody-fixture",
    sourceProgramId: sourceProgram.toBase58(), sourceConfigId: sourceConfig.toBase58(),
    successorProgramId: successorProgram.toBase58(), successorConfigId: successorConfig.toBase58(),
  };
  const [sourceSol, sourceBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), sourceConfig.toBuffer()], sourceProgram,
  );
  const [successorSol] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), successorConfig.toBuffer()], successorProgram,
  );
  const sourceVault = native ? sourceSol : tokenAddress(sourceConfig, asset);
  const successorVault = native ? successorSol : tokenAddress(successorConfig, asset);
  const target: MigrationTarget = {
    program: deployment.successorProgramId, config: deployment.successorConfigId,
    policy: key(16).toBase58(), vault: successorVault.toBase58(),
    codeHash: Buffer.alloc(32, 17), stateHash: Buffer.alloc(32, 18),
    keyFingerprint: Buffer.alloc(32, 19), codeLength: 5, protocolVersion: 2, suiteId: 3,
  };
  const command: QuantumCommand = {
    kind: MIGRATE, policy: key(20).toBase58(), epoch: "2", nonce: Buffer.alloc(32, 21),
    asset: asset.toBase58(), amount: native ? "50" : "9007199254740993",
    destination: target.vault, nextKey: target.program,
    nextKeyHash: migrationTargetHash(target), expiresAt: "100",
  };
  const receiptKey = outboundReceiptAddress(sourceProgram, sourceConfig, command.nonce);
  const rawReceipt = account(sourceProgram, Buffer.concat([
    discriminator("account", "MigrationReceipt"), sourceConfig.toBuffer(),
    new PublicKey(command.policy).toBuffer(), Buffer.from(command.nonce), asset.toBuffer(),
    writeU64(command.amount), encodeMigrationTarget(target),
  ]));
  const solPoolData = Buffer.concat([
    discriminator("account", "SolPool"), sourceConfig.toBuffer(), Buffer.from([sourceBump]),
  ]);
  function tokenPool(config: PublicKey, atoms: bigint) {
    const data = Buffer.alloc(165);
    asset.toBuffer().copy(data, 0);
    config.toBuffer().copy(data, 32);
    data.writeBigUInt64LE(atoms, 64);
    data[108] = 1;
    return account(TOKEN_PROGRAM, data);
  }
  const amount = BigInt(command.amount);
  const source = native ? account(sourceProgram, solPoolData, 83) : tokenPool(sourceConfig, amount + 33n);
  const successor = native ? account(successorProgram, Buffer.alloc(0), 10) : tokenPool(successorConfig, 10n);
  const value: (AccountInfo<Buffer> | null)[] = [source, successor, null];
  const context = { slot: 90 };
  const requests: { keys: string[]; options: unknown }[] = [];
  const rpc = {
    async getGenesisHash() { return deployment.genesisHash; },
    async getMultipleAccountsInfoAndContext(keys: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      requests.push({ keys: keys.map((k) => k.toBase58()), options });
      return { context, value };
    },
  };
  function transfer() {
    context.slot++;
    value[2] = rawReceipt;
    if (native) {
      source.lamports -= Number(amount);
      successor.lamports += Number(amount);
    } else {
      source.data.writeBigUInt64LE(source.data.readBigUInt64LE(64) - amount, 64);
      successor.data.writeBigUInt64LE(successor.data.readBigUInt64LE(64) + amount, 64);
    }
  }
  return {
    deployment, target, command, rawReceipt, context, requests, rpc,
    source, successor, value, transfer,
    keys: [sourceVault, successorVault, receiptKey].map((k) => k.toBase58()),
    before: () => captureMigrationCustodyBefore(rpc, deployment, command, target, 85),
    verify: (baseline: Awaited<ReturnType<typeof captureMigrationCustodyBefore>>) =>
      verifyMigrationCustodyTransfer(rpc, deployment, command, target, baseline),
  };
}

test("reads both SOL pools and the exact receipt in one finalized call per observation", async () => {
  const f = fixture();
  const before = await f.before();
  f.transfer();
  const confirmed = await f.verify(before);
  assert.equal(confirmed?.receipt.finalizedSlot, 91);
  assert.equal(confirmed?.receipt.address, f.keys[2]);
  assert.deepEqual([before.source.atoms, before.successor.atoms], ["83", "10"]);
  assert.deepEqual([confirmed?.after.source.atoms, confirmed?.after.successor.atoms], ["33", "60"]);
  assert.deepEqual(f.requests, [
    { keys: f.keys, options: { commitment: "finalized", minContextSlot: 85 } },
    { keys: f.keys, options: { commitment: "finalized", minContextSlot: 91 } },
  ]);
});

test("requires finalized absence before submission and an exact later receipt", async () => {
  const f = fixture();
  const before = await f.before();
  await assert.rejects(f.verify(before), /stale finalized context/);
  f.context.slot++;
  assert.equal(await f.verify(before), null);
  f.transfer();
  await assert.rejects(f.before(), /already exists at the baseline/);
  f.rawReceipt.data[136]! ^= 1;
  await assert.rejects(f.verify(before), /does not match the reviewed transfer/);
});

test("observes classic SPL u64 amounts without losing precision", async () => {
  const f = fixture(false);
  const before = await f.before();
  f.transfer();
  const confirmed = await f.verify(before);
  assert.equal(confirmed?.receipt.amount, "9007199254740993");
  assert.equal(before.source.atoms, "9007199254741026");
  assert.equal(confirmed?.after.source.atoms, "33");
  assert.equal(confirmed?.after.successor.atoms, "9007199254741003");
  assert.deepEqual(f.requests[1]?.keys, f.keys);
});

test("rejects either wrong delta or a substituted baseline after a valid receipt", async () => {
  const f = fixture();
  const before = await f.before();
  f.transfer();
  await assert.rejects(f.verify({ ...before, planHash: "different" }), /different migration plan/);
  await assert.rejects(f.verify({ ...before, source: { ...before.source, address: f.keys[1]! } }), /different migration plan/);
  f.source.lamports++;
  await assert.rejects(f.verify(before), /deltas differ/);
  f.source.lamports--;
  f.successor.lamports--;
  await assert.rejects(f.verify(before), /deltas differ/);
});

test("checks source SOL pool state and rejects missing, wrong-owner or imprecise accounts", async () => {
  const f = fixture();
  f.source.data[40]! ^= 1;
  await assert.rejects(f.before(), /source SOL pool state/);
  f.source.data[40]! ^= 1;
  f.source.lamports = Number.MAX_SAFE_INTEGER + 1;
  await assert.rejects(f.before(), /imprecise SOL/);
  f.source.lamports = 83;
  f.successor.owner = key(22);
  await assert.rejects(f.before(), /SOL custody account/);
  f.value[0] = null;
  await assert.rejects(f.before(), /Missing custody/);
});

test("rejects classic SPL pools with the wrong program, mint, authority or active state", async () => {
  const f = fixture(false);
  const data = Buffer.from(f.successor.data);
  for (const offset of [0, 32, 108]) {
    f.successor.data = Buffer.from(data);
    f.successor.data[offset]! ^= 1;
    await assert.rejects(f.before(), /Invalid classic SPL custody/);
  }
  f.successor.data = data;
  f.successor.owner = key(22);
  await assert.rejects(f.before(), /Invalid classic SPL custody/);
});

test("rejects delegated or closeable SPL custody in either pool", async () => {
  const f = fixture(false);
  for (const pool of [f.source, f.successor]) {
    for (const offset of [72, 121, 129]) {
      pool.data[offset] = 1;
      await assert.rejects(f.before(), /delegate or close authority/);
      pool.data[offset] = 0;
    }
  }
});

test("rejects a public or mismatched cluster and an unpinned destination", async () => {
  const f = fixture();
  f.rpc.getGenesisHash = async () => "different-local";
  await assert.rejects(f.before(), /wrong network/);
  f.deployment.genesisHash = SOLANA_GENESIS["mainnet-beta"];
  await assert.rejects(f.before(), /isolated Solana chain/);
  f.deployment.genesisHash = "local-custody-fixture";
  f.target.program = key(22).toBase58();
  await assert.rejects(f.before(), /pinned deployments/);
  assert.equal(f.requests.length, 0);
});
