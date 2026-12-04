import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction,
  type AccountInfo, type GetMultipleAccountsConfig, type GetVersionedTransactionConfig,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import {
  encodeMigrationTarget, migrationInstruction, migrationStateHash, migrationTargetHash, type MigrationTarget,
} from "../src/quantum/migration.js";
import { type CompatibleSuccessorReview } from "../src/quantum/migration-successor-observation.js";
import { encodeCommand, MIGRATE, SOL_ASSET, writeU64, type QuantumCommand } from "../src/quantum/messages.js";
import { UPGRADEABLE_LOADER } from "../src/quantum/release-preflight.js";
import type { SuccessorReceiptRehearsal } from "../src/quantum/successor-receipt-credit.js";
import { QuantumVault } from "../src/quantum/vault.js";
import { discriminator, encode58 } from "../src/vault.js";

const key = (n: number) => new PublicKey(Buffer.alloc(32, n));
const hash = (data: Buffer) => createHash("sha256").update(data).digest();

export function successorWriterFixture(priorCredits = 0, onSuccessorSnapshot?: () => Promise<void>, openingSource = 150) {
  const sourceProgram = key(1), sourceConfig = key(2), sourcePolicy = key(3), program = key(4), seed = key(5);
  const domain = Buffer.alloc(32, 6), policyNonce = Buffer.alloc(32, 7);
  const ownerBytes = Buffer.alloc(32, 8), operatorBytes = Buffer.alloc(32, 9);
  const derive = (tag: string, ...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(tag), ...seeds], program);
  const [config, configBump] = derive("config", seed.toBuffer());
  const [policy, policyBump] = derive("policy", config.toBuffer(), policyNonce);
  const [pool, poolBump] = derive("sol", config.toBuffer());
  const [owner] = derive("key", ownerBytes), [operator] = derive("key", operatorBytes);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const info = (data: Buffer, authority = program, lamports = 1, executable = false): AccountInfo<Buffer> =>
    ({ data, owner: authority, lamports, executable });
  const code = Buffer.alloc(100, 11);
  const loaderData = Buffer.alloc(36);
  loaderData.writeUInt32LE(2);
  programData.toBuffer().copy(loaderData, 4);
  const programDataBytes = Buffer.alloc(45 + code.length);
  programDataBytes.writeUInt32LE(3);
  programDataBytes.writeBigUInt64LE(30n, 4);
  code.copy(programDataBytes, 45);
  const configuration = Buffer.concat([
    Buffer.from("QSLHCFG1"), seed.toBuffer(), operator.toBuffer(), domain, Buffer.from([configBump]),
  ]);
  const policyData = Buffer.concat([
    Buffer.from("QSLHPOL1"), config.toBuffer(), owner.toBuffer(), key(10).toBuffer(),
    writeU64("1"), policyNonce, Buffer.from([policyBump]),
  ]);
  const keyData = (raw: Buffer) => Buffer.concat([Buffer.from("QSLHKEY1"), raw, hash(raw)]);
  const poolData = Buffer.concat([Buffer.from("QSLHSOL1"), config.toBuffer(), Buffer.from([poolBump])]);
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash: "isolated-successor-writer-fixture",
    sourceProgramId: sourceProgram.toBase58(), sourceConfigId: sourceConfig.toBase58(),
    successorProgramId: program.toBase58(), successorConfigId: config.toBase58(),
  };
  const target: MigrationTarget = {
    program: program.toBase58(), config: config.toBase58(), policy: policy.toBase58(), vault: pool.toBase58(),
    codeHash: hash(code), stateHash: migrationStateHash(configuration, policyData), keyFingerprint: hash(ownerBytes),
    codeLength: code.length, protocolVersion: 2, suiteId: 2,
  };
  const review: CompatibleSuccessorReview = {
    domain, ownerKeyRecord: owner.toBase58(), operatorKeyRecord: operator.toBase58(), operatorFingerprint: hash(operatorBytes),
  };
  const amount = 42;
  const sourceInitial = openingSource - priorCredits * amount;
  const successorInitial = 5 + priorCredits * amount;
  const command: QuantumCommand = {
    kind: MIGRATE, policy: sourcePolicy.toBase58(), epoch: "1", nonce: Buffer.alloc(32, 12 + priorCredits),
    asset: SOL_ASSET, amount: String(amount), destination: target.vault, nextKey: target.program,
    nextKeyHash: migrationTargetHash(target), expiresAt: String(Math.floor(Date.now() / 1000) + 600),
  };
  const payer = Keypair.fromSeed(Buffer.alloc(32, 14));
  const vault = new QuantumVault(
    {} as ConstructorParameters<typeof QuantumVault>[0],
    deployment.sourceProgramId, deployment.sourceConfigId, payer.publicKey.toBase58(),
    async () => { throw new Error("The writer fixture does not submit transactions."); },
  );
  const sourcePool = vault.solPool();
  const [sourcePoolPda, sourcePoolBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), sourceConfig.toBuffer()], sourceProgram,
  );
  assert.ok(sourcePool.equals(sourcePoolPda));
  const sourcePoolData = Buffer.concat([
    discriminator("account", "SolPool"), sourceConfig.toBuffer(), Buffer.from([sourcePoolBump]),
  ]);
  const receipt = vault.receiptAddress(command.nonce, "out");
  const receiptData = Buffer.concat([
    discriminator("account", "MigrationReceipt"), sourceConfig.toBuffer(), sourcePolicy.toBuffer(),
    Buffer.from(command.nonce), new PublicKey(SOL_ASSET).toBuffer(), writeU64(command.amount), encodeMigrationTarget(target),
  ]);
  const ownerRecord = key(15), operatorRecord = key(16);
  const ownerProof = vault.proofAddress(ownerRecord.toBase58(), command.nonce);
  const operatorProof = vault.proofAddress(operatorRecord.toBase58(), command.nonce);
  const proofData = (record: PublicKey, consumed: boolean) => {
    const data = Buffer.alloc(2747);
    discriminator("account", "Proof").copy(data);
    payer.publicKey.toBuffer().copy(data, 8);
    sourceConfig.toBuffer().copy(data, 40);
    record.toBuffer().copy(data, 72);
    encodeCommand(command).copy(data, 104);
    data.writeUInt32LE(2420, 321);
    data[2745] = 1;
    data[2746] = Number(consumed);
    return data;
  };
  const message = new TransactionMessage({
    payerKey: payer.publicKey, recentBlockhash: key(19).toBase58(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      migrationInstruction(vault, command, ownerProof, operatorProof, target),
    ],
  }).compileToLegacyMessage();
  const transaction = new VersionedTransaction(message);
  transaction.sign([payer]);
  const signature = encode58(transaction.signatures[0]!);
  const index = (address: PublicKey) => {
    const position = message.staticAccountKeys.findIndex((key) => key.equals(address));
    assert.ok(position >= 0);
    return position;
  };
  const preBalances = message.staticAccountKeys.map(() => 1);
  const postBalances = [...preBalances];
  preBalances[index(payer.publicKey)] = 10_000;
  postBalances[index(payer.publicKey)] = 4_999;
  preBalances[index(receipt)] = 0;
  preBalances[index(sourcePool)] = sourceInitial;
  postBalances[index(sourcePool)] = sourceInitial - amount;
  preBalances[index(pool)] = successorInitial;
  postBalances[index(pool)] = successorInitial + amount;
  const create = SystemProgram.createAccount({
    fromPubkey: payer.publicKey, newAccountPubkey: receipt, lamports: 1, space: receiptData.length, programId: sourceProgram,
  });
  const before = 100 + priorCredits * 10;
  const response: VersionedTransactionResponse = {
    slot: before + 2, version: message.version, transaction: { message, signatures: [signature] },
    meta: {
      err: null, fee: 5_000, preBalances, postBalances,
      innerInstructions: [{ index: 1, instructions: [{
        programIdIndex: index(SystemProgram.programId),
        accounts: create.keys.map(({ pubkey }) => index(pubkey)), data: encode58(create.data),
      }] }],
    },
  };
  const reads: string[] = [];
  let present = false;
  const slot = () => present ? before + 5 : before;
  const receiptAccount = () => present ? info(receiptData, sourceProgram) : null;
  const balances = () => [
    info(sourcePoolData, sourceProgram, sourceInitial - (present ? amount : 0)),
    info(poolData, program, successorInitial + (present ? amount : 0)),
    receiptAccount(),
  ];
  const matchKeys = (actual: PublicKey[], expected: PublicKey[]) =>
    assert.deepEqual(actual.map((key) => key.toBase58()), expected.map((key) => key.toBase58()));
  const rpc = {
    async getGenesisHash() { reads.push("genesis"); return deployment.genesisHash; },
    async getAccountInfoAndContext(address: PublicKey) {
      assert.ok(address.equals(receipt));
      reads.push("receipt");
      return { context: { slot: slot() }, value: receiptAccount() };
    },
    async getTransaction(address: string, options?: GetVersionedTransactionConfig) {
      assert.equal(address, signature);
      assert.equal(options?.commitment, "finalized");
      reads.push("transaction");
      return present ? response : null;
    },
    async getAddressLookupTable() { throw new Error("The fixture uses a legacy message."); },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], options?: GetMultipleAccountsConfig | string) {
      assert.ok(typeof options === "object" && options.commitment === "finalized");
      reads.push("accounts");
      let value;
      if (addresses[0]?.equals(sourcePool)) {
        matchKeys(addresses, [sourcePool, pool, receipt]);
        value = balances();
      } else if (addresses[0]?.equals(receipt)) {
        matchKeys(addresses, [receipt, ownerProof, operatorProof]);
        value = [receiptAccount(), info(proofData(ownerRecord, present), sourceProgram),
          info(proofData(operatorRecord, present), sourceProgram)];
      } else {
        matchKeys(addresses, [program, programData, config, policy, owner, operator, pool, receipt]);
        await onSuccessorSnapshot?.();
        value = [
          info(loaderData, UPGRADEABLE_LOADER, 1, true), info(programDataBytes, UPGRADEABLE_LOADER),
          info(configuration), info(policyData), info(keyData(ownerBytes)), info(keyData(operatorBytes)),
          balances()[1]!, receiptAccount(),
        ];
      }
      return { context: { slot: slot() }, value };
    },
  };
  return {
    amount, sourceInitial, successorInitial, command, target, deployment, review, reads, rpc, witness: { ...rpc },
    transaction: transaction.serialize(), receipt: receipt.toBase58(), signature,
    finalize() { present = true; },
  };
}
