import {
  ComputeBudgetProgram,
  PublicKey,
  type AccountInfo,
  type Connection,
  type GetVersionedTransactionConfig,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import { verifyWallet } from "../auth.js";
import { decode58 } from "../encoding.js";
import { discriminator, encode58, TOKEN_PROGRAM } from "../vault.js";
import { PQ_SIGNATURE_BYTES } from "./crypto.js";
import { encodeCommand, writeU64, type QuantumCommand } from "./messages.js";
import { migrationCustodyPlan } from "./migration-custody.js";
import { findFinalizedMigrationReceipt } from "./migration-receipt.js";
import { migrationInstruction, type MigrationTarget } from "./migration.js";
import { type SuccessorReceiptRehearsal } from "./successor-receipt-credit.js";

export type MigrationTransactionRpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext"> & {
  getTransaction(signature: string, config: GetVersionedTransactionConfig): Promise<VersionedTransactionResponse | null>;
};
type Plan = {
  deployment: SuccessorReceiptRehearsal;
  command: QuantumCommand;
  target: MigrationTarget;
  observedAbsentSlot: number;
};
type PoolDelta = { address: string; beforeAtoms: string; afterAtoms: string };
type Meta = NonNullable<VersionedTransactionResponse["meta"]>;

export type MigrationTransactionCustody = {
  signature: string;
  transactionSlot: number;
  receiptSlot: number;
  genesisHash: string;
  planHash: string;
  receiptAddress: string;
  asset: string;
  source: PoolDelta;
  successor: PoolDelta;
};

function requireSignature(signature: string): void {
  if (typeof signature !== "string" || signature.length > 88 || decode58(signature).length !== 64)
    throw new Error("Invalid finalized migration transaction signature.");
}

function finalizedSlot(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid finalized migration slot.");
}

function exactAtoms(value: string): bigint {
  if (typeof value !== "string") throw new Error("Custody metadata requires exact decimal atoms.");
  return writeU64(value).readBigUInt64LE();
}

function lamports(value: number | undefined): string {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Missing or imprecise transaction lamport balance.");
  return value.toString();
}

function tokenBalance(balances: Meta["preTokenBalances"], index: number, mint: string, owner: PublicKey) {
  const matches = balances?.filter((balance) => balance.accountIndex === index);
  const balance = matches?.[0];
  if (!balance || matches.length !== 1 || balance.mint !== mint || balance.owner !== owner.toBase58() ||
      balance.programId !== TOKEN_PROGRAM.toBase58())
    throw new Error("Transaction lacks exact classic SPL custody metadata.");
  const { amount, decimals } = balance.uiTokenAmount;
  exactAtoms(amount);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error("Invalid transaction token decimals.");
  return { amount, decimals };
}

function checkedProof(
  account: AccountInfo<Buffer> | null | undefined,
  address: PublicKey,
  program: PublicKey,
  config: PublicKey,
  command: QuantumCommand,
): PublicKey {
  const encoded = encodeCommand(command);
  const signatureOffset = 104 + encoded.length;
  const flagsOffset = signatureOffset + 4 + PQ_SIGNATURE_BYTES;
  const data = account?.data;
  if (!account || account.executable || !account.owner.equals(program) || !data ||
      data.length !== flagsOffset + 2 || !data.subarray(0, 8).equals(discriminator("account", "Proof")) ||
      !data.subarray(40, 72).equals(config.toBuffer()) || !data.subarray(104, signatureOffset).equals(encoded) ||
      data.readUInt32LE(signatureOffset) !== PQ_SIGNATURE_BYTES || data[flagsOffset] !== 1 || data[flagsOffset + 1] !== 1)
    throw new Error("Finalized migration proof does not match the complete reviewed command.");
  const key = new PublicKey(data.subarray(72, 104));
  const [expected] = PublicKey.findProgramAddressSync([
    Buffer.from("proof"), config.toBuffer(), key.toBuffer(), data.subarray(8, 40), Buffer.from(command.nonce),
  ], program);
  if (!address.equals(expected)) throw new Error("Finalized migration proof has the wrong address.");
  return key;
}

