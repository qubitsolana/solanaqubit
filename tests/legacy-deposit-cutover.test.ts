import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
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
import {
  type LegacyEscrowCustodyEvidence,
  type LegacyEscrowCustodyReview,
  legacyEscrowCustodyObservationMessage,
} from "../src/legacy-escrow-custody.js";
import {
  type LegacySourceBalanceReview,
  type LegacySourceInventory,
  legacySourceInventoryMessage,
} from "../src/legacy-source-balance.js";
import { encode58, tokenAddress } from "../src/vault.js";
import {
  type LegacyWithdrawalCutoverEvidence,
  type LegacyWithdrawalCutoverReview,
  verifyLegacyWithdrawalCutover,
} from "../src/legacy-withdrawal-cutover.js";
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

function escrowTransaction(net: bigint, kind: "deposit" | "pause" | "reopen" | "release-pause", sig: string) {
  const keys = [payer, depositor, instance, mint, allowed, other, SystemProgram.programId, token,
    eventAuthority, program, authority, recipient].map((x) => x.toBase58());
  const index = (address: PublicKey) => keys.indexOf(address.toBase58());
  const wire = (accounts: PublicKey[], data: Buffer, stackHeight: number) => ({
    programIdIndex: index(program),
    accounts: accounts.map(index),
    data: encode58(data),
    stackHeight,
  });
  const flags = Buffer.from([kind === "pause" || kind === "release-pause" ? 1 : 0, kind === "release-pause" ? 1 : 0]);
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
  assert.deepEqual(result.flows, [{ mint: mint.toBase58(), depositedAtoms: "98" }]);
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

const withdrawProgram = key(47);

function privateBurn(amount: bigint, owner: PublicKey, sig: string) {
  const source = tokenAddress(owner, channelMint, token);
  const [config] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdraw_config"), channelMint.toBuffer()], withdrawProgram,
  );
  return {
    version: "legacy",
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [owner, channelMint, source, token, associated, config, other, withdrawProgram]
          .map((account) => account.toBase58()),
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 3 },
        instructions: [{
          programIdIndex: 7,
          accounts: [0, 1, 2, 3, 4, 5, 6],
          data: encode58(Buffer.concat([Buffer.from([0]), u64(amount), Buffer.from([1]), recipient.toBuffer()])),
        }],
      },
    },
    meta: { err: null, innerInstructions: null },
  };
}

function privateRefund(
  sourceEventId: string, amount: bigint, sig: string, owner = depositor,
) {
  const destination = tokenAddress(owner, channelMint, token);
  return {
    version: "legacy",
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [mintAuthority, channelMint, destination, token, memo].map((account) => account.toBase58()),
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 2 },
        instructions: [
          { programIdIndex: 4, accounts: [], data: encode58(Buffer.from(`private_channel:remint:${sourceEventId}`)) },
          { programIdIndex: 3, accounts: [1, 2, 0], data: encode58(Buffer.concat([Buffer.from([7]), u64(amount)])) },
        ],
      },
    },
    meta: { err: null, innerInstructions: null },
  };
}

function escrowRelease(amount: bigint, nonce: bigint, sig: string, user = recipient) {
  function pda(name: string, ...keys: PublicKey[]) {
    return PublicKey.findProgramAddressSync([Buffer.from(name), ...keys.map((key) => key.toBuffer())], program)[0];
  }
  const accounts = [
    payer, authority, instance, pda("withdrawal_bitmap", instance), pda("operator", instance, authority),
    mint, allowed, tokenAddress(user, mint, token), tokenAddress(instance, mint, token),
    token, associated, eventAuthority, program, memo,
    pda("allowed_wallet", instance, user), pda("allowed_wallet", instance, depositor),
  ];
  const keys = [...new Set(accounts.map((account) => account.toBase58()))];
  const account = (key: PublicKey) => keys.indexOf(key.toBase58());
  const wire = (accounts: PublicKey[], data: Buffer, stackHeight: number) => ({
    programIdIndex: account(program),
    accounts: accounts.map(account),
    data: encode58(data),
    stackHeight,
  });
  const release = wire(accounts, Buffer.concat([
    Buffer.from([7]), u64(amount), user.toBuffer(), u64(nonce), depositor.toBuffer(),
  ]), 1);
  const event = wire([eventAuthority], Buffer.concat([
    tag, Buffer.from([7]), seed.toBuffer(), authority.toBuffer(), u64(amount), user.toBuffer(), mint.toBuffer(),
  ]), 2);
  return {
    version: "legacy",
    transaction: { signatures: [sig], message: { accountKeys: keys, instructions: [release] } },
    meta: { err: null, innerInstructions: [{ index: 0, instructions: [event] }] },
  };
}

