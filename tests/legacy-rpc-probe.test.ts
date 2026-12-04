import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  legacyArchiveTransactionSha256, projectLegacyArchiveTransaction,
} from "../src/legacy-cutover-archive.js";
import { legacyDepositEventId } from "../src/legacy-deposit-credit.js";
import type { LegacyPaymentMigrationReview } from "../src/legacy-payment-migration.js";
import {
  archiveProbePlan, deriveArchiveProbeReference, verifyArchiveProbes,
} from "../src/legacy-rpc-probe.js";
import { TOKEN_PROGRAM, encode58, tokenAddress } from "../src/vault.js";

const publicKey = (digit: number) => new PublicKey(Buffer.alloc(32, digit));
const key = (digit: number) => publicKey(digit).toBase58();
const signature = (digit: number) => encode58(Buffer.alloc(64, digit));
const anchor = (slot: number) => ({ slot, blockhash: key(slot) });
const envelope = <Id extends string | number, Result>(id: Id, result: Result) => ({ jsonrpc: "2.0", id, result });

const publicGenesis = key(3);
const privateGenesis = key(4);
const publicProviders = ["public-a", "public-b"] as const;
const privateProviders = ["private-a", "private-b"] as const;
const tokenProgram = TOKEN_PROGRAM.toBase58();
const privateMint = publicKey(7);
const mintAuthority = Keypair.fromSeed(Buffer.alloc(32, 8)).publicKey;
const txLeft = anchor(10);
const lookupLeft = anchor(11);
const cpiLeft = anchor(15);
const publicCutoff = anchor(16);
const privateLeft = anchor(20);
const privateCutoff = anchor(24);
const releaseSha256 = "a".repeat(64);
const pause = { signature: signature(51), slot: cpiLeft.slot, transactionIndex: 0, instructionIndex: 0, innerIndex: null };
const observers = [{ name: "observer-a", signer: key(53) }, { name: "observer-b", signer: key(54) }] as const;

const review: LegacyPaymentMigrationReview = {
  approver: key(50),
  payment: {
    deposit: {
      escrow: { programId: key(52), instance: key(55), instanceSeed: key(56), releaseSha256 },
      archive: { providers: publicProviders, genesisHash: publicGenesis, lower: txLeft, upper: cpiLeft },
      channel: { provider: privateProviders[0], genesisHash: privateGenesis, through: privateCutoff },
      mints: [{
        mint: key(9), channelMint: privateMint.toBase58(), mintAuthority: mintAuthority.toBase58(),
        tokenProgram, escrowTokenProgram: tokenProgram, escrowDecimals: 6, pause,
      }],
    },
    escrowThrough: publicCutoff,
    channelArchive: { providers: privateProviders, genesisHash: privateGenesis, lower: privateLeft, upper: privateCutoff },
    escrowPriorNonceCeiling: "0", nonces: [], releasePauses: [],
    withdrawalProgram: { programId: key(57), releaseSha256 },
  },
  source: {
    deploymentId: "a".repeat(32), writerEpoch: "1", sourceReleaseSha256: releaseSha256,
    source: { ledgerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", checkpoint: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
    receiver: {
      ledgerId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", genesisHash: publicGenesis, releaseSha256,
      programId: key(58), configId: key(59), assets: [{ mint: key(9), decimals: 6 }],
    },
    observers, mintProfiles: [],
  },
  custody: { observers, mints: [] },
  transfer: { through: anchor(19), admin: key(60), operator: key(61), payments: [] },
  receivingVault: { binaryByteLength: 10, admin: key(62), operator: key(61) },
  sourceProgram: { binaryByteLength: 10, upgradeAuthority: null },
};

type Version = "legacy" | 0 | 1;
type Instruction = { programIdIndex: number; accounts: number[]; data: string; stackHeight?: number };
type Balance = { accountIndex: number; mint: string; owner: string; programId: string;
  uiTokenAmount: { amount: string; decimals: number } };
type RpcTransaction = {
  version: Version;
  transaction: {
    signatures: string[];
    message: {
      accountKeys: string[];
      header: { numRequiredSignatures: number; numReadonlySignedAccounts: number; numReadonlyUnsignedAccounts: number };
      recentBlockhash: string;
      instructions: Instruction[];
      addressTableLookups?: { accountKey: string; writableIndexes: number[]; readonlyIndexes: number[] }[];
      transactionConfig?: {
        computeUnitLimit: number | null; heapSize: number | null;
        loadedAccountsDataSizeLimit: number | null; priorityFee: string | null;
      };
    };
  };
  meta: {
    err: null;
    loadedAddresses?: { writable: string[]; readonly: string[] };
    innerInstructions?: { index: number; instructions: Instruction[] }[] | null;
    preTokenBalances?: Balance[] | null;
    postTokenBalances?: Balance[] | null;
  };
};

function transaction(
  version: Version, digit: number, lower: ReturnType<typeof anchor>, accountKeys: string[],
  numReadonlyUnsignedAccounts: number, instructions: Instruction[],
): RpcTransaction {
  return {
    version,
    transaction: {
      signatures: [signature(digit)],
      message: { accountKeys, recentBlockhash: lower.blockhash, instructions,
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts } },
    },
    meta: { err: null },
  };
}