export function assertRecordedMigrationTransactionCustody(
  proof: MigrationTransactionCustody,
  { deployment, command, target, observedAbsentSlot, finalizedSlot: receiptSlot }: Plan & { finalizedSlot: number },
): void {
  requireSignature(proof.signature);
  for (const value of [observedAbsentSlot, proof.transactionSlot, proof.receiptSlot, receiptSlot]) finalizedSlot(value);
  const reviewed = migrationCustodyPlan(deployment, command, target);
  if (proof.transactionSlot <= observedAbsentSlot || proof.receiptSlot < proof.transactionSlot ||
      proof.receiptSlot !== receiptSlot || proof.genesisHash !== reviewed.genesisHash ||
      proof.planHash !== reviewed.planHash || proof.receiptAddress !== reviewed.receiptKey.toBase58() ||
      proof.asset !== command.asset || proof.source.address !== reviewed.sourceVault.toBase58() ||
      proof.successor.address !== reviewed.successorVault.toBase58())
    throw new Error("Transaction custody evidence does not belong to the reviewed migration.");
  const approved = exactAtoms(command.amount);
  if (approved === 0n || exactAtoms(proof.source.beforeAtoms) - exactAtoms(proof.source.afterAtoms) !== approved ||
      exactAtoms(proof.successor.afterAtoms) - exactAtoms(proof.successor.beforeAtoms) !== approved)
    throw new Error("Transaction custody deltas differ from the approved amount.");
}

