import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519";
import {
  AccountRole, address, blockhash, compileTransactionMessage, getCompiledTransactionMessageEncoder,
} from "@solana/kit";
import { Keypair, PublicKey, SystemProgram, Transaction as SolanaTransaction } from "@solana/web3.js";
import {
  type LegacyCustodyTransferEvidence, verifyLegacyCustodyQuietInterval, verifyLegacyCustodyTransfer,
} from "../src/legacy-custody-transfer.js";
import { encode58, tokenAddress } from "../src/vault.js";
import { legacyTransferUnitFixture, syntheticTransferKey } from "./legacy-custody-transfer-fixture.js";

type Fixture = ReturnType<typeof legacyTransferUnitFixture>;
type Transaction = Fixture["evidence"]["archives"][number]["blocks"][number]["transactions"][number];

function prove(f: Fixture) {
  return verifyLegacyCustodyTransfer(f.payment, f.receiver, f.custody, f.review, f.evidence);
}

function editBoth(f: Fixture, edit: (transaction: Transaction) => void) {
  for (const archive of f.evidence.archives) edit(archive.blocks[0]!.transactions[0]!);
}

function appendCredit(f: Fixture, target: PublicKey) {
  for (const archive of f.evidence.archives) {
    const move = archive.blocks[0]!.transactions[0]!;
    const feePayer = new PublicKey(move.transaction.message.accountKeys[0]!);
    const compiled = new SolanaTransaction({
      feePayer, recentBlockhash: move.transaction.message.recentBlockhash,
    }).add(SystemProgram.transfer({ fromPubkey: feePayer, toPubkey: target, lamports: 1 })).compileMessage();
    const credit: Transaction = {
      version: "legacy",
      transaction: { signatures: [], message: {
        header: compiled.header, recentBlockhash: compiled.recentBlockhash,
        accountKeys: compiled.accountKeys.map((key) => key.toBase58()), instructions: compiled.instructions,
      } },
      meta: { err: null, innerInstructions: [], preTokenBalances: [], postTokenBalances: [] },
    };
    f.sign(credit);
    archive.blocks[1]!.transactions.push(credit);
  }
}

const v1Config = {
  computeUnitLimit: 200_000, heapSize: null, loadedAccountsDataSizeLimit: 64 * 1024, priorityFee: null,
};

function appendV1Credit(f: Fixture, target: PublicKey) {
  const payer = Keypair.fromSeed(Buffer.alloc(32, 235));
  const recentBlockhash = f.transferBlock.blockhash;
  const transfer = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: target, lamports: 1 });
  const compiled = compileTransactionMessage({
    version: 1,
    feePayer: { address: address(payer.publicKey.toBase58()) },
    lifetimeConstraint: { blockhash: blockhash(recentBlockhash), lastValidBlockHeight: 100n },
    config: { computeUnitLimit: v1Config.computeUnitLimit, loadedAccountsDataSizeLimit: v1Config.loadedAccountsDataSizeLimit },
    instructions: [{
      programAddress: address(transfer.programId.toBase58()),
      accounts: [
        { address: address(payer.publicKey.toBase58()), role: AccountRole.WRITABLE_SIGNER },
        { address: address(target.toBase58()), role: AccountRole.WRITABLE },
      ],
      data: transfer.data,
    }],
  });
  const messageBytes = getCompiledTransactionMessageEncoder().encode(compiled);
  const signature = encode58(ed25519.sign(Uint8Array.from(messageBytes), payer.secretKey.subarray(0, 32)));
  const { header, staticAccounts, instructionHeaders, instructionPayloads } = compiled;
  const evidence: LegacyCustodyTransferEvidence = f.evidence;
  for (const archive of evidence.archives) {
    archive.blocks[1]!.transactions.push({
      version: 1, meta: { err: null, innerInstructions: [], preTokenBalances: [], postTokenBalances: [] },
      transaction: {
        signatures: [signature],
        message: {
          accountKeys: staticAccounts, recentBlockhash, transactionConfig: v1Config,
          header: {
            numRequiredSignatures: header.numSignerAccounts,
            numReadonlySignedAccounts: header.numReadonlySignerAccounts,
            numReadonlyUnsignedAccounts: header.numReadonlyNonSignerAccounts,
          },
          instructions: instructionHeaders.map(({ programAccountIndex }, index) => {
            const { instructionAccountIndices, instructionData } = instructionPayloads[index]!;
            return { programIdIndex: programAccountIndex, accounts: instructionAccountIndices,
              data: encode58(Uint8Array.from(instructionData)), stackHeight: 1 };
          }),
        },
      },
    });
  }
}

function quiet(f: Fixture) {
  const [first, second] = f.evidence.archives;
  return verifyLegacyCustodyQuietInterval(f.payment, f.receiver, f.transferBlock, f.review.through, [
    { ...first, blocks: first.blocks.slice(1) },
    { ...second, blocks: second.blocks.slice(1) },
  ]);
}