function v1Transaction() {
  const tx = transaction(1, 21, txLeft, [key(70), key(71)], 1, [{ programIdIndex: 1, accounts: [0], data: "2" }]);
  tx.transaction.message.transactionConfig = {
    computeUnitLimit: 160_000, heapSize: null, loadedAccountsDataSizeLimit: 262_144, priorityFee: "9007199254740993",
  };
  return tx;
}

function lookupTransaction() {
  const tx = transaction(0, 22, lookupLeft, [key(72), key(73)], 1,
    [{ programIdIndex: 1, accounts: [0, 2], data: "2" }]);
  tx.transaction.message.addressTableLookups = [{ accountKey: key(74), writableIndexes: [1], readonlyIndexes: [] }];
  tx.meta.loadedAddresses = { writable: [key(75)], readonly: [] };
  return tx;
}

function tokenCpiTransaction() {
  const [authority, source, destination, mint, outer] = [key(76), key(77), key(78), key(9), key(79)];
  const tx = transaction("legacy", 23, cpiLeft, [authority, source, destination, mint, outer, tokenProgram], 3,
    [{ programIdIndex: 4, accounts: [0, 1, 2, 3, 5], data: "2" }]);
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(37n, 1);
  data[9] = 6;
  const balance = (accountIndex: number, amount: string, owner: string): Balance => ({
    accountIndex, mint, owner, programId: tokenProgram, uiTokenAmount: { amount, decimals: 6 },
  });
  tx.meta.innerInstructions = [{ index: 0, instructions: [
    { programIdIndex: 5, accounts: [1, 3, 2, 0], data: encode58(data), stackHeight: 2 },
  ] }];
  tx.meta.preTokenBalances = [balance(1, "9007199254741994", authority), balance(2, "39", key(80))];
  tx.meta.postTokenBalances = [balance(1, "9007199254741957", authority), balance(2, "76", key(80))];
  return tx;
}

function privateCreditTransaction() {
  const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
  const recipient = Keypair.fromSeed(Buffer.alloc(32, 81)).publicKey;
  const destination = tokenAddress(recipient, privateMint).toBase58();
  const event = legacyDepositEventId({ signature: signature(25), instructionIndex: 0, innerIndex: null });
  const mintTo = Buffer.alloc(9);
  mintTo[0] = 7;
  mintTo.writeBigUInt64LE(157n, 1);
  return transaction("legacy", 24, privateLeft,
    [mintAuthority.toBase58(), privateMint.toBase58(), destination, memo, tokenProgram], 2, [
      { programIdIndex: 3, accounts: [0], data: encode58(Buffer.from(`private_channel:mint-idempotency:${event}`)) },
      { programIdIndex: 4, accounts: [1, 2, 0], data: encode58(mintTo) },
    ]);
}

function block(lower: ReturnType<typeof anchor>, upper: ReturnType<typeof anchor>, tx: RpcTransaction) {
  return envelope(upper.slot, {
    parentSlot: lower.slot, previousBlockhash: lower.blockhash, blockhash: upper.blockhash, transactions: [tx],
  });
}

const hashTransaction = (tx: RpcTransaction) => legacyArchiveTransactionSha256(projectLegacyArchiveTransaction(tx));

function publicFixture() {
  const versions = [
    ["v1", txLeft, lookupLeft, v1Transaction()],
    ["v0-lookups", lookupLeft, cpiLeft, lookupTransaction()],
    ["token-cpi", cpiLeft, publicCutoff, tokenCpiTransaction()],
  ] as const;
  const genesis = envelope("genesis", publicGenesis);
  const references = versions.map(([kind, lower, upper, tx]) => ({
    kind, lower, upper, signature: tx.transaction.signatures[0]!, transactionSha256: hashTransaction(tx),
  }));
  const blocks = versions.map(([, lower, upper, tx]) => block(lower, upper, tx));
  const captures = publicProviders.map((provider) => ({ provider, genesis, blocks: structuredClone(blocks) }));
  return { genesis, references, captures };
}

