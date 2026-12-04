import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AddressLookupTableProgram, Keypair, SystemProgram, Transaction, TransactionMessage, VersionedTransaction,
} from "@solana/web3.js";
import { projectLegacyArchiveTransaction } from "../src/legacy-cutover-archive.js";
import { normalizeLegacyRpcArchives } from "../src/legacy-rpc-archive.js";
import { legacyArchiveCaptureRequests } from "../src/legacy-rpc-capture-requests.js";
import { assertArchiveProbeCapability } from "../src/legacy-rpc-probe-capabilities.js";

import { archiveRequest, archiveValidatorFixture } from "./archive-validator-support.js";

type CompiledBlock = {
  blockhash: string;
  parentSlot: number;
  previousBlockhash: string;
  transactions: {
    version: "legacy" | number;
    transaction: {
      signatures: string[];
      message: {
        accountKeys: string[];
        addressTableLookups?: { accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }[];
        instructions: { programIdIndex: number; accounts: number[] }[];
      };
    };
    meta: { err: unknown; loadedAddresses: { writable: string[]; readonly: string[] } };
  }[];
};

test("a finalized v0 lookup receipt binds the resolved recipient alongside the signed message", { timeout: 120_000 }, async () => {
  const { connection, genesisResponse, genesisHash, finalized } = await archiveValidatorFixture();

  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  await finalized(await connection.requestAirdrop(payer.publicKey, 2_000_000_000));
  const [createLookup, lookupKey] = AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey, payer: payer.publicKey, recentSlot: await connection.getSlot("finalized"),
  });
  const extendLookup = AddressLookupTableProgram.extendLookupTable({
    authority: payer.publicKey, payer: payer.publicKey, lookupTable: lookupKey, addresses: [recipient],
  });
  const createAndExtend = new Transaction().add(createLookup, extendLookup);
  await finalized(await connection.sendTransaction(createAndExtend, [payer], { preflightCommitment: "confirmed" }));

  const lookup = (await connection.getAddressLookupTable(lookupKey, { commitment: "finalized" })).value;
  assert(lookup);
  assert.deepEqual(lookup.state.addresses.map((address) => address.toBase58()), [recipient.toBase58()]);
  assert((await connection.getSlot("confirmed")) > lookup.state.lastExtendedSlot, "The lookup must be active in a later slot");
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const compiled = new TransactionMessage({
    payerKey: payer.publicKey, recentBlockhash: blockhash,
    instructions: [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: recipient, lamports: 2_000_000 })],
  }).compileToV0Message([lookup]);
  assert.deepEqual(compiled.staticAccountKeys.map((address) => address.toBase58()), [
    payer.publicKey.toBase58(), SystemProgram.programId.toBase58(),
  ]);
  const signed = new VersionedTransaction(compiled);
  signed.sign([payer]);
  const signature = await connection.sendRawTransaction(signed.serialize(), { preflightCommitment: "confirmed" });
  const slot = await finalized(signature);

  const header = await connection.getBlock(slot, {
    commitment: "finalized", transactionDetails: "none", maxSupportedTransactionVersion: 1, rewards: false,
  });
  assert(header);
  const scope = {
    providers: ["local-v0-receipt-a", "local-v0-receipt-b"] as const, genesisHash,
    lower: { slot: header.parentSlot, blockhash: header.previousBlockhash },
    upper: { slot, blockhash: header.blockhash },
  };
  const planned = legacyArchiveCaptureRequests(scope).upperBlock;
  const receipt = await archiveRequest<CompiledBlock>(planned.id, planned.method, planned.params);
  const block = receipt.result;
  assert(block, JSON.stringify(receipt.error));
  const index = block.transactions.findIndex(({ transaction }) => transaction.signatures[0] === signature);
  assert(index >= 0, "The finalized block must contain the submitted signed transaction");
  const entry = block.transactions[index]!;
  assert.equal(entry.version, 0);
  assert.equal(entry.meta.err, null);
  assert.deepEqual(entry.transaction.message.addressTableLookups, [{
    accountKey: lookupKey.toBase58(), writableIndexes: [0], readonlyIndexes: [],
  }]);
  assert.deepEqual(entry.meta.loadedAddresses, { writable: [recipient.toBase58()], readonly: [] });
  assert.equal(entry.transaction.message.instructions[0]?.programIdIndex, 1);
  assert.deepEqual(entry.transaction.message.instructions[0]?.accounts, [0, 2]);
  assertArchiveProbeCapability("v0-lookups", projectLegacyArchiveTransaction(entry), entry, []);

  // Both labels use the isolated validator receipt. Only the paired comparison is under test.
  const first = { provider: scope.providers[0], genesis: genesisResponse, blocks: [receipt] };
  const second = { provider: scope.providers[1], genesis: genesisResponse, blocks: [structuredClone(receipt)] };
  const witnesses = normalizeLegacyRpcArchives(scope, [first, second]);
  assert.deepEqual(witnesses[1].blocks[0]?.transactions[index], entry);

  const changed = second.blocks[0]!.result!.transactions[index]!;
  changed.meta.loadedAddresses.writable[0] = lookupKey.toBase58();
  assert.deepEqual(changed.transaction, entry.transaction);
  assert.throws(() => normalizeLegacyRpcArchives(scope, [first, second]), /disagree on the compiled transaction message/);
});
