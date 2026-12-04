import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type GetMultipleAccountsConfig,
  type GetVersionedTransactionConfig,
  type TransactionInstruction,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import {
  encodeMigrationTarget,
  migrationInstruction,
  migrationTargetHash,
  type MigrationTarget,
} from "../src/quantum/migration.js";
import {
  FinalizedMigrationAttemptFailed, migrationSubmissionHash, migrationSubmissionSignature,
  verifyFinalizedMigrationTransaction, verifyMigrationSubmission, type MigrationTransactionAdmission,
} from "../src/quantum/migration-transaction-custody.js";
import { encodeCommand, MIGRATE, SOL_ASSET, writeU64, type QuantumCommand } from "../src/quantum/messages.js";
import { type SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { discriminator, encode58, tokenAddress, TOKEN_PROGRAM } from "../src/vault.js";

const key = (byte: number) => new PublicKey(Buffer.alloc(32, byte));

function fixture(options: {
  spl?: boolean;
  v0?: boolean | "static";
  mutateMigration?: (instruction: TransactionInstruction) => void;
  unrelatedInstruction?: boolean;
} = {}) {
  const sourceProgram = key(1), sourceConfig = key(2), sourcePolicy = key(3);
  const successorProgram = key(4), successorConfig = key(5), successorPolicy = key(6);
  const mint = options.spl ? key(7) : new PublicKey(SOL_ASSET);
  const payer = Keypair.generate();
  const vault = new QuantumVault(
    {} as ConstructorParameters<typeof QuantumVault>[0],
    sourceProgram.toBase58(), sourceConfig.toBase58(), payer.publicKey.toBase58(),
    async () => { throw new Error("This fixture never submits a transaction."); },
  );
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "isolated-migration-transaction-fixture",
    sourceProgramId: sourceProgram.toBase58(), sourceConfigId: sourceConfig.toBase58(),
    successorProgramId: successorProgram.toBase58(), successorConfigId: successorConfig.toBase58(),
  };
  const source = options.spl ? tokenAddress(sourceConfig, mint) : vault.solPool();
  const successor = options.spl
    ? tokenAddress(successorConfig, mint)
    : PublicKey.findProgramAddressSync([Buffer.from("sol"), successorConfig.toBuffer()], successorProgram)[0];
  const target: MigrationTarget = {
    program: deployment.successorProgramId, config: deployment.successorConfigId,
    policy: successorPolicy.toBase58(), vault: successor.toBase58(),
    codeHash: Buffer.alloc(32, 8), stateHash: Buffer.alloc(32, 9), keyFingerprint: Buffer.alloc(32, 10),
    codeLength: 301, protocolVersion: 2, suiteId: 1,
  };
  const amount = options.spl ? 9007199254740993n : 42n;
  const command: QuantumCommand = {
    kind: MIGRATE, policy: sourcePolicy.toBase58(), epoch: "2", nonce: Buffer.alloc(32, 11),
    asset: mint.toBase58(), amount: amount.toString(), destination: target.vault,
    nextKey: target.program, nextKeyHash: migrationTargetHash(target), expiresAt: "1800000000",
  };
  const receiptAddress = vault.receiptAddress(command.nonce, "out");
  const receipt = {
    owner: sourceProgram, executable: false, lamports: 1,
    data: Buffer.concat([
      discriminator("account", "MigrationReceipt"), sourceConfig.toBuffer(), sourcePolicy.toBuffer(),
      Buffer.from(command.nonce), mint.toBuffer(), writeU64(command.amount), encodeMigrationTarget(target),
    ]),
  };
  const ownerRecord = key(12), operatorRecord = key(13);
  const ownerProofAddress = vault.proofAddress(ownerRecord.toBase58(), command.nonce);
  const operatorProofAddress = vault.proofAddress(operatorRecord.toBase58(), command.nonce);
  function consumedProof(keyRecord: PublicKey) {
    const data = Buffer.alloc(2747);
    discriminator("account", "Proof").copy(data);
    payer.publicKey.toBuffer().copy(data, 8);
    sourceConfig.toBuffer().copy(data, 40);
    keyRecord.toBuffer().copy(data, 72);
    encodeCommand(command).copy(data, 104);
    data.writeUInt32LE(2420, 321);
    data[2745] = 1;
    data[2746] = 1;
    return { owner: sourceProgram, executable: false, lamports: 1, data };
  }
  const ownerProof = consumedProof(ownerRecord), operatorProof = consumedProof(operatorRecord);
  const migration = migrationInstruction(vault, command, ownerProofAddress, operatorProofAddress, target);
  options.mutateMigration?.(migration);
  const instructions = [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), migration];
  if (options.unrelatedInstruction) {
    instructions.push(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(14), lamports: 1 }));
  }
  const request = new TransactionMessage({
    payerKey: payer.publicKey, recentBlockhash: key(15).toBase58(), instructions,
  });
  const table = new AddressLookupTableAccount({
    key: key(16),
    state: {
      deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 80, lastExtendedSlotStartIndex: 0,
      addresses: [source, successor, successorConfig, mint],
    },
  });
  const tables = options.v0 === "static" ? [] : [table];
  const v0 = options.v0 ? request.compileToV0Message(tables) : null;
  const message = v0 ?? request.compileToLegacyMessage();
  const tx = new VersionedTransaction(message);
  tx.sign([payer]);
  const signature = encode58(tx.signatures[0]!);
  const loadedAddresses = v0?.resolveAddressTableLookups(tables);
  const keys = [...message.staticAccountKeys, ...(loadedAddresses?.writable ?? []), ...(loadedAddresses?.readonly ?? [])];
  const accountIndex = (address: PublicKey) => {
    const index = keys.findIndex((key) => key.equals(address));
    assert.notEqual(index, -1, `Missing account ${address.toBase58()}`);
    return index;
  };

  const sourceIndex = accountIndex(source), successorIndex = accountIndex(successor);
  const decimals = 6;
  function tokenBalance(owner: PublicKey, accountIndex: number, amount: bigint) {
    return {
      accountIndex,
      owner: owner.toBase58(), mint: mint.toBase58(), programId: TOKEN_PROGRAM.toBase58(),
      uiTokenAmount: { amount: amount.toString(), decimals, uiAmount: null, uiAmountString: "" },
    };
  }
  const initialSource = amount + 24n, initialSuccessor = 5n;
  const meta: NonNullable<VersionedTransactionResponse["meta"]> = {
    err: null, fee: 5000, loadedAddresses,
    preBalances: keys.map(() => 1), postBalances: keys.map(() => 1),
  };
  meta.preBalances[accountIndex(payer.publicKey)] = 10_000;
  meta.postBalances[accountIndex(payer.publicKey)] = 4_999;
  meta.preBalances[accountIndex(receiptAddress)] = 0;
  meta.postBalances[accountIndex(receiptAddress)] = 1;
  const createReceipt = SystemProgram.createAccount({
    fromPubkey: payer.publicKey, newAccountPubkey: receiptAddress, lamports: 1,
    space: 376, programId: sourceProgram,
  });
  const innerInstructions = [{ index: 1, instructions: [{
    programIdIndex: accountIndex(SystemProgram.programId),
    accounts: createReceipt.keys.map((meta) => accountIndex(meta.pubkey)),
    data: encode58(createReceipt.data),
  }] }];
  meta.innerInstructions = innerInstructions;
  if (options.spl) {
    meta.preTokenBalances = [
      tokenBalance(successorConfig, successorIndex, initialSuccessor),
      tokenBalance(sourceConfig, sourceIndex, initialSource),
    ];
    meta.postTokenBalances = [
      tokenBalance(sourceConfig, sourceIndex, initialSource - amount),
      tokenBalance(successorConfig, successorIndex, initialSuccessor + amount),
    ];
    innerInstructions[0]!.instructions.push({
      programIdIndex: accountIndex(TOKEN_PROGRAM),
      accounts: [sourceIndex, accountIndex(mint), successorIndex, accountIndex(sourceConfig)],
      data: encode58(Buffer.concat([Buffer.from([12]), writeU64(command.amount), Buffer.from([decimals])])),
    });
  } else {
    meta.preBalances[sourceIndex] = Number(initialSource);
    meta.postBalances[sourceIndex] = Number(initialSource - amount);
    meta.preBalances[successorIndex] = Number(initialSuccessor);
    meta.postBalances[successorIndex] = Number(initialSuccessor + amount);
  }
  const response: VersionedTransactionResponse = {
    slot: 102, version: message.version, transaction: { message, signatures: [signature] }, meta,
  };
  const observation = { slot: 105, value: [receipt, ownerProof, operatorProof] as (typeof receipt | null)[] };
  const transactions: { signature: string; options: GetVersionedTransactionConfig | undefined }[] = [];
  const receipts: (GetMultipleAccountsConfig | string | undefined)[] = [];
  let transactionAvailable = true;
  const rpc = {
    async getGenesisHash() { return deployment.genesisHash; },
    async getAddressLookupTable(address: PublicKey) {
      assert.ok(address.equals(table.key));
      return { context: { slot: observation.slot }, value: table };
    },
    async getTransaction(signature: string, options?: GetVersionedTransactionConfig) {
      transactions.push({ signature, options });
      return transactionAvailable ? response : null;
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      assert.deepEqual(addresses, [receiptAddress, ownerProofAddress, operatorProofAddress]);
      receipts.push(options);
      return { context: { slot: observation.slot }, value: observation.value };
    },
  };
  const signedTransaction = tx.serialize();
  const admission: MigrationTransactionAdmission = {
    wireHash: migrationSubmissionHash(signedTransaction), ownerProof: ownerProofAddress.toBase58(),
    operatorProof: operatorProofAddress.toBase58(), finalizedSlot: 101,
  };
  return {
    deployment, command, signature, source, successor, sourceIndex, successorIndex, initialSource,
    initialSuccessor, amount, meta, observation, receipt, ownerProof, operatorProof, response, rpc, transactions, receipts,
    signedTransaction, admission,
    hideTransaction() { transactionAvailable = false; },
    stage: (raw = signedTransaction) => verifyMigrationSubmission(rpc, {
      deployment, command, target, signedTransaction: raw, observedAbsentSlot: 100,
    }),
    verify: (minContextSlot?: number, requireReceiptAfterExecution?: boolean, admission?: MigrationTransactionAdmission) =>
      verifyFinalizedMigrationTransaction(rpc, {
        deployment, command, target, signature, observedAbsentSlot: 100, minContextSlot, requireReceiptAfterExecution, admission,
      }),
  };
}

