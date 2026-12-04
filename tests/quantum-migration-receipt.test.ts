import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey, SystemProgram, type GetAccountInfoConfig } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { MIGRATE, SOL_ASSET, type QuantumCommand } from "../src/quantum/messages.js";
import {
  encodeMigrationTarget,
  migrationTargetHash,
  type MigrationTarget,
} from "../src/quantum/migration.js";
import { findFinalizedMigrationReceipt } from "../src/quantum/migration-receipt.js";
import { discriminator } from "../src/vault.js";

const key = (value: number) => new PublicKey(Buffer.alloc(32, value));

function fixture() {
  const source = {
    genesisHash: SOLANA_GENESIS["mainnet-beta"],
    programId: key(1).toBase58(),
    configId: key(2).toBase58(),
  };
  const [pool] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), key(6).toBuffer()],
    key(5),
  );
  const target: MigrationTarget = {
    program: key(5).toBase58(),
    config: key(6).toBase58(),
    policy: key(7).toBase58(),
    vault: pool.toBase58(),
    codeHash: Buffer.alloc(32, 8),
    stateHash: Buffer.alloc(32, 9),
    keyFingerprint: Buffer.alloc(32, 10),
    codeLength: 5000,
    protocolVersion: 2,
    suiteId: 3,
  };
  const nonce = Buffer.alloc(32, 4);
  const command: QuantumCommand = {
    kind: MIGRATE,
    policy: key(3).toBase58(),
    epoch: "2",
    nonce,
    asset: SOL_ASSET,
    amount: "9007199254740993",
    destination: target.vault,
    nextKey: target.program,
    nextKeyHash: migrationTargetHash(target),
    expiresAt: "1",
  };
  const data = Buffer.alloc(376);
  discriminator("account", "MigrationReceipt").copy(data);
  key(2).toBuffer().copy(data, 8);
  key(3).toBuffer().copy(data, 40);
  nonce.copy(data, 72);
  new PublicKey(SOL_ASSET).toBuffer().copy(data, 104);
  data.writeBigUInt64LE(BigInt(command.amount), 136);
  encodeMigrationTarget(target).copy(data, 144);
  const [address] = PublicKey.findProgramAddressSync(
    [Buffer.from("out"), key(2).toBuffer(), nonce],
    key(1),
  );
  const account = {
    executable: false,
    owner: key(1),
    data,
    lamports: 1,
    rentEpoch: 0,
  };
  const snapshot = {
    context: { slot: 120 },
    value: account as typeof account | null,
  };
  const requests: { address: string; config: unknown }[] = [];
  const rpc = {
    async getGenesisHash(): Promise<string> {
      return source.genesisHash;
    },
    async getAccountInfoAndContext(address: PublicKey, config?: GetAccountInfoConfig | string) {
      requests.push({ address: address.toBase58(), config });
      return snapshot;
    },
  };
  const read = () => findFinalizedMigrationReceipt(rpc, source, command, target, 115);
  return { source, command, target, account, snapshot, address, rpc, requests, read };
}

test("reads the migration PDA at finalized commitment and reports only finalized absence", async () => {
  const f = fixture();
  assert.deepEqual(await f.read(), {
    address: f.address.toBase58(),
    finalizedSlot: 120,
    genesisHash: f.source.genesisHash,
    sourceProgramId: f.source.programId,
    sourceConfigId: f.source.configId,
    policy: f.command.policy,
    asset: f.command.asset,
    amount: f.command.amount,
    targetHash: migrationTargetHash(f.target).toString("hex"),
  });
  assert.deepEqual(f.requests, [{
    address: f.address.toBase58(),
    config: { commitment: "finalized", minContextSlot: 115 },
  }]);
  f.snapshot.value = null;
  assert.equal(await f.read(), null);
  f.snapshot.context.slot = 114;
  await assert.rejects(f.read());
});

test("rejects a receipt read from another cluster before requesting the account", async () => {
  const f = fixture();
  f.rpc.getGenesisHash = async () => SOLANA_GENESIS.devnet;
  await assert.rejects(f.read());
  assert.equal(f.requests.length, 0);
});

test("a prefunded system account at the receipt PDA is absent until initialized", async () => {
  const f = fixture();
  const placeholder = { ...f.account, owner: SystemProgram.programId, data: Buffer.alloc(0) };
  f.snapshot.value = placeholder;
  assert.equal(await f.read(), null);
  for (const invalid of [
    { ...placeholder, owner: key(1) },
    { ...placeholder, executable: true },
    { ...placeholder, data: Buffer.alloc(1) },
  ]) {
    f.snapshot.value = invalid;
    await assert.rejects(f.read(), /does not match the reviewed transfer/);
  }
  f.snapshot.value = f.account;
  assert.equal((await f.read())?.address, f.address.toBase58());
});

test("rejects an ordinary payout or malformed account at the same out PDA", async () => {
  const f = fixture();
  const ordinaryPayout = Buffer.alloc(177);
  discriminator("account", "Receipt").copy(ordinaryPayout);
  f.account.data.copy(ordinaryPayout, 8, 8, 136);
  key(11).toBuffer().copy(ordinaryPayout, 136);
  ordinaryPayout.writeBigUInt64LE(BigInt(f.command.amount), 168);
  ordinaryPayout[176] = 1;
  const receipt = Buffer.from(f.account.data);
  f.account.data = ordinaryPayout;
  await assert.rejects(f.read());
  f.account.data = Buffer.concat([ordinaryPayout, Buffer.alloc(376 - ordinaryPayout.length)]);
  await assert.rejects(f.read());
  f.account.data = receipt.subarray(0, receipt.length - 1);
  await assert.rejects(f.read());
  f.account.data = receipt;
  f.account.owner = key(11);
  await assert.rejects(f.read());
  f.account.owner = key(1);
  f.account.executable = true;
  await assert.rejects(f.read());
});

test("rejects changes to any source identity, amount or committed successor field", async () => {
  const f = fixture();
  const receipt = Buffer.from(f.account.data);
  for (const offset of [8, 40, 72, 104, 136, 144, 176, 208, 240, 272, 304, 336, 368, 372, 374]) {
    f.account.data = Buffer.from(receipt);
    f.account.data.writeUInt8(receipt.readUInt8(offset) ^ 1, offset);
    await assert.rejects(f.read(), `changed receipt byte ${offset}`);
  }
});

test("rejects an inconsistent commitment and a noncanonical vault before reading RPC", async () => {
  const f = fixture();
  const rpc = {
    async getGenesisHash(): Promise<string> {
      assert.fail("An invalid migration plan should not query the network.");
    },
    async getAccountInfoAndContext() {
      assert.fail("An invalid migration plan should not read the receipt.");
    },
  };
  await assert.rejects(
    findFinalizedMigrationReceipt(rpc, f.source, {
      ...f.command,
      nextKeyHash: Buffer.alloc(32),
    }, f.target),
    /Invalid reviewed migration command/,
  );
  const target = { ...f.target, vault: key(11).toBase58() };
  await assert.rejects(
    findFinalizedMigrationReceipt(rpc, f.source, {
      ...f.command,
      destination: target.vault,
      nextKeyHash: migrationTargetHash(target),
    }, target),
    /Invalid successor vault/,
  );
});
