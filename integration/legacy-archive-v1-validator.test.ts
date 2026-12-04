import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import {
  AccountRole, address, appendTransactionMessageInstruction, blockhash, createTransactionMessage,
  generateKeyPairSigner, getBase64EncodedWireTransaction, getSignatureFromTransaction,
  setTransactionMessageConfig, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
} from "@solana/kit";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { verifyLegacyCustodyQuietInterval } from "../src/legacy-custody-transfer.js";
import { readLegacyEscrowEvents } from "../src/legacy-escrow-events.js";
import { readLegacyWithdrawalEvents } from "../src/legacy-withdrawal-events.js";
import { normalizeLegacyRpcArchives } from "../src/legacy-rpc-archive.js";
import { legacyArchiveCaptureRequests } from "../src/legacy-rpc-capture-requests.js";
import { assertSolanaGenesis } from "../src/network.js";
import { TOKEN_PROGRAM } from "../src/vault.js";
import { legacyTransferUnitFixture } from "../tests/legacy-custody-transfer-fixture.js";

const rpc = "http://127.0.0.1:18991";
type Envelope<T> = { jsonrpc: "2.0"; id: string | number; result?: T; error?: { code: number; message: string } };

async function request<T>(id: string | number, method: string, params: readonly unknown[] = []) {
  const response = await fetch(rpc, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.ok, true);
  return await response.json() as Envelope<T>;
}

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
  const connection = new Connection(rpc, "finalized");
  const genesisResponse = await request<string>("genesis", "getGenesisHash");
  assert(genesisResponse.result);
  const genesisHash = genesisResponse.result;
  assertSolanaGenesis("localnet", genesisHash);

  async function finalized(signature: string): Promise<number> {
    const deadline = Date.now() + 40000;
    while (Date.now() < deadline) {
      const status = (await connection.getSignatureStatuses([signature])).value[0];
      if (status?.err) throw new Error(`The isolated transaction failed: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === "finalized") return status.slot;
      await setTimeout(200);
    }
    throw new Error("The isolated v1 fixture did not finalize.");
  }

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
  const narrow = await request<CompiledBlock>(slot, "getBlock", [slot, { ...options, maxSupportedTransactionVersion: 0 }]);
  assert.equal(narrow.error?.code, -32015);
  const response = await request<CompiledBlock>(slot, "getBlock", [slot, { ...options, maxSupportedTransactionVersion: 1 }]);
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
  const plannedBlock = await request<CompiledBlock>(planned.id, planned.method, planned.params);
  // Both inputs come from the same isolated node. This only exercises the archived wire shape.
  const witnesses = normalizeLegacyRpcArchives(archive, archive.providers.map((provider) => ({
    provider, genesis: genesisResponse, blocks: [plannedBlock],
  })));
  assert.deepEqual(witnesses[0].blocks[0]?.transactions[index], transaction);

  const { payment, receiver } = legacyTransferUnitFixture();
  payment.escrowThrough = archive.lower;
  payment.deposit.archive = archive;
  receiver.genesisHash = genesisHash;
  assert.match(verifyLegacyCustodyQuietInterval(payment, receiver, archive.lower, archive.upper, witnesses), /^[a-f0-9]{64}$/);
  assert.throws(() => verifyLegacyCustodyQuietInterval(payment, { ...receiver, configId: recipient.toBase58() },
    archive.lower, archive.upper, witnesses), /custody or vault state was writable/);
});