function paymentFixture() {
  const { review: deposit, evidence: { archives: escrowArchives, ...depositEvidence } } = fixture();
  const escrowThrough = { slot: 120, blockhash: key(48).toBase58() };
  const channelThrough = { slot: 92, blockhash: key(49).toBase58() };
  const pauseSignature = signature(51);
  const releaseSignature = signature(52);
  const firstBurn = signature(53);
  const secondBurn = signature(54);
  const firstId = legacyDepositEventId({ signature: firstBurn, instructionIndex: 0, innerIndex: null });
  const secondId = legacyDepositEventId({ signature: secondBurn, instructionIndex: 0, innerIndex: null });
  const refundSignature = signature(55);
  const review: LegacyWithdrawalCutoverReview = {
    deposit,
    escrowThrough,
    escrowPriorNonceCeiling: "40",
    channelArchive: {
      providers: ["channel-first", "channel-second"],
      genesisHash: deposit.channel.genesisHash,
      lower: deposit.channel.through,
      upper: channelThrough,
    },
    withdrawalProgram: { programId: withdrawProgram.toBase58(), releaseSha256: "b".repeat(64) },
    releasePauses: [{
      mint: mint.toBase58(),
      pause: { signature: pauseSignature, slot: 120, transactionIndex: 1, instructionIndex: 0, innerIndex: null },
    }],
    nonces: [{ sourceEventId: firstId, nonce: "41" }, { sourceEventId: secondId, nonce: "42" }],
  };
  const releases = {
    ...escrowThrough,
    parentSlot: deposit.archive.upper.slot,
    previousBlockhash: deposit.archive.upper.blockhash,
    transactions: [
      escrowRelease(40n, 41n, releaseSignature),
      escrowTransaction(0n, "release-pause", pauseSignature),
    ],
  };
  const channel = {
    ...channelThrough, parentSlot: deposit.channel.through.slot, previousBlockhash: deposit.channel.through.blockhash,
    transactions: [
      privateBurn(40n, depositor, firstBurn),
      privateBurn(20n, depositor, secondBurn),
      privateRefund(secondId, 20n, refundSignature),
    ],
  };
  for (const archive of escrowArchives) archive.blocks.push(structuredClone(releases));
  const releaseGates = depositEvidence.gates.map((gate) => {
    const bytes = Buffer.from(gate.data, "base64");
    bytes[3] = 1;
    return { ...gate, slot: escrowThrough.slot, data: bytes.toString("base64") };
  });
  const evidence: LegacyWithdrawalCutoverEvidence = {
    deposit: { ...depositEvidence, escrowCommittedSlot: escrowThrough.slot },
    escrowArchives,
    channelArchives: [
      { provider: "channel-first", genesisHash: deposit.channel.genesisHash, blocks: [structuredClone(channel)] },
      { provider: "channel-second", genesisHash: deposit.channel.genesisHash, blocks: [structuredClone(channel)] },
    ],
    releaseGates,
    withdrawalCommittedSlot: channelThrough.slot,
  };
  return { review, evidence, secondId, releaseSignature, refundSignature };
}

function recordDepositAfterPrivateOpening(
  review: LegacyWithdrawalCutoverReview,
  evidence: LegacyWithdrawalCutoverEvidence,
) {
  const credit = evidence.deposit.channel.credits[0]!;
  const depositTx = credit.transaction as ReturnType<typeof fixture>["credit"]["transaction"];
  const prior = { slot: 70, blockhash: key(58).toBase58() };
  const credited = { slot: credit.slot, blockhash: key(59).toBase58() };
  const upper = review.deposit.channel.through;
  review.channelArchive.lower = prior;
  for (const archive of evidence.channelArchives) {
    archive.blocks.unshift(
      { ...credited, parentSlot: prior.slot, previousBlockhash: prior.blockhash, transactions: [structuredClone(depositTx)] },
      { ...upper, parentSlot: credited.slot, previousBlockhash: credited.blockhash, transactions: [] },
    );
  }
  return depositTx;
}