/** Check evidence from a trusted finalized rehearsal RPC for a single migration transaction. */
export async function verifyFinalizedMigrationTransaction(
  connection: MigrationTransactionRpc,
  input: Plan & { signature: string; minContextSlot?: number },
): Promise<MigrationTransactionCustody | null> {
  const plan = structuredClone(input);
  const { deployment, command, target, signature, observedAbsentSlot, minContextSlot = 0 } = plan;
  requireSignature(signature);
  finalizedSlot(observedAbsentSlot);
  finalizedSlot(minContextSlot);
  const custody = migrationCustodyPlan(deployment, command, target);
  const genesisHash = await connection.getGenesisHash();
  if (genesisHash !== custody.genesisHash) throw new Error("Migration transaction RPC is on the wrong network.");
  const response = await connection.getTransaction(signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
  if (!response) return null;
  const { slot, meta, transaction: { message, signatures } } = response;
  finalizedSlot(slot);
  if (slot <= observedAbsentSlot || !meta || meta.err !== null || signatures[0] !== signature ||
      signatures.length !== message.header.numRequiredSignatures ||
      (message.version !== "legacy" && message.version !== 0) ||
      (response.version !== undefined && response.version !== message.version))
    throw new Error("The identified migration transaction is stale, failed, or does not match the requested signature.");

  const writableLookups = message.addressTableLookups.reduce((count, lookup) => count + lookup.writableIndexes.length, 0);
  const readonlyLookups = message.addressTableLookups.reduce((count, lookup) => count + lookup.readonlyIndexes.length, 0);
  if ((meta.loadedAddresses?.writable.length ?? 0) !== writableLookups ||
      (meta.loadedAddresses?.readonly.length ?? 0) !== readonlyLookups)
    throw new Error("Resolved transaction addresses do not match the signed lookup layout.");
  const keys = message.version === "legacy"
    ? message.getAccountKeys()
    : message.getAccountKeys({ accountKeysFromLookups: meta.loadedAddresses });
  const keyAt = (index: number) => {
    const key = keys.get(index);
    if (!key) throw new Error("Invalid account index in migration transaction.");
    return key;
  };
  const payer = keyAt(0);
  if (!verifyWallet(payer.toBase58(), message.serialize(), signature) ||
      new Set(Array.from({ length: keys.length }, (_, index) => keyAt(index).toBase58())).size !== keys.length ||
      meta.preBalances.length !== keys.length || meta.postBalances.length !== keys.length)
    throw new Error("Migration transaction message or account metadata does not match its signature and account list.");

  let migrationIndex = -1;
  for (const [index, instruction] of message.compiledInstructions.entries()) {
    const program = keyAt(instruction.programIdIndex);
    if (program.equals(ComputeBudgetProgram.programId) && instruction.accountKeyIndexes.length === 0) continue;
    if (!program.equals(custody.sourceProgram) || migrationIndex !== -1)
      throw new Error("Custody evidence requires one dedicated migration instruction.");
    migrationIndex = index;
  }
  const instruction = message.compiledInstructions[migrationIndex];
  if (!instruction) throw new Error("The transaction does not contain the reviewed migration.");
  const indices = instruction.accountKeyIndexes;
  const ownerProof = keyAt(indices[3]!);
  const operatorProof = keyAt(indices[4]!);
  const expected = migrationInstruction({
    payer: keyAt(indices[0]!), config: custody.sourceConfig, program: custody.sourceProgram,
    solPool: () => custody.sourceVault, receiptAddress: () => custody.receiptKey,
  }, command, ownerProof, operatorProof, target);
  if (!Buffer.from(instruction.data).equals(expected.data) || indices.length !== expected.keys.length ||
      new Set(indices).size !== indices.length || expected.keys.some((key, position) => {
        const index = indices[position]!;
        return !key.pubkey.equals(keyAt(index)) || (key.isSigner && !message.isAccountSigner(index)) ||
          (key.isWritable && !message.isAccountWritable(index));
      })) throw new Error("The finalized transaction does not match the reviewed migration instruction.");

  const sourceIndex = indices[custody.native ? 5 : 6]!;
  const successorIndex = indices[custody.native ? 10 : 11]!;
  const receiptIndex = indices[custody.native ? 11 : 12]!;
  if (lamports(meta.preBalances[receiptIndex]) !== "0" || lamports(meta.postBalances[receiptIndex]) === "0")
    throw new Error("The migration transaction did not create the expected receipt.");
  let source: PoolDelta, successor: PoolDelta;
  if (custody.native) {
    source = { address: custody.sourceVault.toBase58(), beforeAtoms: lamports(meta.preBalances[sourceIndex]), afterAtoms: lamports(meta.postBalances[sourceIndex]) };
    successor = { address: custody.successorVault.toBase58(), beforeAtoms: lamports(meta.preBalances[successorIndex]), afterAtoms: lamports(meta.postBalances[successorIndex]) };
  } else {
    const from = tokenBalance(meta.preTokenBalances, sourceIndex, command.asset, custody.sourceConfig);
    const to = tokenBalance(meta.preTokenBalances, successorIndex, command.asset, custody.successorConfig);
    const fromAfter = tokenBalance(meta.postTokenBalances, sourceIndex, command.asset, custody.sourceConfig);
    const toAfter = tokenBalance(meta.postTokenBalances, successorIndex, command.asset, custody.successorConfig);
    const groups = meta.innerInstructions?.filter(({ index }) => index === migrationIndex);
    const transfers = groups?.[0]?.instructions.filter(({ programIdIndex }) => keyAt(programIdIndex).equals(TOKEN_PROGRAM));
    const transfer = transfers?.[0];
    const expectedAccounts = [sourceIndex, indices[5], successorIndex, indices[1]];
    const payload = encode58(Buffer.concat([Buffer.from([12]), writeU64(command.amount), Buffer.from([from.decimals])]));
    if ([to, fromAfter, toAfter].some(({ decimals }) => decimals !== from.decimals) || groups?.length !== 1 ||
        transfers?.length !== 1 || !transfer || transfer.data !== payload ||
        transfer.accounts.length !== expectedAccounts.length ||
        transfer.accounts.some((account, index) => account !== expectedAccounts[index]))
      throw new Error("The classic SPL migration transaction lacks the exact checked custody transfer.");
    source = { address: custody.sourceVault.toBase58(), beforeAtoms: from.amount, afterAtoms: fromAfter.amount };
    successor = { address: custody.successorVault.toBase58(), beforeAtoms: to.amount, afterAtoms: toAfter.amount };
  }

  const receipt = await findFinalizedMigrationReceipt({
    async getGenesisHash() { return genesisHash; },
    async getAccountInfoAndContext(address, options) {
      const result = await connection.getMultipleAccountsInfoAndContext([address, ownerProof, operatorProof], options);
      const [account, owner, operator] = result.value;
      if (result.value.length !== 3 || account === undefined)
        throw new Error("Incomplete finalized migration evidence.");
      if (account) {
        const ownerKey = checkedProof(owner, ownerProof, custody.sourceProgram, custody.sourceConfig, command);
        const operatorKey = checkedProof(operator, operatorProof, custody.sourceProgram, custody.sourceConfig, command);
        if (ownerKey.equals(operatorKey)) throw new Error("Migration requires separate consumed proof keys.");
      }
      return { context: result.context, value: account };
    },
  }, { genesisHash, programId: deployment.sourceProgramId, configId: deployment.sourceConfigId },
  command, target, Math.max(slot, minContextSlot));
  if (!receipt) return null;
  const proof: MigrationTransactionCustody = {
    signature, transactionSlot: slot, receiptSlot: receipt.finalizedSlot, genesisHash,
    planHash: custody.planHash, receiptAddress: receipt.address, asset: command.asset, source, successor,
  };
  assertRecordedMigrationTransactionCustody(proof, { ...plan, finalizedSlot: receipt.finalizedSlot });
  return proof;
}
