import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { LegacyWithdrawalCutoverReview } from "../src/legacy-withdrawal-cutover.js";
import {
  type LegacySourceBalanceEvidence,
  type LegacySourceBalanceReview,
  type LegacySourceInventory,
  legacySourceBalanceApprovalMessage,
  legacySourceInventoryMessage,
  reconcileLegacySourceBalances,
} from "../src/legacy-source-balance.js";
import type { Snapshot } from "../src/migration.js";
import { encode58, TOKEN_PROGRAM, tokenAddress } from "../src/vault.js";
import { signed } from "./support.js";

const key = (value: number) => new PublicKey(Buffer.alloc(32, value));
const signer = (value: number) => Keypair.fromSeed(Buffer.alloc(32, value));
const token2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
type Account = LegacySourceInventory["accounts"][number];

function account(address: PublicKey, owner: PublicKey, data: Buffer, lamports = "1000000"): Account {
  return {
    address: address.toBase58(),
    owner: owner.toBase58(),
    lamports,
    executable: false,
    data: data.toString("base64"),
  };
}

function mutateAccount(row: Account, update: (data: Buffer) => void): Account {
  const data = Buffer.from(row.data, "base64");
  update(data);
  return { ...row, data: data.toString("base64") };
}

function testInventory(tokenProgram = token2022) {
  const isToken2022 = tokenProgram.equals(token2022);
  const publicMint = key(60);
  const channelMint = key(61);
  const mintAuthority = key(62);
  const freezeAuthority = key(63);
  const permanentDelegate = key(64);
  const withdrawalProgram = key(65);
  const treasury = signer(66).publicKey;
  const alice = signer(67).publicKey;
  const bob = signer(68).publicKey;
  const [configPda, configBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdraw_config"), channelMint.toBuffer()],
    withdrawalProgram,
  );
  const privateGenesis = key(69).toBase58();
  const privateTip = { slot: 508, blockhash: key(70).toBase58() };
  const publicTip = { slot: 204, blockhash: key(71).toBase58() };
  const pause = {
    slot: 202, transactionIndex: 0, instructionIndex: 0, innerIndex: null,
    signature: encode58(Buffer.alloc(64, 72)),
  };
  const paymentReview: LegacyWithdrawalCutoverReview = {
    deposit: {
      escrow: {
        programId: key(73).toBase58(),
        instance: key(74).toBase58(),
        instanceSeed: key(75).toBase58(),
        releaseSha256: "a".repeat(64),
      },
      archive: {
        genesisHash: key(76).toBase58(), providers: ["escrow-a", "escrow-b"],
        lower: { slot: 201, blockhash: key(77).toBase58() }, upper: publicTip,
      },
      channel: { provider: "channel-a", genesisHash: privateGenesis, through: privateTip },
      mints: [{
        mint: publicMint.toBase58(), channelMint: channelMint.toBase58(),
        escrowTokenProgram: TOKEN_PROGRAM.toBase58(), tokenProgram: tokenProgram.toBase58(),
        mintAuthority: mintAuthority.toBase58(), escrowDecimals: 6, pause,
      }],
    },
    escrowThrough: publicTip,
    escrowPriorNonceCeiling: "0",
    channelArchive: {
      genesisHash: privateGenesis, providers: ["channel-a", "channel-b"],
      lower: { slot: 506, blockhash: key(78).toBase58() }, upper: privateTip,
    },
    withdrawalProgram: { programId: withdrawalProgram.toBase58(), releaseSha256: "b".repeat(64) },
    releasePauses: [],
    nonces: [],
  };

  const firstObserver = signer(79);
  const secondObserver = signer(80);
  const review: LegacySourceBalanceReview = {
    source: {
      ledgerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      checkpoint: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    },
    receiver: {
      ledgerId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      genesisHash: key(81).toBase58(),
      programId: key(82).toBase58(),
      configId: key(83).toBase58(),
      releaseSha256: "c".repeat(64),
      assets: [{ mint: publicMint.toBase58(), decimals: 6 }],
    },
    deploymentId: "d".repeat(32),
    writerEpoch: "23",
    sourceReleaseSha256: "e".repeat(64),
    observers: [
      { name: "db-reader-a", signer: firstObserver.publicKey.toBase58() },
      { name: "db-reader-b", signer: secondObserver.publicKey.toBase58() },
    ],
    mintProfiles: [{
      channelMint: channelMint.toBase58(),
      freezeAuthority: freezeAuthority.toBase58(),
      permanentDelegate: isToken2022 ? permanentDelegate.toBase58() : null,
      treasuryOwner: treasury.toBase58(),
    }],
  };

  const mintData = Buffer.alloc(isToken2022 ? 202 : 82);
  mintData.writeUInt32LE(1, 0);
  mintAuthority.toBuffer().copy(mintData, 4);
  mintData.writeBigUInt64LE(1000n, 36);
  mintData.set([6, 1], 44);
  mintData.writeUInt32LE(1, 46);
  freezeAuthority.toBuffer().copy(mintData, 50);
  if (isToken2022) {
    mintData.set([1, 12, 0, 32, 0], 165);
    permanentDelegate.toBuffer().copy(mintData, 170);
  }

  function token(owner: PublicKey, atoms: bigint, mint = channelMint): Account {
    const data = Buffer.alloc(isToken2022 ? 170 : 165);
    mint.toBuffer().copy(data, 0);
    owner.toBuffer().copy(data, 32);
    data.writeBigUInt64LE(atoms, 64);
    data[108] = 1;
    if (isToken2022) data.set([2, 7, 0, 0, 0], 165);
    return account(tokenAddress(owner, mint, tokenProgram), tokenProgram, data);
  }

  const configData = Buffer.alloc(90);
  configData[0] = configBump;
  configData.writeBigUInt64LE(5n, 1);
  configData.writeBigUInt64LE(200n, 9);
  treasury.toBuffer().copy(configData, 17);
  tokenAddress(treasury, channelMint, tokenProgram).toBuffer().copy(configData, 49);

  const aliceAccount = token(alice, 600n);
  const bobAccount = token(bob, 350n);
  const treasuryAccount = token(treasury, 50n);
  const mintAccount = account(channelMint, tokenProgram, mintData);
  const configAccount = account(configPda, withdrawalProgram, configData);
  const closed = { ...token(signer(84).publicKey, 900n), lamports: "0" };
  const unrelated = token(alice, 1_000_000n, key(85));
  const inventory: LegacySourceInventory = {
    deploymentId: review.deploymentId,
    writerEpoch: review.writerEpoch,
    sourceReleaseSha256: review.sourceReleaseSha256,
    genesisHash: privateGenesis,
    tip: { ...privateTip },
    accounts: [aliceAccount, bobAccount, treasuryAccount, mintAccount, configAccount, closed, unrelated],
  };
  const snapshot: Snapshot = {
    format: "qubit-balance-snapshot-v2",
    source: structuredClone(review.source),
    receiver: structuredClone(review.receiver),
    createdAt: "2026-03-01T12:00:00Z",
    balances: [
      { owner: alice.toBase58(), mint: publicMint.toBase58(), available: "600" },
      { owner: bob.toBase58(), mint: publicMint.toBase58(), available: "350" },
      { owner: treasury.toBase58(), mint: publicMint.toBase58(), available: "50" },
    ],
  };
  function attest(observed = inventory): LegacySourceBalanceEvidence {
    return {
      inventory: observed,
      attestations: [firstObserver, secondObserver].map((keypair, index) => {
        const observer = review.observers[index]!.name;
        return { observer, signature: signed(keypair, legacySourceInventoryMessage(observed, observer)) };
      }),
    };
  }
  function replace(original: Account, replacement: Account): LegacySourceInventory {
    return { ...inventory, accounts: inventory.accounts.map((row) => row === original ? replacement : row) };
  }
  function check(evidence = attest(), approvedSnapshot = snapshot, approvedReview = review) {
    return reconcileLegacySourceBalances(paymentReview, approvedReview, evidence, approvedSnapshot);
  }
  return {
    publicMint, alice, bob, review, inventory, snapshot, attest,
    check, replace, aliceAccount, treasuryAccount, mintAccount, configAccount,
  };
}