function privateFixture() {
  const genesis = envelope("genesis", privateGenesis);
  const tx = privateCreditTransaction();
  const blocks = [block(privateLeft, privateCutoff, tx)];
  const captures = privateProviders.map((provider) => ({ provider, genesis, blocks: structuredClone(blocks) }));
  const references = [{
    kind: "private-credit", lower: privateLeft, upper: privateCutoff,
    signature: tx.transaction.signatures[0]!, transactionSha256: hashTransaction(tx),
  }];
  return { references, captures };
}

test("public preflight pins v1, indexed v0 lookups and an exact positive SPL token CPI", () => {
  const { genesis, references, captures } = publicFixture();
  for (const [index, reference] of references.entries()) {
    assert.deepEqual(deriveArchiveProbeReference(review, "public", reference.kind, reference.signature, {
      genesis, block: captures[0]!.blocks[index],
    }), reference);
  }
  const plan = archiveProbePlan(review, "public", references.toReversed());
  assert.equal(plan.genesisHash, publicGenesis);
  assert.deepEqual(plan.providers, publicProviders);
  assert.deepEqual(plan.blocks.map(({ id }) => id), references.map(({ upper }) => upper.slot));
  assert.deepEqual(verifyArchiveProbes(review, "public", references, captures.toReversed()), {
    chain: "public", providers: publicProviders,
    checks: references.map(({ kind, upper, transactionSha256 }) => ({ kind, slot: upper.slot, transactionSha256 })),
  });
});

test("references in the same finalized block share one request and both get checked", () => {
  const { genesis, references, captures } = publicFixture();
  for (const capture of captures) {
    const lookup = capture.blocks.splice(1, 1)[0]!.result.transactions[0]!;
    lookup.transaction.message.recentBlockhash = txLeft.blockhash;
    capture.blocks[0]!.result.transactions.push(lookup);
  }
  const lookupRef = deriveArchiveProbeReference(review, "public", "v0-lookups", references[1]!.signature,
    { genesis, block: captures[0]!.blocks[0] });
  const sharedReferences = [references[0], lookupRef, references[2]];
  assert.deepEqual(archiveProbePlan(review, "public", sharedReferences).blocks.map(({ id }) => id),
    [lookupLeft.slot, publicCutoff.slot]);
  assert.deepEqual(verifyArchiveProbes(review, "public", sharedReferences, captures).checks.map(({ slot }) => slot),
    [lookupLeft.slot, lookupLeft.slot, publicCutoff.slot]);
});

test("two agreeing providers still need to match the independent transaction reference", () => {
  const { references, captures } = publicFixture();
  const wrongDigest = structuredClone(references);
  wrongDigest[0]!.transactionSha256 = "b".repeat(64);
  assert.throws(() => verifyArchiveProbes(review, "public", wrongDigest, captures), /reviewed reference digest/);
  const wrongAncestor = structuredClone(references);
  wrongAncestor[0]!.lower = { ...wrongAncestor[0]!.lower, blockhash: key(82) };
  assert.throws(() => verifyArchiveProbes(review, "public", wrongAncestor, captures), /finalized block anchors/);
  for (const capture of captures) {
    const tx = capture.blocks[0]!.result.transactions[0]!;
    tx.transaction.message.instructions[0]!.data = "3";
  }
  assert.throws(() => verifyArchiveProbes(review, "public", references, captures), /reviewed reference digest/);
});

test("public preflight rejects agreed stale, stripped or internally inconsistent responses", () => {
  const edits: [number, (tx: RpcTransaction) => void][] = [
    [0, (tx) => {
      tx.version = 0;
      delete tx.transaction.message.transactionConfig;
      tx.transaction.message.addressTableLookups = [];
    }],
    [0, (tx) => {
      tx.transaction.message.transactionConfig = {
        computeUnitLimit: null, heapSize: null, loadedAccountsDataSizeLimit: null, priorityFee: null,
      };
    }],
    [1, (tx) => { tx.transaction.message.instructions[0]!.accounts = [0]; }],
    [2, (tx) => { tx.meta.innerInstructions = null; }],
    [2, (tx) => { tx.meta.postTokenBalances![1]!.uiTokenAmount.amount = "77"; }],
  ];
  for (const [index, edit] of edits) {
    const { references, captures } = publicFixture();
    for (const capture of captures) edit(capture.blocks[index]!.result.transactions[0]!);
    // A pin matching an unsuitable reference still cannot satisfy the required capability.
    references[index]!.transactionSha256 = hashTransaction(captures[0]!.blocks[index]!.result.transactions[0]!);
    assert.throws(() => verifyArchiveProbes(review, "public", references, captures));
  }
});