test("combined cutoff proves a payout and a refund without comparing slots across chains", async (t) => {
  const { review, evidence } = paymentFixture();
  const result = verifyLegacyWithdrawalCutover(review, evidence);
  assert.equal(result.verifiedDeposits, 1);
  assert.equal(result.paidWithdrawals, 1);
  assert.equal(result.refundedWithdrawals, 1);
  assert.deepEqual(result.flows, [{ mint: mint.toBase58(), depositedAtoms: "98", paidAtoms: "40" }]);
  assert.equal(result.escrowCutoffSlot, 120);
  assert.equal(result.channelCutoffSlot, 92);
  const dir = await mkdtemp(join(tmpdir(), "qubit-payment-cutover-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = [join(dir, "review.json"), join(dir, "evidence.json")] as const;
  await Promise.all(files.map((file, index) =>
    writeFile(file, JSON.stringify([review, evidence][index]), { mode: 0o600 }),
  ));
  const output = execFileSync(process.execPath, [
    "build/src/check-legacy-deposit-cutover.js", "--withdrawals",
    "--review", files[0], "--evidence", files[1],
  ], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), result);
});

test("cutoff CLI binds reconciled source balances and custody to the payment evidence and receiving snapshot", async (t) => {
  const { review, evidence } = paymentFixture();
  const dir = await mkdtemp(join(tmpdir(), "qubit-balance-cutover-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = { ledgerId: "10000000-0000-4000-8000-000000000001", checkpoint: "10000000-0000-4000-8000-000000000002" };
  const receiver = {
    ledgerId: "10000000-0000-4000-8000-000000000003", genesisHash: review.deposit.archive.genesisHash,
    programId: key(70).toBase58(), configId: key(71).toBase58(), releaseSha256: "c".repeat(64),
    assets: [{ mint: mint.toBase58(), decimals: 6 }],
  };
  const authorities = [generateKeyPairSync("ed25519"), generateKeyPairSync("ed25519")] as const;
  const observer = (index: 0 | 1) => ({
    name: `observer-${index}`,
    signer: new PublicKey(authorities[index].publicKey.export({ type: "spki", format: "der" }).subarray(-32))
      .toBase58(),
  });
  const owner = new PublicKey(observer(0).signer);
  const fence = { deploymentId: "d".repeat(32), writerEpoch: "7", sourceReleaseSha256: "e".repeat(64) };
  const inventoryReview: LegacySourceBalanceReview = {
    ...fence, source, receiver, observers: [observer(0), observer(1)],
    mintProfiles: [{ channelMint: channelMint.toBase58(), freezeAuthority: null,
      permanentDelegate: null, treasuryOwner: other.toBase58() }],
  };
  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdraw_config"), channelMint.toBuffer()], withdrawProgram,
  );
  const mintData = Buffer.alloc(82);
  mintData.writeUInt32LE(1, 0);
  mintData.set(mintAuthority.toBytes(), 4);
  mintData.writeBigUInt64LE(58n, 36);
  mintData.set([6, 1], 44);
  const tokenData = Buffer.alloc(165);
  tokenData.set(channelMint.toBytes());
  tokenData.set(owner.toBytes(), 32);
  tokenData.writeBigUInt64LE(58n, 64);
  tokenData[108] = 1;
  const configData = Buffer.alloc(90);
  configData[0] = bump;
  configData.set(other.toBytes(), 17);
  configData.set(tokenAddress(other, channelMint, token).toBytes(), 49);
  const row = (address: PublicKey, owner: PublicKey, data: Buffer) =>
    ({ address: address.toBase58(), owner: owner.toBase58(), lamports: "1",
      executable: false, data: data.toString("base64") });
  const inventory: LegacySourceInventory = {
    ...fence, genesisHash: review.channelArchive.genesisHash, tip: review.channelArchive.upper,
    accounts: [row(channelMint, token, mintData), row(tokenAddress(owner, channelMint, token), token, tokenData),
      row(config, withdrawProgram, configData)],
  };
  const attestations = inventoryReview.observers.map(({ name }, index) => ({
    observer: name, signature: sign(null, Buffer.from(legacySourceInventoryMessage(inventory, name)),
      authorities[index]!.privateKey).toString("base64"),
  }));
  const snapshot: Snapshot = {
    format: "qubit-balance-snapshot-v2", source, receiver, createdAt: "2026-01-01T00:00:00.000Z",
    balances: [{ mint: mint.toBase58(), owner: owner.toBase58(), available: "58" }],
  };
  const files = await Promise.all(Object.entries({
    review, evidence, "inventory-review": inventoryReview,
    "inventory-evidence": { inventory, attestations }, snapshot,
  }).map(async ([flag, data]) => {
    const file = join(dir, flag + ".json");
    await writeFile(file, JSON.stringify(data), { mode: 0o600 });
    return ["--" + flag, file];
  }));
  const args = ["build/src/check-legacy-deposit-cutover.js", "--withdrawals", ...files.flat()];
  const result = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
  assert.equal(result.paidWithdrawals, 1);
  assert.deepEqual(result.balances.mints, [{ mint: mint.toBase58(), supply: "58", treasury: "0", owners: 1 }]);
  assert.match(result.approvalMessage, /^Solana Qubit reconciled legacy balance cutover v1\n/);
  assert.throws(() => execFileSync(process.execPath, args.slice(0, -2), { stdio: "pipe" }),
    /requires both inventory files, --withdrawals and a v2 --snapshot/);

  recordDepositAfterPrivateOpening(review, evidence);
  const custodyReview: LegacyEscrowCustodyReview = {
    observers: inventoryReview.observers,
    mints: [{ mint: mint.toBase58(), freezeAuthority: null, openingSupplyAtoms: "0" }],
  };
  function escrowBank(tip: LegacyEscrowCustodyEvidence["opening"]["tip"], atoms: bigint) {
    const escrowData = Buffer.alloc(165);
    escrowData.set(mint.toBytes());
    escrowData.set(instance.toBytes(), 32);
    escrowData.writeBigUInt64LE(atoms, 64);
    escrowData[108] = 1;
    return { tip, genesisHash: review.deposit.archive.genesisHash,
      accounts: [row(mint, token, mintData), row(tokenAddress(instance, mint, token), token, escrowData)] };
  }
  function custodyEvidence(atoms: bigint): LegacyEscrowCustodyEvidence {
    const banks = { opening: escrowBank(review.deposit.archive.lower, 0n), closing: escrowBank(review.escrowThrough, atoms) };
    return { ...banks, attestations: custodyReview.observers.map(({ name }, index) => ({
      observer: name, signature: sign(null, Buffer.from(legacyEscrowCustodyObservationMessage(
        review, custodyReview, banks, name,
      )), authorities[index]!.privateKey).toString("base64"),
    })) };
  }
  const custodyReviewFile = join(dir, "custody-review.json");
  const custodyEvidenceFile = join(dir, "custody-evidence.json");
  const custodyArgs = [...args, "--custody-review", custodyReviewFile, "--custody-evidence", custodyEvidenceFile];
  await Promise.all([
    writeFile(join(dir, "review.json"), JSON.stringify(review)),
    writeFile(join(dir, "evidence.json"), JSON.stringify(evidence)),
    writeFile(custodyReviewFile, JSON.stringify(custodyReview), { mode: 0o600 }),
    writeFile(custodyEvidenceFile, JSON.stringify(custodyEvidence(58n)), { mode: 0o600 }),
  ]);
  const backed = JSON.parse(execFileSync(process.execPath, custodyArgs, { encoding: "utf8" }));
  assert.equal(backed.custodyWindowAligned, true);
  assert.deepEqual(backed.custody.mints, [{
    mint: mint.toBase58(), openingAtoms: "0", closingAtoms: "58", depositedAtoms: "98", paidAtoms: "40",
  }]);
  assert.match(backed.approvalMessage, /^Solana Qubit reconciled legacy escrow custody cutover v1\n/);
  const stale = custodyEvidence(58n);
  stale.closing.tip = { ...stale.closing.tip, blockhash: key(72).toBase58() };
  await writeFile(custodyEvidenceFile, JSON.stringify(stale));
  assert.throws(() => execFileSync(process.execPath, custodyArgs, { stdio: "pipe" }),
    /exact reviewed finalized bank/);
  const unsigned = custodyEvidence(58n);
  unsigned.attestations[1]!.signature = unsigned.attestations[0]!.signature;
  await writeFile(custodyEvidenceFile, JSON.stringify(unsigned));
  assert.throws(() => execFileSync(process.execPath, custodyArgs, { stdio: "pipe" }),
    /missing a valid observer signature/);
  await writeFile(custodyEvidenceFile, JSON.stringify(custodyEvidence(59n)));
  assert.throws(() => execFileSync(process.execPath, custodyArgs, { stdio: "pipe" }),
    /custody differs from the verified payment flows or frozen liabilities/);
});

test("combined cutoff rejects missing, conflicting, and redirected withdrawal outcomes", () => {
  const f = paymentFixture();
  for (const archive of f.evidence.channelArchives) archive.blocks[0]!.transactions.pop();
  assert.throws(() => verifyLegacyWithdrawalCutover(f.review, f.evidence), /lacks a verified payout or refund/);
  for (const archive of f.evidence.channelArchives)
    archive.blocks[0]!.transactions.push(privateRefund(f.secondId, 20n, f.refundSignature, recipient));
  assert.throws(() => verifyLegacyWithdrawalCutover(f.review, f.evidence), /MintTo differs/);
  for (const archive of f.evidence.channelArchives)
    archive.blocks[0]!.transactions[2] = privateRefund(f.secondId, 20n, f.refundSignature);
  for (const archive of f.evidence.escrowArchives)
    archive.blocks[1]!.transactions[0] = escrowRelease(40n, 41n, f.releaseSignature, other);
  assert.throws(() => verifyLegacyWithdrawalCutover(f.review, f.evidence), /payout differs from its approved burn/);
  for (const archive of f.evidence.escrowArchives)
    archive.blocks[1]!.transactions[0] = escrowRelease(40n, 41n, f.releaseSignature);
  for (const archive of f.evidence.escrowArchives)
    archive.blocks[1]!.transactions.splice(1, 0, escrowRelease(20n, 42n, signature(56)));
  f.review.releasePauses[0]!.pause.transactionIndex = 2;
  assert.throws(() => verifyLegacyWithdrawalCutover(f.review, f.evidence), /both a finalized payout and refund/);
});

test("combined cutoff requires a continuous release fence and a unique reviewed nonce map", () => {
  const { review, evidence } = paymentFixture();
  review.nonces[1]!.nonce = review.nonces[0]!.nonce;
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /distinct canonical release nonce/);
  review.nonces[1]!.nonce = "42";
  review.escrowPriorNonceCeiling = "41";
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /above the reconciled baseline/);
  review.escrowPriorNonceCeiling = "40";
  for (const archive of evidence.escrowArchives)
    archive.blocks[1]!.transactions.push(escrowTransaction(0n, "pause", signature(57)));
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /reopened after its final pause/);
  for (const archive of evidence.escrowArchives) {
    const transactions = archive.blocks[1]!.transactions;
    transactions.pop();
    transactions.reverse();
  }
  review.releasePauses[0]!.pause.transactionIndex = 0;
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /payout occurred after the reviewed release pause/);
});