test("reconciles frozen source supply, user balances and separate treasury funds", () => {
  for (const tokenProgram of [token2022, TOKEN_PROGRAM]) {
    const f = testInventory(tokenProgram);
    const result = f.check();
    assert.match(result.inventorySha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(result.mints, [
      { mint: f.publicMint.toBase58(), supply: "1000", treasury: "50", owners: 2 },
    ]);
    const reordered = { ...f.inventory, accounts: [...f.inventory.accounts].reverse() };
    const reversed = { ...f.snapshot, balances: [...f.snapshot.balances].reverse() };
    assert.deepEqual(f.check(f.attest(reordered), reversed), result);
  }
});

test("requires exact user attribution even when overall liabilities stay the same", () => {
  const f = testInventory();
  const a = f.snapshot.balances[0]!;
  const b = f.snapshot.balances[1]!;
  const treasury = f.snapshot.balances[2]!;
  const evidence = f.attest();
  for (const balances of [
    [{ ...a, available: b.available }, { ...b, available: a.available }, treasury],
    [{ ...a, available: "950" }, treasury],
    [a, { ...b, owner: signer(86).publicKey.toBase58() }, treasury],
    [a, b, treasury, { ...a, available: "1" }],
    [a, b, treasury, { ...a, owner: signer(87).publicKey.toBase58(), available: "0" }],
    [a, b],
    [{ ...a, available: "650" }, b],
  ]) {
    assert.throws(() => f.check(evidence, { ...f.snapshot, balances }));
  }
  const source = { ...f.snapshot.source, checkpoint: "bbbbbbbb-bbbb-4bbb-8bbb-cccccccccccc" };
  assert.throws(() => f.check(evidence, { ...f.snapshot, source }));
  const receiver = { ...f.snapshot.receiver, releaseSha256: "f".repeat(64) };
  assert.throws(() => f.check(evidence, { ...f.snapshot, receiver }));
});

test("allows a missing treasury account only when the remaining accounts match supply", () => {
  const f = testInventory();
  const noTreasury = { ...f.inventory, accounts: f.inventory.accounts.filter((row) => row !== f.treasuryAccount) };
  const snapshot = { ...f.snapshot, balances: f.snapshot.balances.slice(0, 2) };
  const incomplete = f.attest(noTreasury);
  assert.throws(() => f.check(incomplete, snapshot));
  const mint = mutateAccount(f.mintAccount, (data) => data.writeBigUInt64LE(950n, 36));
  const zeroTreasury = { ...noTreasury, accounts: noTreasury.accounts.map((row) => row === f.mintAccount ? mint : row) };
  assert.deepEqual(f.check(f.attest(zeroTreasury), snapshot).mints, [
    { mint: f.publicMint.toBase58(), supply: "950", treasury: "0", owners: 2 },
  ]);
});

test("rejects missing, altered or duplicate live accounts and a mismatched mint supply", () => {
  const f = testInventory();
  const incorrectSupply = mutateAccount(f.mintAccount, (data) => data.writeBigUInt64LE(999n, 36));
  const omitted = { ...f.inventory, accounts: f.inventory.accounts.filter((row) => row !== f.aliceAccount) };
  for (const invalid of [
    omitted,
    f.replace(f.mintAccount, incorrectSupply),
  ]) {
    const evidence = f.attest(invalid);
    assert.throws(() => f.check(evidence));
  }
  const duplicated = { ...f.inventory, accounts: [...f.inventory.accounts, { ...f.aliceAccount }] };
  assert.throws(() => f.check({ ...f.attest(), inventory: duplicated }), /duplicate frozen account/i);
});

test("requires distinct pinned observers and an exact fenced tip", () => {
  const f = testInventory();
  const evidence = f.attest();
  const first = evidence.attestations[0]!;
  const second = evidence.attestations[1]!;
  const swapped = { ...second, signature: first.signature };
  assert.throws(() => f.check({ ...evidence, attestations: [first] }));
  assert.throws(() => f.check({ ...evidence, attestations: [first, first] }));
  assert.throws(() => f.check({ ...evidence, attestations: [first, swapped] }));
  assert.throws(() => f.check({ ...evidence, attestations: [second, first] }, f.snapshot, {
    ...f.review,
    observers: [f.review.observers[0], { ...f.review.observers[1], signer: f.review.observers[0].signer }],
  }));
  const changedTip = { ...f.inventory, tip: { ...f.inventory.tip, blockhash: key(89).toBase58() } };
  assert.throws(() => f.check(f.attest(changedTip)));
  const changedEpoch = { ...f.inventory, writerEpoch: "24" };
  assert.throws(() => f.check(f.attest(changedEpoch)));
  const changedAccount = f.replace(f.aliceAccount, { ...f.aliceAccount, lamports: "2000000" });
  assert.throws(() => f.check({ ...evidence, inventory: changedAccount }));
});

test("rejects frozen or unsupported token accounts and stale treasury bindings", () => {
  const f = testInventory();
  const frozen = mutateAccount(f.aliceAccount, (data) => { data[108] = 2; });
  const extension = mutateAccount(f.aliceAccount, (data) => { data[166] = 8; });
  const wrongAddress = { ...f.aliceAccount, address: key(90).toBase58() };
  const wrongTreasury = mutateAccount(f.configAccount, (data) => { f.alice.toBuffer().copy(data, 17); });
  const wrongTreasuryAta = mutateAccount(f.configAccount, (data) => { f.bob.toBuffer().copy(data, 49); });
  const confidential = mutateAccount(f.configAccount, (data) => { data[89] = 1; });
  for (const [original, replacement] of [
    [f.aliceAccount, frozen],
    [f.aliceAccount, extension],
    [f.aliceAccount, wrongAddress],
    [f.configAccount, wrongTreasury],
    [f.configAccount, wrongTreasuryAta],
    [f.configAccount, confidential],
  ] as const) {
    const evidence = f.attest(f.replace(original, replacement));
    assert.throws(() => f.check(evidence));
  }
});

test("binds the approval to both cutoffs and the exact receiver snapshot", () => {
  const f = testInventory();
  const cutoff = "a".repeat(64);
  const { inventorySha256 } = f.check();
  const message = legacySourceBalanceApprovalMessage(cutoff, inventorySha256, f.snapshot);
  const reordered = { ...f.snapshot, balances: [...f.snapshot.balances].reverse() };
  assert.equal(legacySourceBalanceApprovalMessage(cutoff, inventorySha256, reordered), message);
  assert.notEqual(legacySourceBalanceApprovalMessage("b".repeat(64), inventorySha256, f.snapshot), message);
  assert.notEqual(legacySourceBalanceApprovalMessage(cutoff, "b".repeat(64), f.snapshot), message);
  const receiver = { ...f.snapshot.receiver, releaseSha256: "b".repeat(64) };
  assert.notEqual(legacySourceBalanceApprovalMessage(cutoff, inventorySha256, { ...f.snapshot, receiver }), message);
});
