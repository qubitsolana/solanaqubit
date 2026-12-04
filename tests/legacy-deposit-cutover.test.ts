import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import { Database } from "../src/database.js";
import {
  type LegacyDepositCutoverEvidence,
  type LegacyDepositCutoverReview,
  legacyDepositCutoverApprovalMessage,
  verifyLegacyDepositCutover,
} from "../src/legacy-deposit-cutover.js";
import { legacyDepositEventId } from "../src/legacy-deposit-credit.js";
import {
  prepareLegacyActivationImportReference,
  resolveLegacyActivationImport,
} from "../src/legacy-activation-import.js";
import {
  type LegacyActivationPublicEvidence,
  legacyActivationPublicObservationMessage,
  verifyLegacyActivationPublicBank,
} from "../src/legacy-activation-public-bank.js";
import {
  legacyActivationSourceFenceObservationMessage,
  type LegacyActivationSourceFenceObservation,
} from "../src/legacy-activation-source-fence.js";
import {
  type LegacyEscrowCustodyEvidence,
  type LegacyEscrowCustodyReview,
  legacyEscrowCustodyObservationMessage,
} from "../src/legacy-escrow-custody.js";
import {
  type LegacyPaymentMigrationEvidence,
  type LegacyPaymentMigrationReview,
  verifyLegacyPaymentMigration,
} from "../src/legacy-payment-migration.js";
import {
  activateLegacyReceiver,
  freezeLegacyReceiver,
  LEGACY_PAYMENT_ACTIVATION_VERSIONS,
  type LegacyPaymentActivationEvidence,
  prepareLegacyPaymentActivation,
} from "../src/legacy-payment-activation.js";
import {
  type LegacyReceivingCustodyBinding,
  type LegacyReceivingCustodyEvidence,
  legacyReceivingCustodyObservationMessage,
} from "../src/legacy-receiving-custody.js";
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
import {
  assertLegacyPaymentRuntimeBinding,
  assertNativePaymentRuntime,
  importLegacyCustodyApproved,
  PAYMENT_MIGRATION_VERSIONS,
  readMigrationReceiver,
  type MigrationReceiver,
  type Snapshot,
} from "../src/migration.js";
import { addLegacyTransferFixture } from "./legacy-custody-transfer-fixture.js";
import { syntheticLegacyEscrowProgram, syntheticReceivingVault } from "./legacy-receiving-vault-fixture.js";
import { fixture as databaseFixture } from "./support.js";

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
const recentBlockhash = key(20).toBase58();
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
    transaction: { signatures: [sig], message: {
      accountKeys: keys, instructions: [instruction], recentBlockhash,
      header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 3 },
    } },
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
          recentBlockhash,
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
  assert.throws(() => verifyLegacyDepositCutover(review, evidence), /disagree on custody execution metadata/);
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
        recentBlockhash,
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
        recentBlockhash,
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
    transaction: { signatures: [sig], message: {
      accountKeys: keys, instructions: [release], recentBlockhash,
      header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 4 },
    } },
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

