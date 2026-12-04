import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  type LegacyDepositCutoverEvidence,
  type LegacyDepositCutoverReview,
  legacyDepositCutoverApprovalMessage,
  verifyLegacyDepositCutover,
} from "../src/legacy-deposit-cutover.js";
import { legacyDepositEventId } from "../src/legacy-deposit-credit.js";
import { encode58 } from "../src/vault.js";
import type { Snapshot } from "../src/migration.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));
const signature = (byte: number) => encode58(Buffer.alloc(64, byte));
const tag = Buffer.from("e445a52e51cb9a1d", "hex");
const program = key(8);
const seed = key(9);
const mint = key(10);
const depositor = key(11);
const recipient = key(12);
const authority = key(13);
const channelMint = key(14);
const payer = key(15);
const mintAuthority = key(16);
const other = key(17);
const memo = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
const token = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const associated = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const [instance] = PublicKey.findProgramAddressSync(
  [Buffer.from("instance"), seed.toBuffer()], program,
);
const [allowed, bump] = PublicKey.findProgramAddressSync(
  [Buffer.from("allowed_mint"), instance.toBuffer(), mint.toBuffer()], program,
);
const [eventAuthority] = PublicKey.findProgramAddressSync([Buffer.from("event_authority")], program);
const [recipientAta] = PublicKey.findProgramAddressSync(
  [recipient.toBuffer(), token.toBuffer(), channelMint.toBuffer()], associated,
);

function u64(value: bigint) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function escrowTransaction(net: bigint, kind: "deposit" | "pause" | "reopen", sig: string) {
  const keys = [payer, depositor, instance, mint, allowed, other, SystemProgram.programId, token,
    eventAuthority, program, authority, recipient].map((x) => x.toBase58());
  const index = (address: PublicKey) => keys.indexOf(address.toBase58());
  const wire = (accounts: PublicKey[], data: Buffer, stackHeight: number) => ({
    programIdIndex: index(program),
    accounts: accounts.map(index),
    data: encode58(data),
    stackHeight,
  });
  const flags = Buffer.from([kind === "pause" ? 1 : 0, 0]);
  const instruction = kind === "deposit"
    ? wire(
      [payer, depositor, instance, mint, allowed, other, other, SystemProgram.programId, token, other, eventAuthority, program],
      Buffer.concat([Buffer.from([6]), u64(100n), Buffer.from([1]), recipient.toBuffer()]), 1,
    )
    : wire([payer, authority, instance, mint, allowed, eventAuthority, program],
      Buffer.concat([Buffer.from([2]), flags]), 1);
  const layout = kind === "deposit"
    ? [Buffer.from([6]), seed.toBuffer(), depositor.toBuffer(), u64(net), recipient.toBuffer(), mint.toBuffer()]
    : [Buffer.from([2]), seed.toBuffer(), mint.toBuffer(), flags];
  return {
    version: "legacy",
    transaction: { signatures: [sig], message: { accountKeys: keys, instructions: [instruction] } },
    meta: { err: null, innerInstructions: [{ index: 0, instructions: [
      wire([eventAuthority], Buffer.concat([tag, ...layout]), 2),
    ] }] },
  };
}

function fixture() {
  const lower = { slot: 101, blockhash: key(22).toBase58() };
  const upper = { slot: 110, blockhash: key(23).toBase58() };
  const genesisHash = key(24).toBase58();
  const sourceSignature = signature(30);
  const pauseSignature = signature(31);
  const privateSignature = signature(32);
  const through = { slot: 81, blockhash: key(25).toBase58() };
  const review: LegacyDepositCutoverReview = {
    escrow: {
      programId: program.toBase58(), instance: instance.toBase58(),
      instanceSeed: seed.toBase58(), releaseSha256: "a".repeat(64),
    },
    archive: { providers: ["primary", "witness"], genesisHash, lower, upper },
    channel: { provider: "channel-archive", genesisHash: key(26).toBase58(), through },
    mints: [{
      mint: mint.toBase58(),
      escrowTokenProgram: token.toBase58(),
      escrowDecimals: 6,
      channelMint: channelMint.toBase58(),
      tokenProgram: token.toBase58(),
      mintAuthority: mintAuthority.toBase58(),
      pause: { signature: pauseSignature, slot: upper.slot, transactionIndex: 1, instructionIndex: 0, innerIndex: null },
    }],
  };
  const block = {
    ...upper, parentSlot: lower.slot, previousBlockhash: lower.blockhash,
    transactions: [escrowTransaction(98n, "deposit", sourceSignature), escrowTransaction(0n, "pause", pauseSignature)],
  };
  const allowedData = Buffer.alloc(54);
  allowedData.set([2, bump, 1, 0, 6]);
  allowedData.set(token.toBytes(), 5);
  const gate = {
    mint: mint.toBase58(), slot: 110, owner: program.toBase58(), address: allowed.toBase58(),
    data: allowedData.toString("base64"),
  };
  const sourceEventId = legacyDepositEventId({
    signature: sourceSignature, instructionIndex: 0, innerIndex: null,
  });
  const credit = {
    sourceEventId,
    slot: 78,
    transaction: {
      slot: 78,
      version: "legacy",
      meta: { err: null, innerInstructions: [] },
      transaction: {
        signatures: [privateSignature],
        message: {
          header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 },
          accountKeys: [mintAuthority, channelMint, recipientAta, token, memo].map((x) => x.toBase58()),
          instructions: [
            { programIdIndex: 4, accounts: [], data: encode58(Buffer.from(`private_channel:mint-idempotency:${sourceEventId}`)) },
            { programIdIndex: 3, accounts: [1, 2, 0], data: encode58(Buffer.concat([Buffer.from([7]), u64(98n)])) },
          ],
        },
      },
    },
  };
  const evidence: LegacyDepositCutoverEvidence = {
    archives: [
      { provider: "primary", genesisHash, blocks: [structuredClone(block)] },
      { provider: "witness", genesisHash, blocks: [structuredClone(block)] },
    ],
    gates: [{ ...gate, provider: "primary" }, { ...gate, provider: "witness" }],
    escrowCommittedSlot: 111,
    channel: { ...review.channel, credits: [credit] },
  };
  return { review, evidence, sourceSignature, pauseSignature, block, credit };
}

