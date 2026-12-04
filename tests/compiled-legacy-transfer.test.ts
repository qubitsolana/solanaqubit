import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519";
import { address } from "@solana/kit";
import { type Connection, Message, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { LegacyArchiveBlock } from "../src/legacy-cutover-archive.js";
import {
  type LegacyCustodyTransferReview,
  verifyLegacyCustodyTransfer,
} from "../src/legacy-custody-transfer.js";
import type { LegacyWithdrawalCutoverReview } from "../src/legacy-withdrawal-cutover.js";
import type { MigrationReceiver } from "../src/migration.js";
import { encode58, TOKEN_PROGRAM, VaultClient } from "../src/vault.js";
import {
  COMPILED_LEGACY_ESCROW_PROGRAM,
  COMPILED_RECEIVING_VAULT_PROGRAM,
  compiledLegacyTransferFixture,
  UPGRADEABLE_LOADER,
} from "./compiled-legacy-transfer-fixture.js";
import { svmConnection } from "./svm.js";

const escrowPath = process.env.LEGACY_ESCROW_REHEARSAL_ELF;
const expectedEscrowSha256 = process.env.LEGACY_ESCROW_REHEARSAL_SHA256;
const skip = escrowPath === undefined && expectedEscrowSha256 === undefined
  ? "Supply the reviewed legacy escrow ELF and its independent SHA-256 to run the compiled rehearsal."
  : false;
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const fixtureKey = (label: string) => new PublicKey(Buffer.from(sha256(label), "hex")).toBase58();

async function rehearsal() {
  assert.ok(escrowPath && expectedEscrowSha256, "Set both LEGACY_ESCROW_REHEARSAL_ELF and LEGACY_ESCROW_REHEARSAL_SHA256.");
  assert.match(expectedEscrowSha256, /^[0-9a-f]{64}$/i, "Use a complete hexadecimal SHA-256 digest.");
  const escrowElf = readFileSync(escrowPath);
  const escrowSha = sha256(escrowElf);
  assert.equal(escrowSha, expectedEscrowSha256.toLowerCase(), "The legacy escrow ELF differs from the reviewed digest.");
  const receiverElf = readFileSync(new URL("../../target/deploy/zer0_vault.so", import.meta.url));
  const bank = svmConnection(COMPILED_RECEIVING_VAULT_PROGRAM);
  const loader = address(UPGRADEABLE_LOADER.toBase58());
  bank.svm.addProgramWithLoader(address(COMPILED_LEGACY_ESCROW_PROGRAM.toBase58()), escrowElf, loader);
  bank.svm.addProgramWithLoader(address(COMPILED_RECEIVING_VAULT_PROGRAM.toBase58()), receiverElf, loader);
  const fixture = await compiledLegacyTransferFixture(bank, { amount: 9_007_199_254_740_997n });
  return { fixture, escrowSha, receiverSha: sha256(receiverElf) };
}

type Rehearsal = Awaited<ReturnType<typeof rehearsal>>;

async function captureSweep({ fixture }: Rehearsal, instructions: TransactionInstruction[]) {
  fixture.bank.svm.warpToSlot(200n);
  fixture.bank.captureNextTransaction();
  const signature = await fixture.submit(instructions);
  const captured = await fixture.bank.getTransaction(signature);
  assert.ok(captured?.meta, "LiteSVM must return the executed custody transaction metadata.");
  assert.equal(captured.version, "legacy");
  const message = captured.transaction.message;
  assert.ok(message instanceof Message);
  return {
    slot: captured.slot, signature, message, meta: captured.meta,
    transaction: {
      version: captured.version,
      meta: captured.meta,
      transaction: {
        signatures: captured.transaction.signatures,
        message: {
          header: message.header,
          recentBlockhash: message.recentBlockhash,
          accountKeys: message.accountKeys.map((key) => key.toBase58()),
          instructions: message.instructions,
        },
      },
    },
  };
}

function verifySweep(rehearsal: Rehearsal, captured: Awaited<ReturnType<typeof captureSweep>>) {
  const { fixture: f, escrowSha, receiverSha } = rehearsal;
  const mint = f.mint.toBase58();
  const amount = f.amount.toString();
  const genesisHash = fixtureKey("offline escrow rehearsal genesis");
  const lower = { slot: captured.slot - 1, blockhash: captured.message.recentBlockhash };
  const through = { slot: captured.slot, blockhash: fixtureKey(captured.signature) };
  const privateTip = { slot: 300, blockhash: fixtureKey("offline private archive tip") };
  const privateGenesis = fixtureKey("offline private genesis");
  const pause = {
    signature: encode58(Buffer.alloc(64, 12)),
    slot: lower.slot, transactionIndex: 0, instructionIndex: 0, innerIndex: null,
  };
  const providers = ["litesvm-projection-a", "litesvm-projection-b"] as const;
  const payment: LegacyWithdrawalCutoverReview = {
    deposit: {
      escrow: {
        programId: COMPILED_LEGACY_ESCROW_PROGRAM.toBase58(),
        instance: f.instance.toBase58(), instanceSeed: f.seed.toBase58(), releaseSha256: escrowSha,
      },
      archive: {
        providers, genesisHash, upper: lower,
        lower: { slot: lower.slot - 1, blockhash: fixtureKey("offline escrow review opening") },
      },
      channel: { provider: "offline-private-a", genesisHash: privateGenesis, through: privateTip },
      mints: [{
        mint, escrowTokenProgram: TOKEN_PROGRAM.toBase58(), escrowDecimals: f.decimals,
        channelMint: fixtureKey("offline private mint"), tokenProgram: TOKEN_PROGRAM.toBase58(),
        mintAuthority: f.payer.publicKey.toBase58(), pause,
      }],
    },
    escrowThrough: lower,
    escrowPriorNonceCeiling: (f.nonce - 1n).toString(),
    channelArchive: {
      providers: ["offline-private-a", "offline-private-b"], genesisHash: privateGenesis, upper: privateTip,
      lower: { slot: privateTip.slot - 1, blockhash: fixtureKey("offline private archive opening") },
    },
    withdrawalProgram: { programId: fixtureKey("offline withdrawal program"), releaseSha256: sha256("offline withdrawal ELF") },
    releasePauses: [{ mint, pause }],
    nonces: [],
  };
  const receiver: MigrationReceiver = {
    ledgerId: "11111111-1111-4111-8111-111111111111",
    programId: COMPILED_RECEIVING_VAULT_PROGRAM.toBase58(), configId: f.config.toBase58(),
    releaseSha256: receiverSha, genesisHash, assets: [{ mint, decimals: f.decimals }],
  };
  const custody = {
    custodySha256: sha256(JSON.stringify({ mint, amount, fixture: "compiled-escrow" })),
    mints: [{ mint, openingAtoms: "0", closingAtoms: amount, depositedAtoms: amount, paidAtoms: "0" }],
  };
  const review: LegacyCustodyTransferReview = {
    through, admin: f.admin.publicKey.toBase58(), operator: f.operator.publicKey.toBase58(),
    payments: [{ mint, nonce: f.nonce.toString(), initiator: f.initiator.toBase58() }],
  };
  // LiteSVM has no archive service. Both fixture projections contain the same locally executed
  // message, inner instructions and pre/post token balances, under synthetic block anchors.
  const block: LegacyArchiveBlock = {
    ...through, parentSlot: lower.slot, previousBlockhash: lower.blockhash, transactions: [captured.transaction],
  };
  return verifyLegacyCustodyTransfer(payment, receiver, custody, review, {
    archives: [
      { provider: providers[0], genesisHash, blocks: [structuredClone(block)] },
      { provider: providers[1], genesisHash, blocks: [structuredClone(block)] },
    ],
  });
}

test("compiled legacy escrow proves a full custody sweep, rejects replay and backs an ordinary payout", { skip }, async () => {
  const run = await rehearsal();
  const { fixture: f } = run;
  const opening = await f.readCustody();
  assert.deepEqual(opening, {
    source: f.amount, receiving: 0n, depositsBlocked: true, withdrawalsBlocked: true, nonceConsumed: false,
  });

  // The closing gate uses the wrong administrator. The preceding SPL debit and nonce consumption roll back.
  await assert.rejects(f.submit(f.sweep({ invalidClose: true })), (error: unknown) =>
    error instanceof Error && /index: 2, error: InstructionErrorCustom \{ code: 5 \}/.test(error.message) &&
    error.message.includes("Program " + TOKEN_PROGRAM.toBase58() + " success"));
  assert.deepEqual(await f.readCustody(), opening);

  const capture = await captureSweep(run, f.sweep());
  const closing = await f.readCustody();
  assert.deepEqual(closing, { ...opening, source: 0n, receiving: f.amount, nonceConsumed: true });
  assert.deepEqual(capture.meta.innerInstructions?.map(({ instructions }) =>
    instructions.map((ix) => "stackHeight" in ix ? ix.stackHeight : null)), [[2], [2, 2], [2]]);
  const proof = verifySweep(run, capture);
  assert.match(proof.transferSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(proof.mints, [{
    mint: f.mint.toBase58(), amount: f.amount.toString(), nonce: f.nonce.toString(),
    initiator: f.initiator.toBase58(), signature: capture.signature, slot: capture.slot,
    transactionIndex: 0, sourceAta: f.sourceAta.toBase58(), receivingAta: f.receivingAta.toBase58(),
  }]);

  // A fresh blockhash lets the compiled escrow exercise its nonce check.
  await assert.rejects(f.submit(f.sweep()), /index: 1, error: InstructionErrorCustom \{ code: 12 \}/);
  assert.deepEqual(await f.readCustody(), closing);

  const receiver = new VaultClient(
    f.bank as unknown as Connection, COMPILED_RECEIVING_VAULT_PROGRAM.toBase58(), f.config.toBase58(),
  );
  const payout = {
    id: "compiled-rehearsal-payout", payoutId: Buffer.alloc(32, 43), mint: f.mint.toBase58(),
    recipient: f.initiator.toBase58(), amount: "19",
  };
  const prepared = await receiver.prepare(payout, {
    publicKey: f.receivingOperator.publicKey.toBase58(),
    async sign(message) { return ed25519.sign(message, f.receivingOperator.secretKey.subarray(0, 32)); },
  });
  assert.equal(await receiver.payoutExists(payout), false);
  assert.equal(await receiver.broadcast(prepared.encoded), prepared.signature);
  assert.equal(await receiver.payoutExists(payout), true);
  assert.equal((await f.bank.getTokenAccountBalance(f.initiatorAta)).value.amount, payout.amount);
  assert.deepEqual(await f.readCustody(), { ...closing, receiving: f.amount - BigInt(payout.amount) });
});

test("custody verifier rejects an executed release to a different canonical token account", { skip }, async () => {
  const run = await rehearsal();
  const { fixture: f } = run;
  const capture = await captureSweep(run, f.sweep({ receiver: f.initiator, destinationAta: f.initiatorAta }));
  assert.deepEqual(await f.readCustody(), {
    source: 0n, receiving: 0n, depositsBlocked: true, withdrawalsBlocked: true, nonceConsumed: true,
  });
  assert.equal((await f.bank.getTokenAccountBalance(f.initiatorAta)).value.amount, f.amount.toString());
  assert.throws(() => verifySweep(run, capture), /differs from the reviewed recipient, amount or nonce/i);
});
