import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import type { LegacyPaymentMigrationReview } from "../src/legacy-payment-migration.js";
import {
  deriveLegacyArchiveCaptureScope, deriveLegacyBankCaptureScope,
} from "../src/legacy-rpc-evidence-plan.js";
import { encode58, TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";

const publicKey = (n: number) => new PublicKey(Buffer.alloc(32, n));
const key = (n: number) => publicKey(n).toBase58();
const at = (slot: number) => ({ slot, blockhash: key(slot) });

function fixture() {
  const [sourceProgram, receiverProgram, seed, admin] = [publicKey(1), publicKey(2), publicKey(3), publicKey(4)];
  const [instance] = PublicKey.findProgramAddressSync([Buffer.from("instance"), seed.toBuffer()], sourceProgram);
  const [config] = PublicKey.findProgramAddressSync([Buffer.from("config"), admin.toBuffer()], receiverProgram);
  const mints = [publicKey(6), publicKey(5)];
  const publicGenesis = key(7);
  const privateGenesis = key(8);
  const archive = {
    providers: ["public-a", "public-b"], genesisHash: publicGenesis, lower: at(10), upper: at(12),
  } as const;
  const channelArchive = {
    providers: ["private-a", "private-b"], genesisHash: privateGenesis, lower: at(20), upper: at(22),
  } as const;
  const pause = { signature: "synthetic", slot: 12, transactionIndex: 0, instructionIndex: 0, innerIndex: null };
  const escrowThrough = at(16);
  const through = at(17);
  const releaseSha256 = "a".repeat(64);
  const review: LegacyPaymentMigrationReview = {
    approver: key(30),
    payment: {
      deposit: {
        archive, channel: { provider: "private-a", genesisHash: privateGenesis, through: at(21) },
        escrow: {
          programId: sourceProgram.toBase58(), instance: instance.toBase58(), instanceSeed: seed.toBase58(), releaseSha256,
        },
        mints: mints.map((mint, index) => ({
          mint: mint.toBase58(), channelMint: key(31 + index), mintAuthority: key(33),
          tokenProgram: TOKEN_PROGRAM.toBase58(), escrowTokenProgram: TOKEN_PROGRAM.toBase58(), escrowDecimals: 6, pause,
        })),
      },
      channelArchive, escrowThrough, escrowPriorNonceCeiling: "0", nonces: [], releasePauses: [],
      withdrawalProgram: { programId: key(34), releaseSha256 },
    },
    transfer: { through, admin: key(35), operator: key(36), payments: [] },
    source: {
      deploymentId: "a".repeat(32), writerEpoch: "1", sourceReleaseSha256: releaseSha256,
      source: { ledgerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", checkpoint: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      receiver: {
        ledgerId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", genesisHash: publicGenesis, releaseSha256,
        programId: receiverProgram.toBase58(), configId: config.toBase58(),
        assets: mints.map((mint) => ({ mint: mint.toBase58(), decimals: 6 })),
      },
      observers: [{ name: "one", signer: key(37) }, { name: "two", signer: key(38) }], mintProfiles: [],
    },
    custody: { observers: [{ name: "one", signer: key(37) }, { name: "two", signer: key(38) }], mints: [] },
    receivingVault: { binaryByteLength: 10, admin: admin.toBase58(), operator: key(39) },
    sourceProgram: { binaryByteLength: 10, upgradeAuthority: null },
  };
  return { review, mints, instance, config, sourceProgram, receiverProgram, archive, channelArchive };
}

test("derives the exact public, private, transfer, and activation archive intervals", () => {
  const { review, archive, channelArchive } = fixture();
  assert.deepEqual(deriveLegacyArchiveCaptureScope(review, "public-cutoff"), { ...archive, upper: at(16) });
  assert.deepEqual(deriveLegacyArchiveCaptureScope(review, "private-cutoff"), channelArchive);
  assert.deepEqual(deriveLegacyArchiveCaptureScope(review, "custody-transfer"), { ...archive, lower: at(16), upper: at(17) });
  assert.deepEqual(deriveLegacyArchiveCaptureScope(review, "activation-window", at(18)), {
    ...archive, lower: at(17), upper: at(18),
  });
});

test("derives sorted bank sets with only the required reviewed custody accounts", () => {
  const { review, mints, instance, config, sourceProgram, receiverProgram, archive } = fixture();
  const sourceAccounts = mints.flatMap((mint) => [mint, tokenAddress(instance, mint)]);
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const programAccounts = [sourceProgram, receiverProgram].flatMap((program) => [
    program, PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0],
  ]);
  const receiverAccounts = mints.flatMap((mint) => [
    tokenAddress(config, mint),
    PublicKey.findProgramAddressSync([Buffer.from("asset"), config.toBuffer(), mint.toBuffer()], receiverProgram)[0],
  ]);
  const escrow = sourceAccounts.map((account) => account.toBase58()).sort();
  const receiving = [...sourceAccounts, ...receiverAccounts, ...programAccounts, config]
    .map((account) => account.toBase58()).sort();
  for (const [stage, tip, addresses] of [
    ["escrow-open", at(10), escrow],
    ["escrow-cutoff", at(16), escrow],
    ["receiving-open", at(16), receiving],
    ["receiving-close", at(17), receiving],
    ["activation-close", at(18), receiving],
  ] as const) {
    assert.deepEqual(deriveLegacyBankCaptureScope(review, stage, stage === "activation-close" ? tip : undefined),
      { genesisHash: archive.genesisHash, tip, addresses });
  }
});

