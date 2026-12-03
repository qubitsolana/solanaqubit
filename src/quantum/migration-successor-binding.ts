import { createHash } from "node:crypto";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import type { Database } from "../database.js";
import { assertSolanaGenesis } from "../network.js";
import { discriminator, TOKEN_PROGRAM, tokenAddress } from "../vault.js";
import { keyFingerprint, PQ_PUBLIC_KEY_BYTES } from "./crypto.js";
import { migrationStateHash, migrationTargetHash, type MigrationTarget } from "./migration.js";
import { SOL_ASSET, writeU64, type QuantumCommand } from "./messages.js";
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
const slhRecoveryLayout = {
  ...slhTokenLayout,
  configSize: 107,
  config: Buffer.from("QSLHCFG3"),
};
const recoverySeed = Buffer.from("recovery");
const recoveryDiscriminator = Buffer.from("QSLHREC1");
const operatorHistorySeed = Buffer.from("operator-history");
const operatorHistoryDiscriminator = Buffer.from("QSLHOPR1");
// Reserve nine of the RPC's 100 accounts for binding and migration evidence.
const maxRecoveryReceipts = 91n;
// A combined review adds the active operator key and both history accounts.
const maxRecoveryReceiptsWithOperatorRotation = maxRecoveryReceipts - 3n;

export type CompatibleSuccessorReview = {
  domain: Uint8Array;
  ownerKeyRecord: string;
  operatorKeyRecord: string;
  operatorFingerprint: Uint8Array;
};

export type SlhRecoveryContinuation = {
  fromEpoch: string;
  toEpoch: string;
  activeOwnerKeyRecord: string;
  activeOwnerFingerprint: Uint8Array;
};

export type SlhOperatorRotationContinuation = {
  activeOperatorKeyRecord: string;
  activeOperatorFingerprint: Uint8Array;
  recovery?: SlhRecoveryContinuation;
};

type RecoveryChain = {
  originalEpoch: Buffer;
  activeEpoch: Buffer;
  activeOwner: PublicKey;
  activeFingerprint: Buffer;
  receipts: PublicKey[];
};

type BindingEvidence = {
  finalizedSlot: number;
  targetHash: string;
  ownerKeyRecord: string;
  operatorKeyRecord: string;
  programDataId: string;
};

export type SlhRecoveryBindingEvidence = BindingEvidence & {
  recovery: {
    fromEpoch: string;
    toEpoch: string;
    activeOwnerKeyRecord: string;
    activeWallet: string;
    receiptAddresses: string[];
  };
};