test("custody proof binds the exact signed release and full amount above safe-integer range", () => {
  const f = legacyTransferUnitFixture();
  const result = prove(f);
  const amount = f.custody.mints[0]!.closingAtoms;
  const approval = f.review.payments[0]!;
  const transaction = f.evidence.archives[0].blocks[0]!.transactions[0]!;
  const mint = new PublicKey(f.mint);
  assert.match(result.transferSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.mints, [{
    mint: f.mint, amount, nonce: approval.nonce, initiator: approval.initiator,
    signature: transaction.transaction.signatures[0],
    slot: f.transferBlock.slot, transactionIndex: 0,
    sourceAta: tokenAddress(new PublicKey(f.payment.deposit.escrow.instance), mint).toBase58(),
    receivingAta: tokenAddress(new PublicKey(f.receiver.configId), mint).toBase58(),
  }]);
  const [first, second] = f.evidence.archives;
  assert.deepEqual(verifyLegacyCustodyTransfer(
    f.payment, f.receiver, f.custody, f.review, { archives: [second, first] },
  ), result);
});

test("custody release requires reviewed signer positions and signed instruction order", () => {
  const role = legacyTransferUnitFixture();
  editBoth(role, (entry) => {
    const [open, release] = entry.transaction.message.instructions;
    open!.accounts[1] = release!.accounts[1]!;
    role.sign(entry);
  });
  assert.throws(() => prove(role), /reviewed atomic route/i);

  const order = legacyTransferUnitFixture();
  editBoth(order, (entry) => {
    const [open, release, close] = entry.transaction.message.instructions;
    entry.transaction.message.instructions = [close!, release!, open!];
    const [opening, middle, closing] = entry.meta.innerInstructions;
    entry.meta.innerInstructions = [{ ...closing!, index: 0 }, middle!, { ...opening!, index: 2 }];
    order.sign(entry);
  });
  assert.throws(() => prove(order), /atomically open and restore/i);

  const unsigned = legacyTransferUnitFixture();
  editBoth(unsigned, (entry) => {
    entry.transaction.signatures[1] = encode58(Buffer.alloc(64, 8));
  });
  assert.throws(() => prove(unsigned), /does not match its signatures/i);
});

test("verified release must spend the full reviewed mint amount at a fresh approved nonce", () => {
  const f = legacyTransferUnitFixture("58");
  const amount = f.custody.mints[0]!;
  const nonce = BigInt(f.review.payments[0]!.nonce);
  for (const archive of f.evidence.archives)
    archive.blocks[0]!.transactions[0] = f.buildTransaction(amount, nonce, 57n);
  assert.throws(() => prove(f), /reviewed recipient, amount or nonce/i);

  const staleNonce = legacyTransferUnitFixture("58");
  staleNonce.review.payments[0]!.nonce = staleNonce.payment.nonces[0]!.nonce;
  assert.throws(() => prove(staleNonce), /fresh reviewed nonce/i);

  const foreignMint = legacyTransferUnitFixture("58");
  foreignMint.review.payments[0]!.mint = syntheticTransferKey(224).toBase58();
  assert.throws(() => prove(foreignMint), /one custody release per positive mint/i);
});

test("custody proof requires the canonical receiving ATA, mint and exact transfer CPI", () => {
  const wrongAta = legacyTransferUnitFixture("58");
  editBoth(wrongAta, (entry) => {
    const release = entry.transaction.message.instructions[1]!;
    release.accounts[7] = release.accounts[8]!;
    wrongAta.sign(entry);
  });
  assert.throws(() => prove(wrongAta), /accounts differ from the reviewed vault/i);

  const wrongMint = legacyTransferUnitFixture("58");
  editBoth(wrongMint, (entry) => {
    entry.meta.postTokenBalances[1]!.mint = syntheticTransferKey(225).toBase58();
  });
  assert.throws(() => prove(wrongMint), /misbound classic SPL custody balance/i);

  const wrongCpi = legacyTransferUnitFixture("58");
  editBoth(wrongCpi, (entry) => {
    const transfer = entry.meta.innerInstructions[1]!.instructions[0]!;
    [transfer.accounts[0], transfer.accounts[2]] = [transfer.accounts[2]!, transfer.accounts[0]!];
  });
  assert.throws(() => prove(wrongCpi), /exact classic SPL TransferChecked/i);
});

