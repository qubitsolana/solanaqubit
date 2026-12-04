import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AccountRole, address, appendTransactionMessageInstruction, blockhash, createTransactionMessage,
  generateKeyPairSigner, getBase64EncodedWireTransaction, getSignatureFromTransaction,
  setTransactionMessageConfig, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { verifyLegacyCustodyQuietInterval } from "../src/legacy-custody-transfer.js";
import { projectLegacyArchiveTransaction } from "../src/legacy-cutover-archive.js";
import { readLegacyEscrowEvents } from "../src/legacy-escrow-events.js";
import { readLegacyWithdrawalEvents } from "../src/legacy-withdrawal-events.js";
import { normalizeLegacyRpcArchives } from "../src/legacy-rpc-archive.js";
import { legacyArchiveCaptureRequests } from "../src/legacy-rpc-capture-requests.js";
import { assertArchiveProbeCapability } from "../src/legacy-rpc-probe-capabilities.js";
import { TOKEN_PROGRAM } from "../src/vault.js";
import { legacyTransferUnitFixture } from "../tests/legacy-custody-transfer-fixture.js";

import { archiveRequest, archiveValidatorFixture } from "./archive-validator-support.js";

type CompiledBlock = {
  blockhash: string;
  parentSlot: number;
  previousBlockhash: string;
  transactions: {
    version: number | "legacy";
    transaction: { signatures: string[]; message: Record<string, unknown> };
    meta: { err: unknown };
  }[];
};

test("a real finalized block preserves v1 custody archive receipts and inline config", { timeout: 90000 }, async () => {
  const { connection, genesisResponse, genesisHash, finalized } = await archiveValidatorFixture();

  const payer = await generateKeyPairSigner();
  const recipient = Keypair.generate().publicKey;
  await finalized(await connection.requestAirdrop(new PublicKey(payer.address), 2_000_000_000));
  const latest = await connection.getLatestBlockhash("confirmed");
  const transfer = SystemProgram.transfer({ fromPubkey: new PublicKey(payer.address), toPubkey: recipient, lamports: 2_000_000 });
  const configured = setTransactionMessageConfig({
    computeUnitLimit: 40_000, loadedAccountsDataSizeLimit: 2_000_000, priorityFeeLamports: 1_000n,
  }, createTransactionMessage({ version: 1 }));
  const paying = setTransactionMessageFeePayerSigner(payer, configured);
  const lifetime = setTransactionMessageLifetimeUsingBlockhash({
    blockhash: blockhash(latest.blockhash), lastValidBlockHeight: BigInt(latest.lastValidBlockHeight),
  }, paying);
  const message = appendTransactionMessageInstruction({
    programAddress: address(transfer.programId.toBase58()),
    accounts: [{ address: payer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: address(recipient.toBase58()), role: AccountRole.WRITABLE }],
    data: transfer.data,
  }, lifetime);
  const signed = await signTransactionMessageWithSigners(message);
  const signature = await connection.sendRawTransaction(Buffer.from(getBase64EncodedWireTransaction(signed), "base64"), {
    preflightCommitment: "confirmed",
  });
  assert.equal(signature, getSignatureFromTransaction(signed));
  const slot = await finalized(signature);

  const options = { encoding: "json", commitment: "finalized", transactionDetails: "full", rewards: false };
  const narrow = await archiveRequest<CompiledBlock>(slot, "getBlock", [slot, { ...options, maxSupportedTransactionVersion: 0 }]);
  assert.equal(narrow.error?.code, -32015);
  const response = await archiveRequest<CompiledBlock>(slot, "getBlock", [slot, { ...options, maxSupportedTransactionVersion: 1 }]);
  const block = response.result;
  assert(block, JSON.stringify(response.error));
  const index = block.transactions.findIndex(({ transaction }) => transaction.signatures[0] === signature);
  assert(index >= 0, "Finalized block must retain the signature over the submitted v1 bytes");
  const transaction = block.transactions[index]!;
  assert.equal(transaction.version, 1);
  assert.equal(transaction.meta.err, null);
  assert.equal(Object.hasOwn(transaction.transaction.message, "addressTableLookups"), false);
  assert.deepEqual(transaction.transaction.message.transactionConfig, {
    computeUnitLimit: 40_000, loadedAccountsDataSizeLimit: 2_000_000, priorityFee: 1_000, heapSize: null,
  });
  assertArchiveProbeCapability("v1", projectLegacyArchiveTransaction(transaction), transaction, []);

  const sourceProgram = Keypair.generate().publicKey.toBase58();
  const mint = Keypair.generate().publicKey.toBase58();
  const scope = { programId: sourceProgram, mint, instance: recipient.toBase58(), instanceSeed: payer.address };
  assert.deepEqual(readLegacyEscrowEvents(transaction, slot, index, scope), []);
  assert.deepEqual(readLegacyWithdrawalEvents(transaction, slot, index, { ...scope, tokenProgram: TOKEN_PROGRAM.toBase58() }), []);

  const archive = {
    providers: ["local-receipt-a", "local-receipt-b"] as const, genesisHash,
    lower: { slot: block.parentSlot, blockhash: block.previousBlockhash },
    upper: { slot, blockhash: block.blockhash },
  };
  const planned = legacyArchiveCaptureRequests(archive).upperBlock;
  assert.equal(planned.params[1].maxSupportedTransactionVersion, 1);
  const plannedBlock = await archiveRequest<CompiledBlock>(planned.id, planned.method, planned.params);
  // Both inputs come from the same isolated node. This only exercises the archived wire shape.
  const witnesses = normalizeLegacyRpcArchives(archive, archive.providers.map((provider) => ({
    provider, genesis: genesisResponse, blocks: [plannedBlock],
  })));
  assert.deepEqual(witnesses[0].blocks[0]?.transactions[index], transaction);
  const inconsistent = structuredClone(plannedBlock);
  const inconsistentKeys = inconsistent.result?.transactions[index]?.transaction.message.accountKeys;
  assert(Array.isArray(inconsistentKeys));
  const recipientIndex = inconsistentKeys.indexOf(recipient.toBase58());
  assert(recipientIndex >= 0);
  inconsistentKeys[recipientIndex] = Keypair.generate().publicKey.toBase58();
  assert.throws(() => normalizeLegacyRpcArchives(archive, [
    { provider: archive.providers[0], genesis: genesisResponse, blocks: [plannedBlock] },
    { provider: archive.providers[1], genesis: genesisResponse, blocks: [inconsistent] },
  ]), /disagree on the compiled transaction message/);

  const { payment, receiver } = legacyTransferUnitFixture();
  payment.escrowThrough = archive.lower;
  payment.deposit.archive = archive;
  receiver.genesisHash = genesisHash;
  assert.match(verifyLegacyCustodyQuietInterval(payment, receiver, archive.lower, archive.upper, witnesses), /^[a-f0-9]{64}$/);
  assert.throws(() => verifyLegacyCustodyQuietInterval(payment, { ...receiver, configId: recipient.toBase58() },
    archive.lower, archive.upper, witnesses), /custody or vault state was writable/);
});
