import { PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountInfo, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { digest } from "../domain.js";
import { discriminator } from "../vault.js";
import { migrationCustodyPlan } from "./migration-custody.js";
import { isMigrationReceiptAbsent } from "./migration-receipt.js";
import { readFinalizedMigrationProofKey } from "./migration-transaction-custody.js";
import { migrationInstruction, type MigrationTarget } from "./migration.js";
import { quantumMessage, type QuantumCommand } from "./messages.js";
import type { SuccessorReceiptRehearsal } from "./successor-rehearsal-ledger.js";
import { isFinalizedClockAccount } from "./vault.js";

type SigningObservationRpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
export type MigrationSigningReview = {
  sourceDomain: Uint8Array;
  ownerProof: string;
  operatorKeyRecord: string;
  payer: string;
  minContextSlot?: number;
};

function canonicalAddress(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Noncanonical migration signing address.");
  return key;
}

function sourceStateData(
  account: AccountInfo<Buffer> | null | undefined,
  program: PublicKey,
  kind: "QuantumConfig" | "QuantumPolicy",
  length: number,
): Buffer {
  if (!account || account.executable !== false || !account.owner.equals(program) || !Buffer.isBuffer(account.data) ||
      account.data.length !== length || !account.data.subarray(0, 8).equals(discriminator("account", kind)))
    throw new Error("The finalized source configuration or policy was not verified.");
  return account.data;
}

/** Commit to program, data and every ordered account role in the reviewed instruction. */
export function migrationInstructionCommitment(instruction: TransactionInstruction): string {
  return digest([
    "qubit-reviewed-migration-instruction-v1", instruction.programId.toBase58(), Buffer.from(instruction.data).toString("base64"),
    instruction.keys.map(({ pubkey, isSigner, isWritable }) => [pubkey.toBase58(), isSigner, isWritable]),
  ]);
}

/** Observe the still-current owner, operator, Clock and exact sealed owner proof together. */
export async function observeMigrationSigningAdmission(
  rpc: SigningObservationRpc,
  deployment: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
  review: MigrationSigningReview,
  floor: number,
) {
  const custody = migrationCustodyPlan(deployment, command, target);
  const { sourceConfig, sourceProgram, sourceVault, receiptKey } = custody;
  const policy = canonicalAddress(command.policy);
  const ownerProof = canonicalAddress(review.ownerProof);
  const operatorKey = canonicalAddress(review.operatorKeyRecord);
  const payer = canonicalAddress(review.payer);
  const domain = Buffer.from(review.sourceDomain);
  if (domain.length !== 32 || !PublicKey.isOnCurve(payer.toBytes()))
    throw new Error("Invalid reviewed migration domain or relay payer.");
  if ((await rpc.getGenesisHash()) !== custody.genesisHash)
    throw new Error("Migration signing RPC is on the wrong network.");
  const { context: { slot }, value } = await rpc.getMultipleAccountsInfoAndContext(
    [sourceConfig, policy, ownerProof, receiptKey, SYSVAR_CLOCK_PUBKEY],
    { commitment: "finalized", minContextSlot: floor },
  );
  const [configAccount, policyAccount, proofAccount, receipt, clock] = value;
  if (!Number.isSafeInteger(slot) || slot < floor || value.length !== 5 || receipt === undefined ||
      !isFinalizedClockAccount(clock, slot))
    throw new Error("The migration signing observation is incomplete or stale.");
  if (!isMigrationReceiptAbsent(receipt))
    throw new Error("The migration receipt already exists. Reconcile it before preparing another approval.");
  if (clock.data.readBigInt64LE(32) >= BigInt(command.expiresAt))
    throw new Error("The reviewed migration approval expired.");

  const config = sourceStateData(configAccount, sourceProgram, "QuantumConfig", 113);
  const [configurationAddress, configurationBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), config.subarray(8, 40)], sourceProgram,
  );
  if (!configurationAddress.equals(sourceConfig) || config[104] !== configurationBump ||
      !config.subarray(40, 72).equals(operatorKey.toBuffer()) || !config.subarray(72, 104).equals(domain))
    throw new Error("The finalized source operator or signing domain differs from the review.");
  const state = sourceStateData(policyAccount, sourceProgram, "QuantumPolicy", 145);
  const [policyAddress, policyBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), sourceConfig.toBuffer(), state.subarray(112, 144)], sourceProgram,
  );
  if (!policyAddress.equals(policy) || state[144] !== policyBump ||
      !state.subarray(8, 40).equals(sourceConfig.toBuffer()) ||
      state.readBigUInt64LE(104) !== BigInt(command.epoch))
    throw new Error("The finalized source policy or epoch differs from the review.");
  const ownerKey = readFinalizedMigrationProofKey(proofAccount, ownerProof, sourceProgram, sourceConfig, command, false);
  if (!state.subarray(40, 72).equals(ownerKey.toBuffer()) || ownerKey.equals(operatorKey))
    throw new Error("The sealed migration proof must belong to the current source owner.");

  const [operatorProof] = PublicKey.findProgramAddressSync([
    Buffer.from("proof"), sourceConfig.toBuffer(), operatorKey.toBuffer(), payer.toBuffer(), Buffer.from(command.nonce),
  ], sourceProgram);
  const instruction = migrationInstruction({
    program: sourceProgram, config: sourceConfig, payer,
    solPool: () => sourceVault, receiptAddress: () => receiptKey,
  }, command, ownerProof, operatorProof, target);
  return {
    instruction,
    instructionHash: migrationInstructionCommitment(instruction),
    message: quantumMessage(sourceProgram.toBase58(), sourceConfig.toBase58(), domain, command),
    ownerProof: ownerProof.toBase58(),
    operatorProof: operatorProof.toBase58(),
    operatorEpoch: config.readBigUInt64LE(105).toString(),
    finalizedSlot: slot,
  };
}