export type SlhOperatorRotationBindingEvidence = BindingEvidence & {
  operatorRotation: {
    activeOperatorKeyRecord: string;
    priorHistoryAddress: string;
    activeHistoryAddress: string;
  };
  recovery?: SlhRecoveryBindingEvidence["recovery"];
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

function recoveryChain(
  continuation: SlhRecoveryContinuation,
  program: PublicKey,
  config: PublicKey,
  policy: PublicKey,
  receiptLimit: bigint,
): RecoveryChain {
  const originalEpoch = writeU64(continuation.fromEpoch);
  const activeEpoch = writeU64(continuation.toEpoch);
  const from = originalEpoch.readBigUInt64LE();
  const hops = activeEpoch.readBigUInt64LE() - from;
  demand(hops > 0n && hops <= receiptLimit,
    "The recovery epoch range must fit in one finalized snapshot.");
  const activeFingerprint = Buffer.from(continuation.activeOwnerFingerprint);
  demand(activeFingerprint.length === 32 && activeFingerprint.some((byte) => byte !== 0),
    "Invalid active successor owner fingerprint.");
  const receipts = Array.from({ length: Number(hops) }, (_, index) => {
    const epoch = writeU64((from + BigInt(index + 1)).toString());
    const [address] = PublicKey.findProgramAddressSync(
      [recoverySeed, config.toBuffer(), policy.toBuffer(), epoch], program,
    );
    return address;
  });
  return {
    originalEpoch, activeEpoch, receipts, activeFingerprint,
    activeOwner: canonical(continuation.activeOwnerKeyRecord),
  };
}

function reconstructReviewedPolicy(
  chain: RecoveryChain,
  receipts: (AccountInfo<Buffer> | null)[],
  program: PublicKey,
  config: PublicKey,
  policy: PublicKey,
  originalOwner: PublicKey,
  current: Buffer,
): Buffer {
  const original = Buffer.from(current);
  const configBytes = config.toBuffer();
  const policyBytes = policy.toBuffer();
  let owner = originalOwner.toBuffer();
  let wallet: Buffer | undefined;
  let epoch = chain.originalEpoch.readBigUInt64LE();
  owner.copy(original, 40);
  chain.originalEpoch.copy(original, 104);

  for (const account of receipts) {
    const data = accountData(account, program, "recovery receipt", 248);
    const previousWallet = data.subarray(136, 168);
    demand(data.subarray(0, 8).equals(recoveryDiscriminator) &&
      data.subarray(8, 40).equals(configBytes) &&
      data.subarray(40, 72).equals(policyBytes) &&
      data.subarray(72, 104).equals(owner) &&
      (!wallet || previousWallet.equals(wallet)) &&
      data.readBigUInt64LE(200) === epoch &&
      data.readBigUInt64LE(208) === epoch + 1n,
    "Successor recovery receipts do not form a continuous history.");
    if (!wallet) previousWallet.copy(original, 72);
    owner = data.subarray(104, 136);
    wallet = data.subarray(168, 200);
    epoch++;
  }

  demand(owner.equals(chain.activeOwner.toBuffer()) &&
    wallet?.equals(current.subarray(72, 104)) &&
    current.subarray(104, 112).equals(chain.activeEpoch),
  "Successor recovery history does not match the active policy.");
  return original;
}

function operatorHistoryAddress(program: PublicKey, config: PublicKey, record: PublicKey): PublicKey {
  const [address] = PublicKey.findProgramAddressSync(
    [operatorHistorySeed, config.toBuffer(), record.toBuffer()], program,
  );
  return address;
}

function verifyOperatorHistory(
  account: AccountInfo<Buffer> | null | undefined,
  program: PublicKey,
  config: PublicKey,
  record: PublicKey,
) {
  const data = accountData(account, program, "operator history", 72);
  demand(data.subarray(0, 8).equals(operatorHistoryDiscriminator) &&
    data.subarray(8, 40).equals(config.toBuffer()) &&
    data.subarray(40, 72).equals(record.toBuffer()),
  "Successor operator history does not match the configuration and key record.");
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
  continuation?: SlhRecoveryContinuation,
  rotation?: Omit<SlhOperatorRotationContinuation, "recovery">,
): Promise<{
  evidence: BindingEvidence;
  recovery?: SlhRecoveryBindingEvidence["recovery"];
  operatorRotation?: SlhOperatorRotationBindingEvidence["operatorRotation"];
  receipt: AccountInfo<Buffer> | null;
}> {
  demand(deployment.mode === "rehearsal", "Successor binding requires rehearsal mode.");
  const { genesisHash } = deployment;
  assertSolanaGenesis("localnet", genesisHash);
  demand(Number.isSafeInteger(minContextSlot) && minContextSlot >= 0,
    "Invalid minimum finalized slot.");

  const target = structuredClone(input);
  const slhRecoveryVault = suite === 2 && target.protocolVersion === 4;
  const slhTokenVault = suite === 2 && (target.protocolVersion === 3 || slhRecoveryVault);
  demand((target.protocolVersion === 2 || slhTokenVault) && target.suiteId === suite,
    "Unsupported compatible successor protocol or suite.");
  const native = asset === SOL_ASSET;
  demand(suite !== 2 || native || slhTokenVault,
    "Classic SPL requires the token-enabled SLH successor.");
  demand(!continuation || slhRecoveryVault, "Successor does not support recovery receipts.");
  demand(!rotation || slhRecoveryVault, "Successor does not support reviewed operator rotation.");
  const layout = slhRecoveryVault ? slhRecoveryLayout : slhTokenVault ? slhTokenLayout : layouts[suite];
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
  const chain = continuation && recoveryChain(
    continuation, program, config, policy,
    rotation ? maxRecoveryReceiptsWithOperatorRotation : maxRecoveryReceipts,
  );
  const activeOperator = rotation ? canonical(rotation.activeOperatorKeyRecord) : operatorKey;
  const activeOperatorFingerprint = rotation
    ? Buffer.from(rotation.activeOperatorFingerprint)
    : operatorFingerprint;
  demand(!rotation || (activeOperatorFingerprint.length === 32 &&
    activeOperatorFingerprint.some((byte) => byte !== 0) &&
    !activeOperator.equals(operatorKey) &&
    !activeOperatorFingerprint.equals(operatorFingerprint)),
  "Successor rotation requires a distinct reviewed operator key and fingerprint.");
  demand(!(chain?.activeOwner ?? ownerKey).equals(activeOperator) &&
    !(chain?.activeFingerprint ?? ownerFingerprint).equals(activeOperatorFingerprint),
  "Successor active owner and operator must use distinct keys.");
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], UPGRADEABLE_LOADER);
  const [solPool, solBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), config.toBuffer()], program,
  );
  demand(vault.equals(native ? solPool : tokenAddress(config, mint)),
    "The reviewed successor vault is not canonical for this asset.");
  demand((await connection.getGenesisHash()) === genesisHash, "Successor binding RPC is on the wrong network.");

  const keys = [program, programData, config, policy, ownerKey, operatorKey, vault];
  if (chain) keys.push(chain.activeOwner, ...chain.receipts);
  const operatorIndex = keys.length;
  const operatorHistory = rotation && {
    prior: operatorHistoryAddress(program, config, operatorKey),
    active: operatorHistoryAddress(program, config, activeOperator),
  };
  if (operatorHistory) keys.push(activeOperator, operatorHistory.prior, operatorHistory.active);
  if (receiptAddress) keys.push(receiptAddress);
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    keys, { commitment: "finalized", minContextSlot },
  );
  demand(Number.isSafeInteger(context.slot) && context.slot >= minContextSlot,
    "Successor binding RPC returned a stale finalized snapshot.");
  demand(value.length === keys.length, "Successor binding RPC returned incomplete accounts.");
  const [deployed, rawCode, rawConfig, rawPolicy, rawOwner, rawOperator, rawVault] = value;
  const receipt = receiptAddress ? value.at(-1) : null;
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
    (!slhRecoveryVault || configuration[106] === 1) &&
    configuration.subarray(40, 72).equals(activeOperator.toBuffer()) &&
    configuration.subarray(72, 104).equals(domain), "Successor configuration does not match the reviewed domain and operator.");
  const [policyPda, policyBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("policy"), config.toBuffer(), policyData.subarray(112, 144)], program,
  );
  demand(policyData.subarray(0, 8).equals(layout.policy) &&
    policyPda.equals(policy) && policyData[144] === policyBump &&
    policyData.subarray(8, 40).equals(config.toBuffer()) &&
    policyData.subarray(40, 72).equals((chain?.activeOwner ?? ownerKey).toBuffer()),
  "Successor policy does not match the reviewed owner and configuration.");

  let reviewedPolicy = policyData;
  if (chain) {
    const rawActiveOwner = value[7];
    const recoveryReceipts = value.slice(8, 8 + chain.receipts.length);
    verifyKey(rawActiveOwner, program, chain.activeFingerprint, "owner", chain.activeOwner, suite);
    reviewedPolicy = reconstructReviewedPolicy(
      chain, recoveryReceipts, program, config, policy, ownerKey, policyData,
    );
  }
  let reviewedConfiguration = configuration;
  if (operatorHistory) {
    const [rawActiveOperator, rawPriorHistory, rawActiveHistory] = value.slice(
      operatorIndex, operatorIndex + 3,
    );
    verifyKey(rawActiveOperator, program, activeOperatorFingerprint, "operator", activeOperator, suite);
    verifyOperatorHistory(rawPriorHistory, program, config, operatorKey);
    verifyOperatorHistory(rawActiveHistory, program, config, activeOperator);
    // The reviewed immutable program never reinstalls a retired operator.
    // Restoring just the old pointer reconstructs the signed config bytes.
    reviewedConfiguration = Buffer.from(configuration);
    operatorKey.toBuffer().copy(reviewedConfiguration, 40);
  }
  demand(migrationStateHash(reviewedConfiguration, reviewedPolicy).equals(target.stateHash),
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
    recovery: chain && {
      fromEpoch: chain.originalEpoch.readBigUInt64LE().toString(),
      toEpoch: chain.activeEpoch.readBigUInt64LE().toString(),
      activeOwnerKeyRecord: chain.activeOwner.toBase58(),
      activeWallet: new PublicKey(policyData.subarray(72, 104)).toBase58(),
      receiptAddresses: chain.receipts.map((address) => address.toBase58()),
    },
    operatorRotation: operatorHistory && {
      activeOperatorKeyRecord: activeOperator.toBase58(),
      priorHistoryAddress: operatorHistory.prior.toBase58(),
      activeHistoryAddress: operatorHistory.active.toBase58(),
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

/** Verify the original approval and the current owner in one finalized snapshot. */
export async function verifyReviewedSlhMigrationAfterRecovery(
  connection: BindingRpc,
  deployment: SuccessorReceiptRehearsal,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  asset: string,
  continuation: SlhRecoveryContinuation,
  minContextSlot = 0,
): Promise<SlhRecoveryBindingEvidence> {
  const { evidence, recovery } = await observeReviewedSuccessor(
    connection, deployment, target, review, asset, minContextSlot, 2, undefined, continuation,
  );
  demand(recovery, "Missing successor recovery evidence.");
  return { ...evidence, recovery };
}

/** Verify retirement and replacement of the original operator in one finalized bank. */
export async function verifyReviewedSlhMigrationAfterOperatorRotation(
  connection: BindingRpc,
  deployment: SuccessorReceiptRehearsal,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  asset: string,
  rotation: SlhOperatorRotationContinuation,
  minContextSlot = 0,
): Promise<SlhOperatorRotationBindingEvidence> {
  const { evidence, recovery, operatorRotation } = await observeReviewedSuccessor(
    connection, deployment, target, review, asset, minContextSlot, 2,
    undefined, rotation.recovery, rotation,
  );
  demand(operatorRotation, "Missing successor operator rotation evidence.");
  return { ...evidence, operatorRotation, ...(recovery && { recovery }) };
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
  continuation?: SlhRecoveryContinuation,
  rotation?: Omit<SlhOperatorRotationContinuation, "recovery">,
) {
  demand(Number.isSafeInteger(minContextSlot) && minContextSlot >= 0,
    "Invalid minimum finalized slot.");
  const pinnedDeployment = { ...deployment };
  const pinnedCommand = structuredClone(command);
  const pinnedTarget = structuredClone(target);
  const pinnedReview = structuredClone(review);
  const pinnedContinuation = continuation && structuredClone(continuation);
  const pinnedRotation = rotation && structuredClone(rotation);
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
        pinnedCommand.asset, floor, suite, receiptAddress, pinnedContinuation, pinnedRotation,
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

/** Credit the original policy after its independently reviewed recovery. */
export function creditReviewedSlhMigrationAfterRecovery(
  sourceDb: Database,
  successorDb: Database,
  deployment: SuccessorReceiptRehearsal,
  connection: BindingRpc,
  command: QuantumCommand,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  continuation: SlhRecoveryContinuation,
  minContextSlot = 0,
) {
  return creditReviewedSuccessor(2, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot, continuation);
}

/** Credit the original policy after a reviewed operator rotation and optional owner recovery. */
export function creditReviewedSlhMigrationAfterOperatorRotation(
  sourceDb: Database,
  successorDb: Database,
  deployment: SuccessorReceiptRehearsal,
  connection: BindingRpc,
  command: QuantumCommand,
  target: MigrationTarget,
  review: CompatibleSuccessorReview,
  rotation: SlhOperatorRotationContinuation,
  minContextSlot = 0,
) {
  return creditReviewedSuccessor(2, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot, rotation.recovery, rotation);
}