function balanceFixture(receiverOverride?: MigrationReceiver) {
  const { review, evidence } = paymentFixture();
  const source = { ledgerId: "10000000-0000-4000-8000-000000000001", checkpoint: "10000000-0000-4000-8000-000000000002" };
  const receiver = receiverOverride ?? {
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
  const custodyReview: LegacyEscrowCustodyReview = {
    observers: inventoryReview.observers,
    mints: [{ mint: mint.toBase58(), freezeAuthority: null, openingSupplyAtoms: "0" }],
  };
  const observe = (message: (name: string) => string) => custodyReview.observers.map(({ name }, index) => ({
    observer: name, signature: sign(null, Buffer.from(message(name)), authorities[index]!.privateKey).toString("base64"),
  }));
  function vaultHolding(owner: PublicKey, atoms: bigint) {
    const data = Buffer.alloc(165);
    data.set(mint.toBytes());
    data.set(owner.toBytes(), 32);
    data.writeBigUInt64LE(atoms, 64);
    data[108] = 1;
    return row(tokenAddress(owner, mint, token), token, data);
  }
  function escrowBank(tip: LegacyEscrowCustodyEvidence["opening"]["tip"], atoms: bigint) {
    return { tip, genesisHash: review.deposit.archive.genesisHash,
      accounts: [row(mint, token, mintData), vaultHolding(instance, atoms)] };
  }
  function custodyEvidence(atoms: bigint): LegacyEscrowCustodyEvidence {
    const banks = { opening: escrowBank(review.deposit.archive.lower, 0n), closing: escrowBank(review.escrowThrough, atoms) };
    return { ...banks, attestations: observe((name) => legacyEscrowCustodyObservationMessage(
      review, custodyReview, banks, name,
    )) };
  }
  return {
    review, evidence, owner, snapshot, inventoryReview, inventory, attestations, custodyReview,
    escrowBank, vaultHolding, custodyEvidence, observe,
    approve: (message: string) => sign(null, Buffer.from(message), authorities[0].privateKey).toString("base64"),
  };
}

test("cutoff CLI binds reconciled source balances and custody to the payment evidence and receiving snapshot", async (t) => {
  const { review, evidence, inventoryReview, inventory, attestations, snapshot, custodyReview, custodyEvidence } = balanceFixture();
  const dir = await mkdtemp(join(tmpdir(), "qubit-balance-cutover-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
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

test("legacy receiving CLI imports exact balances and activates or freezes the pinned receiver", async (t) => {
  const db = await databaseFixture(PAYMENT_MIGRATION_VERSIONS);
  t.after(() => db.close());
  const mintId = mint.toBase58();
  await db.db.pool.query("DELETE FROM assets");
  await db.ledger.addAsset(mintId, "TEST", 6);
  const vault = syntheticReceivingVault();
  const sourceProgram = syntheticLegacyEscrowProgram(program.toBase58());
  const receiver = await readMigrationReceiver(db.db, {
    genesisHash: key(24).toBase58(), programId: vault.programId, configId: vault.configId,
    releaseSha256: vault.releaseSha256, assets: [{ mint: mintId, decimals: 6 }],
  });
  const f = balanceFixture(receiver);
  f.review.deposit.escrow.releaseSha256 = sourceProgram.releaseSha256;
  recordDepositAfterPrivateOpening(f.review, f.evidence);
  const liabilities = [{ mint: mintId, openingAtoms: "0", closingAtoms: "58", depositedAtoms: "98", paidAtoms: "40" }];
  const transfer = addLegacyTransferFixture(f.review, receiver, { mints: liabilities, custodySha256: "e".repeat(64) });
  const plan: LegacyPaymentMigrationReview = {
    approver: f.owner.toBase58(), payment: f.review, source: f.inventoryReview,
    custody: f.custodyReview, transfer: transfer.review, receivingVault: vault.vaultReview,
    sourceProgram: sourceProgram.sourceProgramReview,
  };
  const binding: LegacyReceivingCustodyBinding = {
    payment: f.review, receiver, through: transfer.review.through, custodyReview: f.custodyReview,
    liabilities, vaultReview: vault.vaultReview, sourceProgramReview: sourceProgram.sourceProgramReview,
  };
  const receiverKey = new PublicKey(receiver.configId);
  function receivingEvidence(closingPublicMintSupply?: bigint, openingMintLamports = "1"): LegacyReceivingCustodyEvidence {
    const opening = f.escrowBank(f.review.escrowThrough, 58n);
    const closing = f.escrowBank(transfer.review.through, 0n);
    opening.accounts[0]!.lamports = openingMintLamports;
    opening.accounts.push(f.vaultHolding(receiverKey, 0n), ...vault.accounts([mintId]), ...sourceProgram.accounts());
    closing.accounts.push(f.vaultHolding(receiverKey, 58n), ...vault.accounts([mintId]), ...sourceProgram.accounts());
    if (closingPublicMintSupply !== undefined) {
      const mintRow = closing.accounts[0]!;
      const data = Buffer.from(mintRow.data, "base64");
      data.writeBigUInt64LE(closingPublicMintSupply, 36);
      mintRow.data = data.toString("base64");
    }
    const banks = { opening, closing };
    return { ...banks, attestations: f.observe((name) => legacyReceivingCustodyObservationMessage(binding, banks, name)) };
  }
  const evidence: LegacyPaymentMigrationEvidence = {
    payment: f.evidence, source: { inventory: f.inventory, attestations: f.attestations },
    custody: f.custodyEvidence(58n), transfer: transfer.evidence, receivingVault: receivingEvidence(),
  };
  const dir = await mkdtemp(join(tmpdir(), "qubit-legacy-receiving-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reviewPath = join(dir, "review.json");
  const evidencePath = join(dir, "evidence.json");
  const compactEvidencePath = join(dir, "compact-activation-import.json");
  const preReceivingEvidencePath = join(dir, "pre-receiving-evidence.json");
  const snapshotPath = join(dir, "snapshot.json");
  const approvalPath = join(dir, "approval.txt");
  const activationPath = join(dir, "activation.json");
  const activationApprovalPath = join(dir, "activation-approval.txt");
  const { receivingVault, ...preReceivingEvidence } = evidence;
  await Promise.all([
    writeFile(reviewPath, JSON.stringify(plan), { mode: 0o600 }),
    writeFile(evidencePath, JSON.stringify(evidence), { mode: 0o600 }),
    writeFile(preReceivingEvidencePath, JSON.stringify(preReceivingEvidence), { mode: 0o600 }),
    writeFile(snapshotPath, JSON.stringify(f.snapshot), { mode: 0o600 }),
  ]);
  const args = ["--review", reviewPath, "--evidence", evidencePath, "--snapshot", snapshotPath];
  const cli = (action: string, argv: string[], env: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: db.db.pool.options.connectionString!,
    TREASURY_WALLET: db.treasury.publicKey.toBase58(),
  }) => JSON.parse(execFileSync(process.execPath, ["build/src/legacy-payment-migration-cli.js", action, ...argv], {
    encoding: "utf8", stdio: "pipe", env,
  }));
  type WitnessStage = "source-inventory" | "escrow-custody" | "receiving-custody" | "source-retirement" |
    "activation-custody" | "activation-bank";
  async function witness(stage: WitnessStage, capture: unknown, observer: string, importEvidencePath = evidencePath) {
    const input = join(dir, "witness-" + stage + ".json");
    await writeFile(input, JSON.stringify(capture), { mode: 0o600 });
    const priorEvidence = stage === "receiving-custody" ? preReceivingEvidencePath : importEvidencePath;
    const context = stage === "source-inventory" || stage === "escrow-custody"
      ? [] : ["--evidence", priorEvidence, "--snapshot", snapshotPath];
    return JSON.parse(execFileSync(process.execPath, [
      "build/src/legacy-migration-witness-cli.js", stage, "--review", reviewPath, "--input", input,
      "--observer", observer, ...context,
    ], { encoding: "utf8", stdio: "pipe", env: {} }));
  }
  const sourceObserver = plan.source.observers[0].name;
  const custodyObserver = plan.custody.observers[0].name;
  assert.deepEqual(await witness("source-inventory", f.inventory, sourceObserver), {
    observer: sourceObserver, message: legacySourceInventoryMessage(f.inventory, sourceObserver),
  });
  const escrowBanks = { opening: evidence.custody.opening, closing: evidence.custody.closing };
  assert.deepEqual(await witness("escrow-custody", escrowBanks, custodyObserver), {
    observer: custodyObserver,
    message: legacyEscrowCustodyObservationMessage(plan.payment, plan.custody, escrowBanks, custodyObserver),
  });
  const initialBanks = { opening: receivingVault.opening, closing: receivingVault.closing };
  assert.deepEqual(await witness("receiving-custody", initialBanks, custodyObserver), {
    observer: custodyObserver, message: legacyReceivingCustodyObservationMessage(binding, initialBanks, custodyObserver),
  });
  await assert.rejects(witness("source-inventory", f.inventory, "unreviewed-observer"), (error: unknown) =>
    error instanceof Error && "stderr" in error && /observer.*review/i.test(String(error.stderr)));
  await assert.rejects(witness("source-inventory", { ...f.inventory, writerEpoch: "6" }, sourceObserver), (error: unknown) =>
    error instanceof Error && "stderr" in error && /differs from the reviewed source fence/i.test(String(error.stderr)));

  const proof = verifyLegacyPaymentMigration(f.snapshot, plan, evidence);
  const originalApprovalMessage = "Solana Qubit legacy receiving payment migration v1\n" + JSON.stringify({
    policy: {
      receivingLedgerId: receiver.ledgerId,
      sourceLedgerId: f.snapshot.source.ledgerId,
      sourceCheckpoint: f.snapshot.source.checkpoint,
      receiverManifestSha256: proof.policy.receiverManifestSha256,
      sourceReviewSha256: proof.policy.sourceReviewSha256,
      custodyReviewSha256: proof.policy.custodyReviewSha256,
      approver: plan.approver,
    },
    paymentSha256: proof.paymentSha256,
    inventorySha256: proof.inventorySha256,
    custodySha256: proof.custodySha256,
    receivingTransferSha256: proof.receivingTransferSha256,
    snapshotSha256: proof.snapshotSha256,
  });
  assert.equal(proof.approvalMessage, originalApprovalMessage);
  assert.throws(() => verifyLegacyPaymentMigration(f.snapshot, plan, {
    ...evidence, receivingVault: receivingEvidence(undefined, "2"),
  }), /disagree on the exact escrow cutoff bank/);
  assert.deepEqual(cli("check", args), proof);
  await assertNativePaymentRuntime(db.db);
  assert.equal(cli("pin", ["--review", reviewPath, "--schema", db.db.schema]).receivingLedgerId, receiver.ledgerId);
  await assert.rejects(assertNativePaymentRuntime(db.db), { code: "legacy_runtime_mismatch" });
  const runtime = {
    genesisHash: receiver.genesisHash, programId: receiver.programId, configId: receiver.configId,
    mint: mintId, decimals: 6, operator: vault.vaultReview.operator,
  };
  await assertLegacyPaymentRuntimeBinding(db.db, plan, runtime);
  await assert.rejects(assertLegacyPaymentRuntimeBinding(db.db, plan, {
    ...runtime, operator: vault.vaultReview.admin,
  }), { code: "legacy_runtime_mismatch" });
  await assert.rejects(assertLegacyPaymentRuntimeBinding(db.db, {
    ...plan, approver: f.custodyReview.observers[1].signer,
  }, runtime), { code: "legacy_policy_mismatch" });
  const approved = f.approve(originalApprovalMessage);
  await writeFile(approvalPath, approved, { mode: 0o600 });
  const compact = prepareLegacyActivationImportReference(f.snapshot, plan, evidence, approved);
  assert.equal(compact.format, "qubit-legacy-activation-import-v1");
  assert.deepEqual(cli("prepare-activation-import", [...args, "--approval", approvalPath], {
    DATABASE_URL_FILE: join(dir, "unavailable-database-url"),
  }), compact);
  assert.deepEqual(prepareLegacyActivationImportReference(
    f.snapshot, plan, evidence, encode58(Buffer.from(approved, "base64")),
  ), compact);
  await writeFile(compactEvidencePath, JSON.stringify(compact), { mode: 0o600 });
  assert.equal(compact.approvalSignature, approved);
  assert.deepEqual(compact.receivingVault, evidence.receivingVault);
  const originalImport = resolveLegacyActivationImport(f.snapshot, plan, evidence);
  assert.deepEqual(originalImport.imported, proof);
  assert.deepEqual(resolveLegacyActivationImport(f.snapshot, plan, compact), {
    ...originalImport, approvalSignature: approved,
  });
  for (const field of ["payment", "source", "custody", "transfer"])
    assert.ok(!Object.hasOwn(compact, field));
  const rejectedApproval = f.approve("different import approval");
  assert.throws(() => prepareLegacyActivationImportReference(f.snapshot, plan, evidence, rejectedApproval), /approval/i);
  for (const altered of [
    { ...compact, approvalSignature: rejectedApproval },
    { ...compact, transferSha256: "1".repeat(64) },
    { ...compact, receivingVault: receivingEvidence(undefined, "2") },
  ]) {
    assert.throws(() => resolveLegacyActivationImport(f.snapshot, plan, altered), /approval/i);
  }
  const unsignedBankChange = structuredClone(compact);
  unsignedBankChange.receivingVault.closing.accounts[0]!.lamports = "2";
  assert.throws(() => resolveLegacyActivationImport(f.snapshot, plan, unsignedBankChange), /attestation|signature/i);
  const wrongSnapshot = structuredClone(f.snapshot);
  wrongSnapshot.balances[0]!.owner = db.bob.publicKey.toBase58();
  assert.throws(() => resolveLegacyActivationImport(wrongSnapshot, plan, compact), /approval/i);
  const unknownFormat: typeof compact = JSON.parse(JSON.stringify({ ...compact, format: "unknown-version" }));
  assert.throws(() => resolveLegacyActivationImport(f.snapshot, plan, unknownFormat));

  const importOnce = () => importLegacyCustodyApproved(db.ledger, f.snapshot, plan, evidence, approved);
  await assert.rejects(importLegacyCustodyApproved(db.ledger, f.snapshot, plan, evidence,
    f.approve("a different approval")), { code: "invalid_approval" });
  const deposit = db.ledger.deposit.bind(db.ledger);
  db.ledger.deposit = async (...params) => {
    await deposit(...params);
    throw new Error("fixture crash after credit");
  };
  try {
    await assert.rejects(importOnce(), /fixture crash after credit/);
  } finally {
    db.ledger.deposit = deposit;
  }
  assert.deepEqual(await db.ledger.balance(f.owner.toBase58(), mintId), { privateAtoms: "0", reservedAtoms: "0" });
  assert.deepEqual(await Promise.all([importOnce(), importOnce()]), [proof.snapshotSha256, proof.snapshotSha256]);
  assert.deepEqual(cli("apply", [...args, "--approval", approvalPath, "--schema", db.db.schema]),
    { migrationId: proof.snapshotSha256, mode: "frozen" });
  assert.deepEqual(await db.ledger.balance(f.owner.toBase58(), mintId), { privateAtoms: "58", reservedAtoms: "0" });
  const { rows: [stored] } = await db.db.pool.query(
    `SELECT mode, migration_id AS "migrationId", receiving_transfer_sha256 AS "transfer"
       FROM deployment_state JOIN payment_legacy_migration_receipt USING (migration_id)`,
  );
  assert.deepEqual(stored, { mode: "frozen", migrationId: proof.snapshotSha256, transfer: proof.receivingTransferSha256 });

  const prior = transfer.review.through;
  const latest = { slot: prior.slot + 1, blockhash: key(90).toBase58() };
  const activatedBank = { ...evidence.receivingVault.closing, tip: latest };
  const quietBlock = { ...latest, parentSlot: prior.slot, previousBlockhash: prior.blockhash, transactions: [] };
  const pairedBanks = { opening: evidence.receivingVault.opening, closing: activatedBank };
  const activationBinding = { review: plan, imported: proof, opening: pairedBanks.opening };
  async function observeActivation(): Promise<LegacyPaymentActivationEvidence> {
    const { rows: [databaseTime] } = await db.db.pool.query<{ now_ms: string }>(
      "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::text AS now_ms",
    );
    const observedAtMs = Number(databaseTime!.now_ms);
    const publicBank: LegacyActivationPublicEvidence = {
      closing: activatedBank,
      observedAtMs,
      archives: [
        { ...transfer.evidence.archives[0], blocks: [quietBlock] },
        { ...transfer.evidence.archives[1], blocks: [quietBlock] },
      ],
      custodyAttestations: f.observe((name) =>
        legacyReceivingCustodyObservationMessage({ ...binding, through: latest }, pairedBanks, name)),
      freshnessAttestations: [],
    };
    publicBank.freshnessAttestations = f.observe((name) =>
      legacyActivationPublicObservationMessage(activationBinding, publicBank, name));
    const observation: LegacyActivationSourceFenceObservation = {
      sourceLedgerId: plan.source.source.ledgerId,
      sourceCheckpoint: plan.source.source.checkpoint,
      deploymentId: plan.source.deploymentId,
      sourceReleaseSha256: plan.source.sourceReleaseSha256,
      genesisHash: plan.payment.channelArchive.genesisHash,
      writerEpoch: plan.source.writerEpoch,
      tip: plan.payment.channelArchive.upper,
      inventorySha256: proof.inventorySha256,
      observedAtMs,
      mutationsRevoked: true,
      ingressStopped: true,
      priorWritersTerminated: true,
      inFlightClaims: 0,
      inFlightPayouts: 0,
    };
    return {
      publicBank,
      sourceFence: { observation, attestations: f.observe((name) =>
        legacyActivationSourceFenceObservationMessage(activationBinding, observation, name)) },
    };
  }
  const activation = await observeActivation();
  const afterImport = activation.publicBank;
  assert.deepEqual(await witness("source-retirement", activation.sourceFence.observation, sourceObserver), {
    observer: sourceObserver,
    message: legacyActivationSourceFenceObservationMessage(activationBinding, activation.sourceFence.observation, sourceObserver),
  });
  assert.deepEqual(await witness("source-retirement", activation.sourceFence.observation, sourceObserver, compactEvidencePath), {
    observer: sourceObserver,
    message: legacyActivationSourceFenceObservationMessage(activationBinding, activation.sourceFence.observation, sourceObserver),
  });
  await assert.rejects(witness("source-retirement", {
    ...activation.sourceFence.observation, tip: { ...activation.sourceFence.observation.tip, blockhash: key(91).toBase58() },
  }, sourceObserver), (error: unknown) =>
    error instanceof Error && "stderr" in error && /source observation differs from the imported fence/i.test(String(error.stderr)));
  const activationCustody = { closing: afterImport.closing, archives: afterImport.archives };
  const activationCustodyWitness = {
    observer: custodyObserver,
    message: legacyReceivingCustodyObservationMessage({ ...binding, through: latest }, pairedBanks, custodyObserver),
  };
  assert.deepEqual(await witness("activation-custody", activationCustody, custodyObserver), activationCustodyWitness);
  assert.deepEqual(await witness("activation-custody", activationCustody, custodyObserver, compactEvidencePath), activationCustodyWitness);
  assert.deepEqual(await witness("activation-bank", {
    closing: afterImport.closing, archives: afterImport.archives, custodyAttestations: afterImport.custodyAttestations,
    observedAtMs: afterImport.observedAtMs,
  }, custodyObserver), {
    observer: custodyObserver,
    message: legacyActivationPublicObservationMessage(activationBinding, afterImport, custodyObserver),
  });
  assert.deepEqual(await witness("activation-bank", afterImport, custodyObserver, compactEvidencePath), {
    observer: custodyObserver,
    message: legacyActivationPublicObservationMessage(activationBinding, afterImport, custodyObserver),
  });
  const clock = { notBeforeMs: afterImport.observedAtMs, nowMs: afterImport.observedAtMs + 50, maxAgeMs: 100 };
  assert.equal(verifyLegacyActivationPublicBank(activationBinding, activation.publicBank, clock).through.slot, latest.slot);
  assert.throws(() => verifyLegacyActivationPublicBank(activationBinding, afterImport, {
    ...clock, nowMs: clock.nowMs + clock.maxAgeMs,
  }), /trusted freshness window/);
  assert.throws(() => verifyLegacyActivationPublicBank(activationBinding, {
    ...afterImport, observedAtMs: afterImport.observedAtMs + 1,
  }, clock), /valid freshness signature/);

  const alternate = { ...evidence, receivingVault: receivingEvidence(100n) };
  const alternateProof = verifyLegacyPaymentMigration(f.snapshot, plan, alternate);
  assert.notEqual(alternateProof.receivingTransferSha256, proof.receivingTransferSha256);
  await assert.rejects(importLegacyCustodyApproved(db.ledger, f.snapshot, plan, alternate,
    f.approve(alternateProof.approvalMessage)), { code: "legacy_receipt_conflict" });
  await assert.rejects(db.db.pool.query("UPDATE deployment_state SET mode='serving'"), /legacy.*activate/i);
  await assert.rejects(db.db.pool.query("UPDATE deployment_state SET mode='isolated'"), /must remain frozen/);

  const activationDb = new Database(db.db.pool.options.connectionString!, db.db.schema, LEGACY_PAYMENT_ACTIVATION_VERSIONS);
  t.after(() => activationDb.close());
  const activationArgs = [...args, "--activation", activationPath, "--schema", db.db.schema];
  const applyArgs = [...activationArgs, "--approval", activationApprovalPath];
  const compactActivationArgs = [
    "--review", reviewPath, "--evidence", compactEvidencePath, "--snapshot", snapshotPath,
    "--activation", activationPath, "--schema", db.db.schema,
  ];
  const compactApplyArgs = [...compactActivationArgs, "--approval", activationApprovalPath];
  await writeFile(activationPath, JSON.stringify(activation), { mode: 0o600 });
  const prepared = await prepareLegacyPaymentActivation(activationDb, f.snapshot, plan, evidence, activation);
  assert.deepEqual(cli("activation-check", activationArgs), prepared);
  assert.deepEqual(await prepareLegacyPaymentActivation(activationDb, f.snapshot, plan, compact, activation), prepared);
  assert.deepEqual(cli("activation-check", compactActivationArgs), prepared);
  const differentlyApproved = prepareLegacyActivationImportReference(
    f.snapshot, plan, alternate, f.approve(alternateProof.approvalMessage),
  );
  await assert.rejects(prepareLegacyPaymentActivation(
    activationDb, f.snapshot, plan, differentlyApproved, activation,
  ), { code: "activation_import_mismatch" });
  const alternateActivation = await observeActivation();
  const alternateActivationProof = await prepareLegacyPaymentActivation(
    activationDb, f.snapshot, plan, evidence, alternateActivation,
  );
  assert.notEqual(alternateActivationProof.activationProofSha256, prepared.activationProofSha256);
  const alternateApproval = f.approve(alternateActivationProof.approvalMessage);
  const activationApproval = f.approve(prepared.approvalMessage);
  await writeFile(activationApprovalPath, approved, { mode: 0o600 });
  function cliActivationRejects(stderr: RegExp) {
    assert.throws(() => cli("activate", compactApplyArgs), (error: unknown) =>
      error instanceof Error && "stderr" in error && stderr.test(String(error.stderr)));
  }
  cliActivationRejects(/activation.*approval/i);
  const { rows: [notInstalled] } = await db.db.pool.query(
    "SELECT to_regclass('payment_legacy_activation_receipt') AS receipt_table",
  );
  assert.equal(notInstalled!.receipt_table, null);
  await writeFile(activationApprovalPath, activationApproval, { mode: 0o600 });

  const originalOwner = f.owner.toBase58();
  const otherOwner = db.bob.publicKey.toBase58();
  await db.db.pool.query("UPDATE balances SET owner=$1 WHERE owner=$2 AND mint=$3", [otherOwner, originalOwner, mintId]);
  try {
    cliActivationRejects(/balance.*(import|snapshot|match)|(import|snapshot).*balance/i);
  } finally {
    await db.db.pool.query("UPDATE balances SET owner=$1 WHERE owner=$2 AND mint=$3", [originalOwner, otherOwner, mintId]);
  }

  const active = cli("activate", compactApplyArgs) as Awaited<ReturnType<typeof activateLegacyReceiver>>;
  assert.equal(active.mode, "serving");
  assert.equal(active.migrationId, proof.snapshotSha256);
  assert.equal(new Date(active.activatedAt).toISOString(), active.activatedAt);
  assert.equal(await assertLegacyPaymentRuntimeBinding(db.db, plan, runtime), "serving");
  await db.ledger.transfer({
    id: "fixture:post-activation-transfer", mint: mintId, owner: originalOwner, recipient: otherOwner, amount: "3",
  });
  const retry = () => activateLegacyReceiver(activationDb, f.snapshot, plan, compact, activation, activationApproval);
  const retryFull = () => activateLegacyReceiver(activationDb, f.snapshot, plan, evidence, activation, activationApproval);
  assert.deepEqual(await Promise.all([retry(), retryFull()]), [active, active]);
  assert.deepEqual(cli("activate", applyArgs), active);
  await assert.rejects(activateLegacyReceiver(
    activationDb, f.snapshot, plan, evidence, alternateActivation, alternateApproval,
  ), /activation/i);
  const freezeArgs = ["--review", reviewPath, "--migration-id", proof.snapshotSha256, "--schema", db.db.schema];
  const frozen = { ...active, mode: "frozen" };
  assert.deepEqual(cli("freeze", freezeArgs), frozen);
  assert.equal(await assertLegacyPaymentRuntimeBinding(db.db, plan, runtime), "frozen");
  assert.deepEqual(await freezeLegacyReceiver(activationDb, plan, proof.snapshotSha256), frozen);
  assert.deepEqual(await Promise.all([retry(), retryFull()]), [frozen, frozen]);
  await assert.rejects(activateLegacyReceiver(
    activationDb, f.snapshot, plan, evidence, alternateActivation, alternateApproval,
  ), /activation/i);
  await assert.rejects(db.db.pool.query("UPDATE deployment_state SET mode='serving'"), /cannot be replayed/);
  await assert.rejects(db.ledger.transfer({
    id: "fixture:post-freeze-transfer", mint: mintId, owner: originalOwner, recipient: otherOwner, amount: "1",
  }), { code: "frozen" });
  const { rows: [final] } = await db.db.pool.query(
    `SELECT d.mode, d.activated_at, r.activation_proof_sha256, r.source_fence_sha256, r.public_bank_sha256,
            (SELECT count(*)::integer FROM payment_legacy_activation_receipt) AS receipts
       FROM deployment_state d JOIN payment_legacy_activation_receipt r USING (migration_id) WHERE d.singleton`,
  );
  assert.deepEqual(final, {
    mode: "frozen", activated_at: new Date(active.activatedAt), receipts: 1,
    activation_proof_sha256: prepared.activationProofSha256,
    source_fence_sha256: prepared.sourceFenceSha256,
    public_bank_sha256: prepared.publicBankSha256,
  });
  assert.deepEqual(await db.ledger.balance(originalOwner, mintId), { privateAtoms: "55", reservedAtoms: "0" });
  assert.deepEqual(await db.ledger.balance(otherOwner, mintId), { privateAtoms: "3", reservedAtoms: "0" });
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