test("preflight requires the exact reference categories, pinned providers and response slots", () => {
  const { references, captures } = publicFixture();
  const [first, second] = captures as [typeof captures[number], typeof captures[number]];
  assert.throws(() => verifyArchiveProbes(review, "public", references.slice(0, -1), captures));
  assert.throws(() => verifyArchiveProbes(review, "public", [...references, references[0]], captures));
  assert.throws(() => verifyArchiveProbes(review, "public", [references[0], references[0], references[2]], captures));
  assert.throws(() => verifyArchiveProbes(review, "public", references, [first]));
  assert.throws(() => verifyArchiveProbes(review, "public", references, [first, second, first]));
  assert.throws(() => verifyArchiveProbes(review, "public", references, [first, first]));
  assert.throws(() => verifyArchiveProbes(review, "public", references, [first, { ...second, provider: "unreviewed" }]));
  for (const blocks of [
    second.blocks.slice(0, -1),
    [...second.blocks.slice(0, -1), { ...second.blocks[0]!, id: 29 }],
    [...second.blocks.slice(0, -1), second.blocks[0]!],
  ]) {
    assert.throws(() => verifyArchiveProbes(review, "public", references, [first, { ...second, blocks }]));
  }
});

test("probe scopes stay on the reviewed receiving and private credit networks", () => {
  const changed = structuredClone(review);
  changed.source.receiver.genesisHash = privateGenesis;
  assert.throws(() => archiveProbePlan(changed, "public", publicFixture().references), /share the reviewed genesis/);
  changed.payment.deposit.channel.genesisHash = publicGenesis;
  assert.throws(() => archiveProbePlan(changed, "private", privateFixture().references), /private.*reviewed deposit credit genesis/);
  changed.payment.channelArchive.genesisHash = publicGenesis;
  assert.throws(() => archiveProbePlan(changed, "private", privateFixture().references), /distinct reviewed deposit credit genesis/);
});

test("private preflight accepts the reviewed legacy credit without v1 or historical CPI metadata", () => {
  const { references, captures } = privateFixture();
  captures[1]!.blocks[0]!.result.transactions[0]!.meta.innerInstructions = null;
  const { checks, providers } = verifyArchiveProbes(review, "private", references, captures);
  assert.deepEqual(providers, privateProviders);
  assert.deepEqual(checks, [{
    kind: "private-credit", slot: privateCutoff.slot, transactionSha256: references[0]!.transactionSha256,
  }]);

  for (const mismatch of [
    { mintAuthority: key(83) }, { channelMint: key(84) },
    { tokenProgram: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" },
  ]) {
    const invalidReview = structuredClone(review);
    Object.assign(invalidReview.payment.deposit.mints[0]!, mismatch);
    assert.throws(() => verifyArchiveProbes(invalidReview, "private", references, captures));
  }
});

test("both private archives cannot replace the reviewed deposit marker with an unrelated memo", () => {
  const { references, captures } = privateFixture();
  for (const capture of captures) {
    const tx = capture.blocks[0]!.result.transactions[0]!;
    tx.transaction.message.instructions[0]!.data = encode58(Buffer.from("unrelated memo"));
  }
  references[0]!.transactionSha256 = hashTransaction(captures[0]!.blocks[0]!.result.transactions[0]!);
  assert.throws(() => verifyArchiveProbes(review, "private", references, captures));
});

test("offline probe CLI derives, plans and checks capture files with a redacted check summary", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qubit-archive-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  async function save(name: string, value: unknown) {
    const path = join(directory, name);
    // Test the precision of the original unquoted RPC u64 number.
    const text = JSON.stringify(value).replaceAll('"priorityFee":"9007199254740993"', '"priorityFee":9007199254740993');
    await writeFile(path, text, { mode: 0o600 });
    return path;
  }
  const { genesis, references, captures } = publicFixture();
  const [v1] = references;
  assert.ok(v1);
  const [reviewPath, trustedPath, referencesPath, capturesPath] = await Promise.all([
    save("review.json", review),
    save("trusted.json", { genesis, block: captures[0]!.blocks[0] }),
    save("references.json", references),
    save("captures.json", captures),
  ]);
  const cli = fileURLToPath(new URL("../src/legacy-rpc-probe-cli.js", import.meta.url));
  const run = (command: string, ...args: string[]) =>
    execFileSync(process.execPath, [cli, command, "public", "--review", reviewPath, ...args], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(run("reference", "--kind", "v1", "--signature", v1.signature, "--input", trustedPath)), v1);
  assert.deepEqual(JSON.parse(run("plan", "--references", referencesPath)), archiveProbePlan(review, "public", references));
  const output = run("check", "--references", referencesPath, "--input", capturesPath);
  assert.deepEqual(JSON.parse(output), verifyArchiveProbes(review, "public", references, captures));
  for (const { result } of captures[0]!.blocks) {
    for (const { transaction } of result.transactions) {
      for (const id of [...transaction.signatures, ...transaction.message.accountKeys]) {
        assert.ok(!output.includes(id), "check output includes a raw transaction signature or account key");
      }
    }
  }
});
