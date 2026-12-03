import { createHash } from "node:crypto";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import type { Database } from "../database.js";
import { assertSolanaGenesis } from "../network.js";
import { discriminator, TOKEN_PROGRAM, tokenAddress } from "../vault.js";
import { keyFingerprint, PQ_PUBLIC_KEY_BYTES } from "./crypto.js";
import { migrationStateHash, migrationTargetHash, type MigrationTarget } from "./migration.js";
import { SOL_ASSET, type QuantumCommand } from "./messages.js";
import { UPGRADEABLE_LOADER } from "./release-preflight.js";
import { readSettledSourceMigration } from "./source-migration-rehearsal.js";
import {
  creditSuccessorReceipt,
  type SuccessorReceiptRehearsal,
} from "./successor-receipt-credit.js";
import { KEY_SPACE } from "./vault.js";

type BindingRpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
type RehearsalSuite = 1 | 2;
const layouts = {
  1: {
    configSize: 113,
    config: discriminator("account", "QuantumConfig"),
    policy: discriminator("account", "QuantumPolicy"),
    pool: discriminator("account", "SolPool"),
  },
  2: {
    configSize: 105,
    config: Buffer.from("QSLHCFG1"),
    policy: Buffer.from("QSLHPOL1"),
    pool: Buffer.from("QSLHSOL1"),
  },
} as const;
const slhTokenLayout = {
  ...layouts[2],
  configSize: 106,
  config: Buffer.from("QSLHCFG2"),
};

export type CompatibleSuccessorReview = {
  domain: Uint8Array;
  ownerKeyRecord: string;
  operatorKeyRecord: string;
  operatorFingerprint: Uint8Array;
};

type BindingEvidence = {
  finalizedSlot: number;
  targetHash: string;
  ownerKeyRecord: string;
  operatorKeyRecord: string;
  programDataId: string;
};