test("custody-aligned cutoff rejects credits included at or before the opening private checkpoint", () => {
  const { review, evidence } = paymentFixture();
  const options = { alignCustodyWindow: true };
  const crossesOpening = /privately credited at or before the opening custody checkpoint/;
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence, options), crossesOpening);
  const previousLower = review.channelArchive.lower;
  const creditSlot = evidence.deposit.channel.credits[0]!.slot;
  const lower = { slot: creditSlot, blockhash: key(58).toBase58() };
  review.channelArchive.lower = lower;
  for (const archive of evidence.channelArchives) {
    archive.blocks.unshift({
      ...previousLower, parentSlot: lower.slot, previousBlockhash: lower.blockhash, transactions: [],
    });
  }
  assert.equal(verifyLegacyWithdrawalCutover(review, evidence).verifiedDeposits, 1);
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence, options), crossesOpening);
});

test("combined cutoff corroborates deposit credits in the private archive and rejects re-credit", () => {
  const { review, evidence } = paymentFixture();
  const depositTx = recordDepositAfterPrivateOpening(review, evidence);
  const ordinary = verifyLegacyWithdrawalCutover(review, evidence);
  assert.equal(ordinary.verifiedDeposits, 1);
  assert.equal(ordinary.custodyWindowAligned, false);
  assert.deepEqual(verifyLegacyWithdrawalCutover(review, evidence, { alignCustodyWindow: false }), ordinary);
  const aligned = verifyLegacyWithdrawalCutover(review, evidence, { alignCustodyWindow: true });
  assert.equal(aligned.custodyWindowAligned, true);
  assert.notEqual(aligned.evidenceSha256, ordinary.evidenceSha256);
  assert.deepEqual(aligned.flows, ordinary.flows);
  for (const archive of evidence.channelArchives) archive.blocks[0]!.transactions.pop();
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /omits a deposit credit/);
  const repeated = structuredClone(depositTx);
  repeated.transaction.signatures[0] = signature(60);
  for (const archive of evidence.channelArchives) {
    archive.blocks[0]!.transactions.push(structuredClone(depositTx));
    archive.blocks[2]!.transactions.push(structuredClone(repeated));
  }
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /extra or changed deposit credit/);
  repeated.transaction.message.instructions.shift();
  for (const archive of evidence.channelArchives)
    archive.blocks[2]!.transactions[3] = structuredClone(repeated);
  assert.throws(() => verifyLegacyWithdrawalCutover(review, evidence), /Unmarked issuance/);
});