test("stages only exact signed migration bytes with verified and unused proofs", async () => {
  for (const options of [{}, { spl: true, v0: true }]) {
    const f = fixture(options);
    assert.equal(migrationSubmissionSignature(f.signedTransaction), f.signature);
    await assert.rejects(f.stage(), /receipt already exists/);
    f.observation.value[0] = null;
    f.ownerProof.data[2746] = 0;
    f.operatorProof.data[2746] = 0;
    assert.equal(await f.stage(), f.signature);
    assert.deepEqual(f.receipts.at(-1), { commitment: "finalized", minContextSlot: 100 });
    await assert.rejects(f.stage(Uint8Array.from([...f.signedTransaction, 0])), /noncanonical/);
    const changed = Uint8Array.from(f.signedTransaction);
    changed[1]! ^= 1;
    await assert.rejects(f.stage(changed), /does not match its signatures/);
    f.ownerProof.data[104 + 33]! ^= 1;
    await assert.rejects(f.stage(), /complete reviewed command/);
  }
});

test("finalized migration custody ties exact SOL pool deltas to an identified transaction and receipt", async () => {
  const f = fixture();
  const proof = await f.verify();
  assert.ok(proof);
  assert.equal(proof.signature, f.signature);
  assert.equal(proof.transactionSlot, 102);
  assert.equal(proof.receiptSlot, 105);
  assert.deepEqual(proof.source, { address: f.source.toBase58(), beforeAtoms: "66", afterAtoms: "24" });
  assert.deepEqual(proof.successor, { address: f.successor.toBase58(), beforeAtoms: "5", afterAtoms: "47" });
  assert.deepEqual(f.transactions, [{ signature: f.signature, options: { commitment: "finalized", maxSupportedTransactionVersion: 0 } }]);
  assert.deepEqual(f.receipts, [{ commitment: "finalized", minContextSlot: 102 }]);
});