function demand(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function canonical(value: string): PublicKey {
  const key = new PublicKey(value);
  demand(key.toBase58() === value, "Noncanonical successor account address.");
  return key;
}

function accountData(
  account: AccountInfo<Buffer> | null | undefined,
  owner: PublicKey,
  name: string,
  size?: number,
): Buffer {
  demand(account && !account.executable && account.owner.equals(owner) &&
    (size === undefined || account.data.length === size), `Invalid successor ${name} account.`);
  return account.data;
}

function verifyKey(
  account: AccountInfo<Buffer> | null | undefined,
  program: PublicKey,
  expected: Buffer,
  role: "owner" | "operator",
  record: PublicKey,
  suite: RehearsalSuite,
): void {
  if (suite === 2) {
    const key = accountData(account, program, `${role} key`, 72);
    demand(key.subarray(0, 8).equals(Buffer.from("QSLHKEY1")),
      `Invalid successor SLH ${role} key layout.`);
    const raw = key.subarray(8, 40);
    const [canonicalRecord] = PublicKey.findProgramAddressSync([Buffer.from("key"), raw], program);
    demand(canonicalRecord.equals(record), `Successor SLH ${role} key record is not canonical.`);
    demand(key.subarray(40, 72).equals(expected) &&
      createHash("sha256").update(raw).digest().equals(expected),
    `Successor SLH ${role} key fingerprint does not match the reviewed enrollment.`);
    return;
  }
  const key = accountData(account, program, `${role} key`, KEY_SPACE);
  demand(key.subarray(0, 8).equals(discriminator("account", "QuantumKey")) &&
    key.readBigUInt64LE(72) === 1n, `Successor ${role} key is not sealed.`);
  demand(key.subarray(40, 72).equals(expected) &&
    Buffer.from(keyFingerprint(key.subarray(80, 80 + PQ_PUBLIC_KEY_BYTES))).equals(expected),
  `Successor ${role} key fingerprint does not match the reviewed enrollment.`);
}

async function observeReviewedSuccessor(
  connection: BindingRpc,
  deployment: SuccessorReceiptRehearsal,
  input: MigrationTarget,
  review: CompatibleSuccessorReview,
  asset: string,
  minContextSlot: number,
  suite: RehearsalSuite,
  receiptAddress?: PublicKey,
): Promise<{ evidence: BindingEvidence; receipt: AccountInfo<Buffer> | null }> {
  demand(deployment.mode === "rehearsal", "Successor binding requires rehearsal mode.");
  const { genesisHash } = deployment;
  assertSolanaGenesis("localnet", genesisHash);
  demand(Number.isSafeInteger(minContextSlot) && minContextSlot >= 0,
    "Invalid minimum finalized slot.");

  const target = structuredClone(input);
  const slhTokenVault = suite === 2 && target.protocolVersion === 3;
  demand((target.protocolVersion === 2 || slhTokenVault) && target.suiteId === suite,
    "Unsupported compatible successor protocol or suite.");
  const native = asset === SOL_ASSET;
  demand(suite !== 2 || native || slhTokenVault,
    "Classic SPL requires the token-enabled SLH successor.");
  const layout = slhTokenVault ? slhTokenLayout : layouts[suite];
  const program = canonical(target.program);
  const config = canonical(target.config);
  const policy = canonical(target.policy);
  const vault = canonical(target.vault);
  const mint = canonical(asset);
  const ownerKey = canonical(review.ownerKeyRecord);
  const operatorKey = canonical(review.operatorKeyRecord);
  const ownerFingerprint = Buffer.from(target.keyFingerprint);
  const operatorFingerprint = Buffer.from(review.operatorFingerprint);
  const domain = Buffer.from(review.domain);
  const targetHash = migrationTargetHash(target).toString("hex");
  demand(target.program === deployment.successorProgramId &&
    target.config === deployment.successorConfigId &&
    !canonical(deployment.sourceProgramId).equals(program), "The reviewed target is outside the pinned successor.");
  demand(domain.length === 32 && operatorFingerprint.length === 32 &&
    operatorFingerprint.some((byte) => byte !== 0), "Invalid reviewed successor domain or operator fingerprint.");
  demand(!ownerKey.equals(operatorKey) && !ownerFingerprint.equals(operatorFingerprint),
    "Successor owner and operator must use distinct keys.");
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const [solPool, solBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), config.toBuffer()], program,
  );
  demand(vault.equals(native ? solPool : tokenAddress(config, mint)),
    "The reviewed successor vault is not canonical for this asset.");
  demand((await connection.getGenesisHash()) === genesisHash, "Successor binding RPC is on the wrong network.");

  const keys = [program, programData, config, policy, ownerKey, operatorKey, vault];
  if (receiptAddress) keys.push(receiptAddress);
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    keys, { commitment: "finalized", minContextSlot },
  );
  demand(Number.isSafeInteger(context.slot) && context.slot >= minContextSlot,
    "Successor binding RPC returned a stale finalized snapshot.");
  demand(value.length === keys.length, "Successor binding RPC returned incomplete accounts.");
  const [deployed, rawCode, rawConfig, rawPolicy, rawOwner, rawOperator, rawVault, receipt] = value;
  demand(!receiptAddress || receipt !== undefined, "Missing migration receipt observation.");
  demand(deployed && deployed.executable && deployed.owner.equals(UPGRADEABLE_LOADER) &&
    deployed.data.length === 36 && deployed.data.readUInt32LE(0) === 2 &&
    deployed.data.subarray(4).equals(programData.toBuffer()), "Invalid successor program loader account.");
  const code = accountData(rawCode, UPGRADEABLE_LOADER, "ProgramData");
  const codeEnd = 45 + target.codeLength;
  demand(code.length >= codeEnd && code.readUInt32LE(0) === 3 && code[12] === 0,
    "Successor ProgramData is invalid or retains an upgrade authority.");
  demand(createHash("sha256").update(code.subarray(45, codeEnd)).digest().equals(target.codeHash) &&
    code.subarray(codeEnd).every((byte) => byte === 0), "Successor code differs from the reviewed artifact.");

  const configuration = accountData(rawConfig, program, "configuration", layout.configSize);
  const policyData = accountData(rawPolicy, program, "policy", 145);
  const [configPda, configBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), configuration.subarray(8, 40)], program,
  );
  demand(configuration.subarray(0, 8).equals(layout.config) &&
    configPda.equals(config) && configuration[104] === configBump &&
    (!slhTokenVault || configuration[105] === 1) &&
    configuration.subarray(40, 72).equals(operatorKey.toBuffer()) &&
    configuration.subarray(72, 104).equals(domain), "Successor configuration does not match the reviewed domain and operator.");
  const [policyPda, policyBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), config.toBuffer(), policyData.subarray(112, 144)], program,
  );
  demand(policyData.subarray(0, 8).equals(layout.policy) &&
    policyPda.equals(policy) && policyData[144] === policyBump &&
    policyData.subarray(8, 40).equals(config.toBuffer()) &&
    policyData.subarray(40, 72).equals(ownerKey.toBuffer()), "Successor policy does not match the reviewed owner and configuration.");
  demand(migrationStateHash(configuration, policyData).equals(target.stateHash),
    "Successor state differs from the reviewed commitment.");
  verifyKey(rawOwner, program, ownerFingerprint, "owner", ownerKey, suite);
  verifyKey(rawOperator, program, operatorFingerprint, "operator", operatorKey, suite);

  if (native) {
    const pool = accountData(rawVault, program, "SOL vault", 41);
    demand(pool.subarray(0, 8).equals(layout.pool) &&
      pool.subarray(8, 40).equals(config.toBuffer()) && pool[40] === solBump,
    "Successor SOL vault does not match its configuration.");
  } else {
    const pool = accountData(rawVault, TOKEN_PROGRAM, "SPL vault", 165);
    demand(pool.subarray(0, 32).equals(mint.toBuffer()) &&
      pool.subarray(32, 64).equals(config.toBuffer()) && pool[108] === 1,
    "Successor SPL vault has an invalid mint, authority or state.");
    demand(pool.readUInt32LE(72) === 0 && pool.readBigUInt64LE(121) === 0n &&
      pool.readUInt32LE(129) === 0, "Successor SPL vault has a delegate or close authority.");
  }

  return {
    evidence: {
      finalizedSlot: context.slot, targetHash, programDataId: programData.toBase58(),
      ownerKeyRecord: ownerKey.toBase58(), operatorKeyRecord: operatorKey.toBase58(),
    },
    receipt: receipt ?? null,
  };
}

