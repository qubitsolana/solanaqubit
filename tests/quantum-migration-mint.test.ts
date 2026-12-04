import assert from "node:assert/strict";
import { test } from "node:test";
import { PublicKey, type AccountInfo } from "@solana/web3.js";
import { SOLANA_GENESIS } from "../src/network.js";
import { SOL_ASSET } from "../src/quantum/messages.js";
import { readFinalizedMigrationMintDecimals, type MigrationMintRpc } from "../src/quantum/migration-mint.js";
import { TOKEN_PROGRAM } from "../src/vault.js";

const genesis = "isolated-migration-mint-fixture";
const mint = new PublicKey(Buffer.alloc(32, 71));

function mintAccount(decimals = 6): AccountInfo<Buffer> {
  const data = Buffer.alloc(82);
  data[44] = decimals;
  data[45] = 1;
  return { owner: TOKEN_PROGRAM, executable: false, lamports: 1_000_000, data };
}

function fixture({
  observedGenesis = genesis, slot = 46, account = mintAccount(), rpcEndpoint, floor = 40,
}: {
  observedGenesis?: string; slot?: number; account?: AccountInfo<Buffer> | null; rpcEndpoint?: string; floor?: number;
} = {}): MigrationMintRpc & { rpcEndpoint?: string } {
  return {
    rpcEndpoint,
    async getGenesisHash() { return observedGenesis; },
    async getMultipleAccountsInfoAndContext(keys, options) {
      assert.deepEqual(keys, [mint]);
      assert.deepEqual(options, { commitment: "finalized", minContextSlot: floor });
      return { context: { slot }, value: [account] };
    },
  };
}

test("the fenced mint observation uses exact finalized SPL precision and native SOL needs no RPC", async () => {
  assert.equal(await readFinalizedMigrationMintDecimals(genesis, SOL_ASSET), 9);
  await assert.rejects(readFinalizedMigrationMintDecimals(genesis, mint.toBase58()), /finalized RPC observation/);
  const primary = fixture({ rpcEndpoint: "http://primary.invalid/" });
  const witness = fixture({ slot: 51, rpcEndpoint: "http://witness.invalid/", account: mintAccount() });
  const observation = { primary, witness, minContextSlot: 40 };
  assert.equal(await readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), observation), 6);
  assert.equal(await readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), {
    primary: fixture({ floor: 0, account: mintAccount(18) }),
  }), 18);
  await assert.rejects(readFinalizedMigrationMintDecimals(SOLANA_GENESIS["mainnet-beta"], mint.toBase58(), observation), /isolated Solana chain/);
  await assert.rejects(readFinalizedMigrationMintDecimals(genesis, "invalid-mint", observation), /canonical Solana mint/);
  await assert.rejects(readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), {
    ...observation, minContextSlot: -1,
  }), /minimum finalized mint slot/);
});

test("the fenced SPL precision reader fails closed on wrong genesis, stale slot or malformed mint data", async () => {
  const options = { minContextSlot: 40 };
  const read = (primary: MigrationMintRpc) => readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), {
    primary, ...options,
  });
  await assert.rejects(read(fixture({ observedGenesis: "different-isolated-chain" })), /wrong isolated network/);
  await assert.rejects(read(fixture({ slot: 39 })), /stale finalized observation/);
  await assert.rejects(read(fixture({ slot: 40.1 })), /stale finalized observation/);
  await assert.rejects(read(fixture({ account: null })), /finalized classic SPL mint account/);
  for (const account of [
    { ...mintAccount(), owner: new PublicKey(Buffer.alloc(32, 72)) },
    { ...mintAccount(), executable: true },
    { ...mintAccount(), data: Buffer.alloc(165) },
  ]) await assert.rejects(read(fixture({ account })), /finalized classic SPL mint account/);
  for (const offset of [0, 46]) {
    const account = mintAccount();
    account.data.writeUInt32LE(2, offset);
    await assert.rejects(read(fixture({ account })), /finalized classic SPL mint account/);
  }
  const account = mintAccount();
  account.data[45] = 0;
  await assert.rejects(read(fixture({ account })), /finalized classic SPL mint account/);
  await assert.rejects(read(fixture({ account: mintAccount(19) })), /unsupported precision/);
  await assert.rejects(read({
    ...fixture(), async getGenesisHash() { throw new Error("fixture transport detail"); },
  }), { message: "Finalized migration mint evidence is unavailable." });
});

test("a supplied mint witness must be independent and agree on precision", async () => {
  const primary = fixture({ rpcEndpoint: "http://primary.invalid/first" });
  const read = (witness: MigrationMintRpc) => readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), {
    primary, witness, minContextSlot: 40,
  });
  await assert.rejects(read(primary), /independent finalized RPC witness/);
  await assert.rejects(read(fixture({ rpcEndpoint: "http://primary.invalid/second" })), /independent finalized RPC witness/);
  await assert.rejects(read(fixture({ account: mintAccount(5) })), /disagree on finalized migration mint decimals/);
  await assert.rejects(read(fixture({ observedGenesis: "different-isolated-chain" })), /wrong isolated network/);
});

test("each mint observer must reach its own validated finalized slot", async () => {
  const primary = fixture({ floor: 40, slot: 41 });
  const witness = fixture({ floor: 49, slot: 50 });
  const observation = { primary, witness, minContextSlot: 40, witnessMinContextSlot: 49 };
  assert.equal(await readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), observation), 6);
  await assert.rejects(readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), {
    ...observation, witness: fixture({ floor: 49, slot: 48 }),
  }), /stale finalized observation/);

  let genesisReads = 0;
  const unread = { ...fixture(), async getGenesisHash() { genesisReads++; return genesis; } };
  for (const invalid of [{ minContextSlot: -1 }, { witnessMinContextSlot: 49.5 }])
    await assert.rejects(readFinalizedMigrationMintDecimals(genesis, mint.toBase58(), {
      ...observation, primary: unread, witness: { ...unread }, ...invalid,
    }), /invalid minimum finalized mint slot/i);
  assert.equal(genesisReads, 0);
});