test("finalized admission evidence commits to the static wire, proof addresses and observation slot", async () => {
  for (const f of [fixture(), fixture({ spl: true, v0: "static" })]) {
    assert.equal((await f.verify(undefined, true, f.admission))?.signature, f.signature);
    await assert.rejects(f.verify(undefined, true, { ...f.admission, wireHash: "0".repeat(64) }), /differs from its durable migration admission/i);
    await assert.rejects(f.verify(undefined, true, { ...f.admission, finalizedSlot: f.response.slot + 1 }), /differs from its durable migration admission/i);
    await assert.rejects(f.verify(undefined, true, { ...f.admission, operatorProof: f.admission.ownerProof }), /proof accounts differ/i);
  }
  const lookups = fixture({ spl: true, v0: true });
  await assert.rejects(lookups.verify(undefined, true, lookups.admission), /differs from its durable migration admission/i);
});

test("classic SPL custody uses v0 loaded account indices and exact amounts above the safe integer limit", async () => {
  const f = fixture({ spl: true, v0: true });
  const { message } = f.response.transaction;
  assert.equal(message.version, 0);
  assert.ok(f.sourceIndex >= message.staticAccountKeys.length);
  assert.ok(f.successorIndex >= message.staticAccountKeys.length);
  const proof = await f.verify();
  assert.ok(proof);
  assert.equal(proof.source.beforeAtoms, f.initialSource.toString());
  assert.equal(proof.source.afterAtoms, "24");
  assert.equal(proof.successor.beforeAtoms, "5");
  assert.equal(proof.successor.afterAtoms, (f.initialSuccessor + f.amount).toString());
});