/** Check the separately reviewed compatible successor before approving migration. */
export async function verifyReviewedMigrationSuccessor(
  connection: BindingRpc,
  deployment: SuccessorReceiptRehearsal,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  asset: string,
  minContextSlot = 0,
): Promise<BindingEvidence> {
  const { evidence } = await observeReviewedSuccessor(
    connection, deployment, target, review, asset, minContextSlot, 1,
  );
  return evidence;
}

/** Check the reviewed hash-based successor before signing a migration. */
export async function verifyReviewedSlhMigrationSuccessor(
  connection: BindingRpc,
  deployment: SuccessorReceiptRehearsal,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  asset: string,
  minContextSlot = 0,
): Promise<BindingEvidence> {
  const { evidence } = await observeReviewedSuccessor(
    connection, deployment, target, review, asset, minContextSlot, 2,
  );
  return evidence;
}

async function creditReviewedSuccessor(
  suite: RehearsalSuite,
  sourceDb: Database,
  successorDb: Database,
  deployment: SuccessorReceiptRehearsal,
  connection: BindingRpc,
  command: QuantumCommand,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  minContextSlot: number,
) {
  demand(Number.isSafeInteger(minContextSlot) && minContextSlot >= 0,
    "Invalid minimum finalized slot.");
  const pinnedDeployment = { ...deployment };
  const pinnedCommand = structuredClone(command);
  const pinnedTarget = structuredClone(target);
  const pinnedReview = structuredClone(review);
  const debit = await readSettledSourceMigration(
    sourceDb, pinnedDeployment, pinnedCommand, pinnedTarget,
  );
  demand(debit, "The source migration debit must be committed before successor credit.");
  const floor = Math.max(minContextSlot, debit.finalizedSlot);
  return creditSuccessorReceipt(successorDb, pinnedDeployment, {
    getGenesisHash: () => connection.getGenesisHash(),
    async getAccountInfoAndContext(receiptAddress) {
      demand(receiptAddress.toBase58() === debit.receiptAddress,
        "The source debit belongs to a different migration receipt.");
      const { evidence, receipt } = await observeReviewedSuccessor(
        connection, pinnedDeployment, pinnedTarget, pinnedReview,
        pinnedCommand.asset, floor, suite, receiptAddress,
      );
      return { context: { slot: evidence.finalizedSlot }, value: receipt };
    },
  }, pinnedCommand, pinnedTarget, floor);
}

/** Require a committed source debit and a receipt in the verified ML-DSA successor bank. */
export function creditReviewedMigrationSuccessor(
  sourceDb: Database,
  successorDb: Database,
  deployment: SuccessorReceiptRehearsal,
  connection: BindingRpc,
  command: QuantumCommand,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  minContextSlot = 0,
) {
  return creditReviewedSuccessor(1, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot);
}

/** Require a committed source debit and a receipt in the verified SLH successor bank. */
export function creditReviewedSlhMigrationSuccessor(
  sourceDb: Database,
  successorDb: Database,
  deployment: SuccessorReceiptRehearsal,
  connection: BindingRpc,
  command: QuantumCommand,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  minContextSlot = 0,
) {
  return creditReviewedSuccessor(2, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot);
}