test("both archives must establish source-to-zero and receiver-from-zero balance changes", () => {
  const overpaid = legacyTransferUnitFixture("58");
  overpaid.evidence.archives[1].blocks[0]!.transactions[0]!.meta.postTokenBalances[1]!.uiTokenAmount.amount = "59";
  assert.throws(() => prove(overpaid), /disagree on custody execution metadata/i);
  overpaid.evidence.archives[0].blocks[0]!.transactions[0]!.meta.postTokenBalances[1]!.uiTokenAmount.amount = "59";
  assert.throws(() => prove(overpaid), /exact escrow amount/i);

  const existing = legacyTransferUnitFixture("58");
  editBoth(existing, (entry) => { entry.meta.preTokenBalances[1]!.uiTokenAmount.amount = "1"; });
  assert.throws(() => prove(existing), /exact escrow amount/i);

  const residual = legacyTransferUnitFixture("58");
  editBoth(residual, (entry) => { entry.meta.postTokenBalances[0]!.uiTokenAmount.amount = "1"; });
  assert.throws(() => prove(residual), /exact escrow amount/i);

  const duplicateBalance = legacyTransferUnitFixture("58");
  editBoth(duplicateBalance, (entry) => { entry.meta.postTokenBalances.push(entry.meta.postTokenBalances[1]!); });
  assert.throws(() => prove(duplicateBalance), /duplicate token balance account index/i);
});

test("the archival window rejects a duplicate signature, unrelated write or extra release", () => {
  const duplicate = legacyTransferUnitFixture("58");
  for (const archive of duplicate.evidence.archives)
    archive.blocks[1]!.transactions.push(structuredClone(archive.blocks[0]!.transactions[0]!));
  assert.throws(() => prove(duplicate), /repeats a transaction signature/i);

  const extra = legacyTransferUnitFixture("58");
  const nonce = BigInt(extra.review.payments[0]!.nonce);
  for (const archive of extra.evidence.archives)
    archive.blocks[1]!.transactions.push(extra.buildTransaction(extra.custody.mints[0]!, nonce + 1n));
  assert.throws(() => prove(extra), /unexpected custody account activity or repeated release/i);

  const unrelated = legacyTransferUnitFixture("58");
  appendCredit(unrelated, tokenAddress(new PublicKey(unrelated.receiver.configId), new PublicKey(unrelated.mint)));
  assert.throws(() => prove(unrelated), /unexpected custody account activity or repeated release/i);
});

test("custody finality rejects writable access to the pinned receiving configuration", () => {
  const f = legacyTransferUnitFixture("58");
  appendCredit(f, new PublicKey(f.receiver.configId));
  assert.throws(() => prove(f), /vault deployment or configuration was writable/i);
});

test("custody proof rejects conflicting or missing canonical archive evidence", () => {
  const reorg = legacyTransferUnitFixture("58");
  reorg.evidence.archives[1].blocks[1]!.blockhash = syntheticTransferKey(226).toBase58();
  assert.throws(() => prove(reorg), /archives disagree on finalized block headers/i);
  const failed = legacyTransferUnitFixture("58");
  editBoth(failed, (entry) => { entry.meta.err = { InstructionError: [1, "Custom"] }; });
  assert.throws(() => prove(failed), /lacks a reviewed custody release/i);
});

test("verified zero-balance mints need no release", () => {
  const f = legacyTransferUnitFixture("0");
  assert.deepEqual(f.review.payments, []);
  assert.deepEqual(prove(f).mints, []);
});

test("activation review extends the finalized transfer without intervening custody writes", () => {
  const f = legacyTransferUnitFixture("58");
  const lower = f.evidence.archives[0].blocks[0]!;
  const check = () => verifyLegacyCustodyQuietInterval(f.payment, f.receiver, lower, f.review.through, [
    { ...f.evidence.archives[0], blocks: f.evidence.archives[0].blocks.slice(1) },
    { ...f.evidence.archives[1], blocks: f.evidence.archives[1].blocks.slice(1) },
  ]);
  assert.match(check(), /^[a-f0-9]{64}$/);
  appendCredit(f, tokenAddress(new PublicKey(f.receiver.configId), new PublicKey(f.mint)));
  assert.throws(check, /vault state was writable after the reviewed transfer/i);
});

test("custody and activation archive scans accept an unrelated signed v1 transfer", () => {
  const f = legacyTransferUnitFixture("58");
  appendV1Credit(f, syntheticTransferKey(237));
  assert.equal(prove(f).mints.length, 1);
  assert.match(quiet(f), /^[a-f0-9]{64}$/);
});

test("custody and activation scans reject a signed v1 write to protected vault state", () => {
  const f = legacyTransferUnitFixture("58");
  appendV1Credit(f, new PublicKey(f.receiver.configId));
  assert.throws(() => prove(f), /vault deployment or configuration was writable/i);
  assert.throws(() => quiet(f), /vault state was writable after the reviewed transfer/i);
});

test("a legacy-signed custody release cannot be relabeled as v1", () => {
  const f = legacyTransferUnitFixture("58");
  const evidence: LegacyCustodyTransferEvidence = f.evidence;
  for (const [index, archive] of evidence.archives.entries()) {
    const tx = f.evidence.archives[index]!.blocks[0]!.transactions[0]!;
    archive.blocks[0]!.transactions[0] = {
      ...tx, version: 1, transaction: {
        ...tx.transaction, message: { ...tx.transaction.message, transactionConfig: v1Config },
      },
    };
  }
  assert.throws(() => prove(f), /custody release must use a legacy message/i);
});