test("returns no evidence until both transaction and receipt are visible at finality", async () => {
  const f = fixture();
  f.observation.value[0] = null;
  assert.equal(await f.verify(), null);
  await assert.rejects(f.verify(undefined, true), /succeeded but its required receipt is missing/);
  f.observation.value[0] = f.receipt;
  f.hideTransaction();
  assert.equal(await f.verify(), null);
});

test("rejects a failed, misidentified, stale, or unrelated migration transaction", async () => {
  const failed = fixture();
  failed.meta.err = "AccountNotFound";
  await assert.rejects(failed.verify(), FinalizedMigrationAttemptFailed);
  const failedLookup = fixture({ spl: true, v0: true });
  failedLookup.meta.err = "AccountNotFound";
  failedLookup.meta.loadedAddresses = undefined;
  await assert.rejects(failedLookup.verify(), FinalizedMigrationAttemptFailed);
  const otherId = fixture();
  otherId.response.transaction.signatures[0] = failed.signature;
  await assert.rejects(otherId.verify());
  const changedMessage = fixture();
  changedMessage.response.transaction.message.recentBlockhash = key(23).toBase58();
  await assert.rejects(changedMessage.verify(), /does not match its signature/);
  const older = fixture();
  older.response.slot = 100;
  await assert.rejects(older.verify());
  const staleReceipt = fixture();
  staleReceipt.observation.slot = 101;
  await assert.rejects(staleReceipt.verify());
  const changedReceipt = fixture();
  changedReceipt.receipt.data[136]! ^= 1;
  await assert.rejects(changedReceipt.verify());
  await assert.rejects(fixture({ unrelatedInstruction: true }).verify());
});

test("checks the complete reviewed instruction and refuses imprecise SOL metadata", async () => {
  const changedTarget = fixture({ mutateMigration: (ix) => { ix.data[8]! ^= 1; } });
  await assert.rejects(changedTarget.verify());
  const changedAccounts = fixture({ mutateMigration: (ix) => { ix.keys[7]!.pubkey = key(18); } });
  await assert.rejects(changedAccounts.verify());
  const imprecise = fixture();
  imprecise.meta.preBalances[imprecise.sourceIndex] = Number.MAX_SAFE_INTEGER + 1;
  await assert.rejects(imprecise.verify());
});

test("requires the full reviewed command and consumed proof records", async () => {
  const changedCommand = fixture();
  changedCommand.ownerProof.data[104 + 33]! ^= 1;
  await assert.rejects(changedCommand.verify());
  const unusedProof = fixture();
  unusedProof.operatorProof.data[2746] = 0;
  await assert.rejects(unusedProof.verify());
  const missingProof = fixture();
  missingProof.observation.value[2] = null;
  await assert.rejects(missingProof.verify());
});

test("rejects missing or mismatched classic SPL evidence even with a matching receipt", async () => {
  const noCpi = fixture({ spl: true });
  noCpi.meta.innerInstructions = null;
  await assert.rejects(noCpi.verify());
  const changedCpi = fixture({ spl: true });
  changedCpi.meta.innerInstructions![0]!.instructions[1]!.data = encode58(
    Buffer.concat([Buffer.from([12]), writeU64((changedCpi.amount + 1n).toString()), Buffer.from([6])]),
  );
  await assert.rejects(changedCpi.verify());
  const wrongOwner = fixture({ spl: true });
  wrongOwner.meta.postTokenBalances![0]!.owner = key(19).toBase58();
  await assert.rejects(wrongOwner.verify());
  const differentDelta = fixture({ spl: true });
  differentDelta.meta.postTokenBalances![0]!.uiTokenAmount.amount = "23";
  await assert.rejects(differentDelta.verify());
  const duplicate = fixture({ spl: true });
  duplicate.meta.preTokenBalances!.push(duplicate.meta.preTokenBalances![0]!);
  await assert.rejects(duplicate.verify());
  const lookupUnavailable = fixture({ spl: true, v0: true });
  lookupUnavailable.meta.loadedAddresses = undefined;
  await assert.rejects(lookupUnavailable.verify());
  const wrongLookupSections = fixture({ spl: true, v0: true });
  const loaded = wrongLookupSections.meta.loadedAddresses!;
  loaded.readonly.push(loaded.writable.pop()!);
  await assert.rejects(wrongLookupSections.verify(), /signed lookup layout/);
});