test("permits only activation to extend the review, at a distinct newer bank", () => {
  const { review } = fixture();
  assert.throws(() => deriveLegacyArchiveCaptureScope(review, "public-cutoff", at(18)), /only activation/i);
  assert.throws(() => deriveLegacyBankCaptureScope(review, "receiving-open", at(18)), /only activation/i);
  for (const fresh of [undefined, at(16), at(17), { ...at(18), blockhash: at(17).blockhash }]) {
    assert.throws(() => deriveLegacyArchiveCaptureScope(review, "activation-window", fresh));
    assert.throws(() => deriveLegacyBankCaptureScope(review, "activation-close", fresh));
  }
  review.transfer.through = at(16);
  assert.throws(() => deriveLegacyArchiveCaptureScope(review, "activation-window", at(18)), /extend/);
  assert.throws(() => deriveLegacyBankCaptureScope(review, "activation-close", at(18)), /extend/);
});

test("rejects misbound custody PDAs, unsupported assets and duplicate scope addresses", () => {
  const { review } = fixture();
  const { escrow, mints } = review.payment.deposit;
  const mint = { ...mints[0]! };
  const instance = escrow.instance;
  escrow.instance = key(44);
  assert.throws(() => deriveLegacyBankCaptureScope(review, "escrow-open"), /escrow instance/);
  escrow.instance = instance;
  mints[0]!.escrowTokenProgram = key(44);
  assert.throws(() => deriveLegacyBankCaptureScope(review, "escrow-open"), /classic SPL/);
  mints[0] = mint;
  mints.push(mint);
  assert.throws(() => deriveLegacyBankCaptureScope(review, "escrow-cutoff"), /distinct/);
  mints.pop();
  review.source.receiver.configId = key(44);
  assert.throws(() => deriveLegacyBankCaptureScope(review, "receiving-close"), /reviewed receiving vault/);
});

test("plans and normalizes saved custody receipts with exact 64-bit lamports", async (t) => {
  const { review } = fixture();
  const dir = await mkdtemp(join(tmpdir(), "qubit-rpc-evidence-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reviewPath = join(dir, "review.json");
  const capturePath = join(dir, "capture.json");
  await writeFile(reviewPath, JSON.stringify(review));
  const scope = deriveLegacyBankCaptureScope(review, "receiving-close");
  const cli = (operation: string, ...options: string[]) => JSON.parse(execFileSync(process.execPath, [
    "build/src/legacy-rpc-evidence-cli.js", operation, "receiving-close", "--review", reviewPath, ...options,
  ], { encoding: "utf8", stdio: "pipe", env: {} }));
  assert.deepEqual(cli("plan").scope, scope);
  const response = (id: string | number, result: unknown) => ({ jsonrpc: "2.0", id, result });
  const capture = {
    genesis: response("genesis", scope.genesisHash),
    block: response(scope.tip.slot, { blockhash: scope.tip.blockhash }),
    batches: [{ addresses: scope.addresses, response: response("accounts:0", {
      context: { slot: scope.tip.slot },
      value: scope.addresses.map(() => ({ owner: key(44), data: ["AA==", "base64"], executable: false, lamports: "RAW" })),
    }) }],
  };
  const raw = JSON.stringify(capture);
  await writeFile(capturePath, raw.replaceAll('"RAW"', "18446744073709551615"));
  assert.deepEqual(cli("normalize", "--input", capturePath), {
    genesisHash: scope.genesisHash, tip: scope.tip, accounts: scope.addresses.map((address) => ({
      address, owner: key(44), data: "AA==", executable: false, lamports: "18446744073709551615",
    })),
  });
  await writeFile(capturePath, raw.replaceAll('"RAW"', "18e3"));
  assert.throws(() => cli("normalize", "--input", capturePath), (error: unknown) =>
    error instanceof Error && "stderr" in error && /exact account lamports/.test(String(error.stderr)));
});

test("offline archive normalization preserves an exact v1 fee from the raw RPC integer", async (t) => {
  const { review } = fixture();
  const scope = deriveLegacyArchiveCaptureScope(review, "public-cutoff");
  const dir = await mkdtemp(join(tmpdir(), "qubit-archive-v1-fee-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reviewPath = join(dir, "review.json");
  const capturePath = join(dir, "capture.json");
  const tx = { version: 1, transaction: {
    signatures: [encode58(Buffer.alloc(64, 7))], message: {
      accountKeys: [key(6)], instructions: [], recentBlockhash: scope.lower.blockhash,
      header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
      transactionConfig: { computeUnitLimit: 40_000, heapSize: null, loadedAccountsDataSizeLimit: 2_000_000, priorityFee: "RAW" },
    },
  }, meta: { err: null } };
  const captures = scope.providers.map((provider) => ({
    provider,
    genesis: { jsonrpc: "2.0", id: "genesis", result: scope.genesisHash },
    blocks: [{ jsonrpc: "2.0", id: scope.upper.slot, result: {
      blockhash: scope.upper.blockhash, parentSlot: scope.lower.slot, previousBlockhash: scope.lower.blockhash, transactions: [tx],
    } }],
  }));
  await Promise.all([
    writeFile(reviewPath, JSON.stringify(review)),
    writeFile(capturePath, JSON.stringify(captures).replaceAll('"RAW"', "18446744073709551615")),
  ]);
  const result = JSON.parse(execFileSync(process.execPath, [
    "build/src/legacy-rpc-evidence-cli.js", "normalize", "public-cutoff", "--review", reviewPath, "--input", capturePath,
  ], { encoding: "utf8", stdio: "pipe", env: {} }));
  assert.equal(result[0].blocks[0].transactions[0].transaction.message.transactionConfig.priorityFee, "18446744073709551615");
});