test("checks the net credit for a deposit before the pause in the same finalized block", () => {
  const { review, evidence } = fixture();
  const result = verifyLegacyDepositCutover(review, evidence);
  assert.equal(result.verifiedDeposits, 1);
  assert.equal(result.escrowCutoffSlot, 110);
  assert.equal(result.channelCutoffSlot, 81);
  assert.match(result.evidenceSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    verifyLegacyDepositCutover(review, { ...evidence, archives: [evidence.archives[1], evidence.archives[0]] }),
    result,
  );
  const parent = review.archive.upper;
  const later = { slot: 113, blockhash: key(27).toBase58() };
  review.archive.upper = later;
  for (const archive of evidence.archives)
    archive.blocks.push({ ...later, parentSlot: parent.slot, previousBlockhash: parent.blockhash, transactions: [] });
  evidence.gates[1]!.slot = later.slot;
  evidence.escrowCommittedSlot = later.slot;
  assert.equal(verifyLegacyDepositCutover(review, evidence).verifiedDeposits, 1);
});

test("checks both archives agree on the net amount and a matching finalized private credit exists", () => {
  const { review, evidence, sourceSignature } = fixture();
  evidence.archives[1].blocks[0]!.transactions[0] = escrowTransaction(97n, "deposit", sourceSignature);
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /providers disagree/);
  evidence.archives[1].blocks[0]!.transactions[0] = escrowTransaction(98n, "deposit", sourceSignature);
  evidence.channel.credits = [];
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /lacks a verified private credit/);
});

test("rejects deposits later in the pause slot, later reopening, and a stale gate or indexer", () => {
  const { review, evidence, block } = fixture();
  const pause = review.mints[0]!.pause;
  pause.transactionIndex = 0;
  for (const archive of evidence.archives) archive.blocks[0]!.transactions.reverse();
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /deposit occurred after/);
  pause.transactionIndex = 1;
  for (const archive of evidence.archives)
    archive.blocks[0]!.transactions = [...block.transactions, escrowTransaction(0n, "reopen", signature(33))];
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /mint reopened/);
  for (const archive of evidence.archives) archive.blocks[0]!.transactions = block.transactions;
  evidence.gates[0]!.slot = 109;
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /gate read is missing, stale, or misbound/);
  evidence.gates[0]!.slot = 111;
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /gate read is missing, stale, or misbound/);
  evidence.gates[0]!.slot = 110;
  evidence.escrowCommittedSlot = 109;
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /indexer has not committed/);
});

test("offline verifier emits a cutoff and an approval message bound to the v2 snapshot", async (t) => {
  const { review, evidence } = fixture();
  const result = verifyLegacyDepositCutover(review, evidence);
  const snapshot: Snapshot = {
    format: "qubit-balance-snapshot-v2",
    source: {
      ledgerId: "00000000-0000-4000-8000-000000000001",
      checkpoint: "00000000-0000-4000-8000-000000000002",
    },
    receiver: {
      ledgerId: "00000000-0000-4000-8000-000000000003",
      genesisHash: review.archive.genesisHash,
      programId: key(40).toBase58(),
      configId: key(41).toBase58(),
      releaseSha256: "d".repeat(64),
      assets: [{ mint: mint.toBase58(), decimals: 6 }],
    },
    createdAt: "2026-12-04T00:00:00Z",
    balances: [{ owner: recipient.toBase58(), mint: mint.toBase58(), available: "98" }],
  };
  const approval = legacyDepositCutoverApprovalMessage(result, snapshot);
  assert.notEqual(approval, legacyDepositCutoverApprovalMessage(result, {
    ...snapshot, createdAt: "2026-12-04T00:00:01Z",
  }));
  assert.ok(approval.includes(result.evidenceSha256));
  assert.ok(!approval.includes(recipient.toBase58()));

  const dir = await mkdtemp(join(tmpdir(), "qubit-cutover-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = ["review", "evidence", "snapshot"].map((name) => join(dir, `${name}.json`));
  await Promise.all(files.map((file, index) =>
    writeFile(file, JSON.stringify([review, evidence, snapshot][index]), { mode: 0o600 }),
  ));
  const output = execFileSync(process.execPath, [
    "build/src/check-legacy-deposit-cutover.js",
    "--review", files[0]!, "--evidence", files[1]!, "--snapshot", files[2]!,
  ], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), { ...result, approvalMessage: approval });
});
