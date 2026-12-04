import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection } from "@solana/web3.js";
import { type Database, type Tx } from "../database.js";
import { amount, digest, Fault } from "../domain.js";
import { assertSolanaGenesis } from "../network.js";
import { tokenAddress } from "../vault.js";
import { corroborateMigrationTransaction, requireIndependentMigrationWitness } from "./migration-corroboration.js";
import {
  captureMigrationCustodyBefore, migrationCustodyPlan, verifyMigrationCustodyTransfer,
  type MigrationCustodySnapshot,
} from "./migration-custody.js";
import { findFinalizedMigrationReceipt, isMigrationReceiptAbsent } from "./migration-receipt.js";
import { readFinalizedMigrationMintDecimals, type MigrationMintObservation } from "./migration-mint.js";
import { observeMigrationSigningAdmission, type MigrationSigningReview } from "./migration-signing-admission.js";
import {
  assertRecordedMigrationTransactionCustody, FinalizedMigrationAttemptFailed, migrationSubmissionHash, migrationSubmissionSignature,
  verifyAdmittedMigrationTransaction, verifyFinalizedMigrationTransaction, verifyMigrationSubmission,
  type MigrationSubmissionRpc, type MigrationTransactionAdmission, type MigrationTransactionCustody, type MigrationTransactionRpc,
} from "./migration-transaction-custody.js";
import { decodeMigrationTarget, encodeMigrationTarget, migrationTargetHash, type MigrationTarget } from "./migration.js";
import { decodeCommand, encodeCommand, MIGRATE, SOL_ASSET, type QuantumCommand } from "./messages.js";
import { readSuccessorMigrationReadiness, type SuccessorReceiptRehearsal } from "./successor-rehearsal-ledger.js";
import {
  assertSuccessorWriter, beginSuccessorCreditAttempt, claimSuccessorCreditPermit,
  pinSuccessorWriter, readSuccessorCreditAttempt, readSuccessorCreditPermit, recordSuccessorCreditOutcome, recordSuccessorCreditRollback,
  requireDurableSuccessorCommit, type SuccessorWriter,
} from "./successor-writer-authority.js";
import { isFinalizedClockAccount, outboundReceiptAddress } from "./vault.js";

type ReceiptConnection = Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">;
type ExpiryConnection = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
type MigrationConnection = ReceiptConnection & Partial<MigrationTransactionRpc>;
type Binding = [string, string, string, string, string];
export const SOURCE_MIGRATION_RESUME_VERSIONS = [1, 2, 6, 7, 8, 9, 10, 11] as const;
export const SOURCE_MIGRATION_CORROBORATION_VERSIONS = [...SOURCE_MIGRATION_RESUME_VERSIONS, 12] as const;
export const SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS = [...SOURCE_MIGRATION_CORROBORATION_VERSIONS, 14] as const;
export const SOURCE_MIGRATION_FENCED_WRITER_VERSIONS = [...SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS, 19] as const;
export const SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS = [...SOURCE_MIGRATION_FENCED_WRITER_VERSIONS, 22] as const;
export const SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS = [...SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS, 24] as const;
export const SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS = [...SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS, 25] as const;

export type SourceMigrationHold = {
  receiptAddress: string;
  policy: string;
  asset: string;
  amount: string;
  observedAbsentSlot: number;
  finalizedSlot: number | null;
};

type SettledSourceMigration = SourceMigrationHold & { finalizedSlot: number };

export type SettledSourceMigrationEvidence = {
  debit: SettledSourceMigration;
  corroboratedSlot: number | null;
  successorLedgerId?: string;
};

export type SourceMigrationExpiry = {
  receiptAddress: string;
  finalizedSlot: number;
  clockUnixTimestamp: string;
};

type PendingReason = "awaiting_submission" | "awaiting_finality" | "receipt_needs_verification";

export type ResumedSourceMigration =
  | { state: "reserved"; hold: SourceMigrationHold; reason: PendingReason }
  | { state: "debited"; hold: SettledSourceMigration }
  | { state: "expired"; expiry: SourceMigrationExpiry };

class SourceMigrationExpired extends Error {}
class SourceMigrationDebited extends Error {}
class SourceMigrationReceiptPresent extends Error {}

type StoredHold = SourceMigrationHold & {
  expiry?: SourceMigrationExpiry;
  custodyBaseline?: MigrationCustodySnapshot;
  custodyResult?: MigrationCustodySnapshot;
  transactionCustody?: MigrationTransactionCustody;
};

function address(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Noncanonical rehearsal address.");
  return key;
}

function requireRehearsalSchema(db: Database): void {
  const versions = db.migrationVersions.join(",");
  if (!/^qubit_source_rehearsal_[a-z0-9_]{1,31}$/.test(db.schema) ||
      !["1,2,6", "1,2,6,7", "1,2,6,7,8", "1,2,6,7,8,9", "1,2,6,7,8,9,10",
        SOURCE_MIGRATION_RESUME_VERSIONS.join(","), SOURCE_MIGRATION_CORROBORATION_VERSIONS.join(","),
        SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS.join(","), SOURCE_MIGRATION_FENCED_WRITER_VERSIONS.join(","),
        SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS.join(","), SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS.join(","),
        SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS.join(",")].includes(versions)) {
    throw new Error("Source migration requires a dedicated rehearsal ledger.");
  }
}

function bindingFor(db: Database, config: SuccessorReceiptRehearsal): Binding {
  requireRehearsalSchema(db);
  if (config.mode !== "rehearsal") throw new Error("Source migration requires a dedicated rehearsal ledger.");
  assertSolanaGenesis("localnet", config.genesisHash);
  if (config.sourceProgramId === config.successorProgramId)
    throw new Error("Successor program must differ from the source program.");
  return [
    config.genesisHash,
    address(config.sourceProgramId).toBase58(),
    address(config.sourceConfigId).toBase58(),
    address(config.successorProgramId).toBase58(),
    address(config.successorConfigId).toBase58(),
  ];
}

function migrationPlan(binding: Binding, input: QuantumCommand, reviewedTarget: MigrationTarget) {
  const [genesisHash, programId, configId, successorProgram, successorConfig] = binding;
  const command = structuredClone(input);
  const target = structuredClone(reviewedTarget);
  if (target.program !== successorProgram || target.config !== successorConfig)
    throw new Error("The reviewed target does not belong to the pinned successor.");
  address(command.policy);
  address(target.policy);
  amount(command.amount);
  const asset = address(command.asset);
  const expectedVault = command.asset === SOL_ASSET
    ? PublicKey.findProgramAddressSync([Buffer.from("sol"), address(target.config).toBuffer()], address(target.program))[0]
    : tokenAddress(address(target.config), asset);
  const targetHash = migrationTargetHash(target);
  if (command.kind !== MIGRATE || command.destination !== target.vault ||
      command.nextKey !== target.program || expectedVault.toBase58() !== target.vault ||
      !targetHash.equals(command.nextKeyHash)) {
    throw new Error("Invalid reviewed migration command.");
  }
  const commandBytes = encodeCommand(command);
  const receiptAddress = outboundReceiptAddress(address(programId), address(configId), command.nonce).toBase58();
  const deployment: SuccessorReceiptRehearsal = {
    mode: "rehearsal", genesisHash, sourceProgramId: programId, sourceConfigId: configId,
    successorProgramId: successorProgram, successorConfigId: successorConfig,
  };
  return {
    source: { genesisHash, programId, configId }, deployment, command, commandBytes, target, receiptAddress,
    hash: digest(["qubit-source-migration-v1", ...binding, commandBytes.toString("hex")]),
  };
}

type Plan = ReturnType<typeof migrationPlan>;

function supportsExpiry(db: Database): boolean {
  return db.migrationVersions.includes(7);
}

function requiresCustody(db: Database): boolean {
  return db.migrationVersions.includes(8);
}

function requiresTransactionCustody(db: Database): boolean {
  return db.migrationVersions.includes(9);
}

function requiresSubmissionRecord(db: Database): boolean {
  return db.migrationVersions.includes(10);
}

function supportsStoredPlans(db: Database): boolean {
  return db.migrationVersions.includes(11);
}

function independentWitness<T extends object>(db: Database, connection: T, witness?: T): T | undefined {
  if (!db.migrationVersions.includes(12)) {
    if (witness) throw new Error("Migration corroboration requires rehearsal schema version 12.");
    return undefined;
  }
  return requireIndependentMigrationWitness(connection, witness);
}

function custodyRpc(connection: MigrationConnection): ExpiryConnection {
  const read = connection.getMultipleAccountsInfoAndContext;
  if (typeof read !== "function")
    throw new Error("This rehearsal requires one finalized observation of both custody accounts and the receipt.");
  return {
    getGenesisHash: () => connection.getGenesisHash(),
    getMultipleAccountsInfoAndContext: read.bind(connection),
  };
}

function transactionRpc(connection: MigrationConnection): MigrationTransactionRpc {
  const read = connection.getTransaction;
  if (typeof read !== "function")
    throw new Error("This rehearsal requires a finalized migration transaction.");
  return {
    ...custodyRpc(connection),
    getTransaction: read.bind(connection),
  };
}

async function assertIsolated(tx: Tx, db: Database): Promise<void> {
  const state = await tx.query(
    `SELECT mode, current_schemas(false) = ARRAY[$1]::name[] AS exact_scope,
            (SELECT string_agg(version::text, ',' ORDER BY version) FROM schema_migrations) AS versions
     FROM deployment_state WHERE singleton FOR SHARE`,
    [db.schema],
  );
  if (state.rows[0]?.mode !== "isolated" || !state.rows[0].exact_scope)
    throw new Error("Source migration requires an isolated ledger.");
  if (state.rows[0].versions !== db.migrationVersions.join(","))
    throw new Error("Source migration rehearsal schema versions do not match the database.");
}

async function assertPinned(tx: Tx, db: Database, binding: Binding): Promise<string | undefined> {
  await assertIsolated(tx, db);
  const valid = await tx.query(
    `SELECT 1 FROM source_migration_binding WHERE singleton
     AND (genesis_hash, source_program_id, source_config_id, successor_program_id, successor_config_id)
       = ($1, $2, $3, $4, $5)`, binding,
  );
  if (!valid.rowCount) throw new Error("The rehearsal ledger is not pinned to this migration.");
  if (db.migrationVersions.includes(14)) {
    const { rows: [pin] } = await tx.query<{ ledger_id: string }>(
      "SELECT ledger_id FROM source_migration_successor_ledger WHERE singleton",
    );
    if (!pin) throw new Error("The source migration requires a pinned receiving ledger.");
    if (db.migrationVersions.includes(19)) {
      const { rowCount } = await tx.query(
        "SELECT 1 FROM source_migration_successor_writer WHERE ledger_id=$1", [pin.ledger_id],
      );
      if (!rowCount) throw new Error("The source migration requires a pinned receiving writer.");
    }
    return pin.ledger_id;
  }
}

async function storedHold(tx: Tx, db: Database, plan: Plan): Promise<StoredHold | null> {
  const baseline = requiresCustody(db) ? "h.custody_baseline" : "NULL::jsonb";
  const result = requiresCustody(db) ? "custody_result" : "NULL::jsonb AS custody_result";
  const transaction = requiresTransactionCustody(db) ? "transaction_custody" : "NULL::jsonb AS transaction_custody";
  const outcomes = supportsExpiry(db)
    ? `SELECT receipt_address, finalized_slot, outcome, clock_unix_timestamp, ${result}, ${transaction} FROM source_migration_outcomes`
    : `SELECT receipt_address, finalized_slot, 'debited' AS outcome, NULL::bigint AS clock_unix_timestamp, ${result}, ${transaction} FROM source_migration_debits`;
  const { rows: [row] } = await tx.query(
    `SELECT h.plan_hash, h.policy, h.asset, h.amount, h.observed_absent_slot,
            o.finalized_slot, o.outcome, o.clock_unix_timestamp,
            ${baseline} AS custody_baseline, o.custody_result, o.transaction_custody
     FROM source_migration_holds h LEFT JOIN (${outcomes}) o USING (receipt_address)
     WHERE h.receipt_address=$1`, [plan.receiptAddress],
  );
  if (!row) return null;
  const { command } = plan;
  if (row.plan_hash !== plan.hash || row.policy !== command.policy ||
      row.asset !== command.asset || row.amount !== command.amount) {
    throw new Error("The source receipt address is already held for a different migration plan.");
  }
  const hold: StoredHold = {
    receiptAddress: plan.receiptAddress, policy: row.policy, asset: row.asset,
    amount: row.amount, observedAbsentSlot: Number(row.observed_absent_slot),
    finalizedSlot: row.outcome === "debited" ? Number(row.finalized_slot) : null,
  };
  if (row.custody_baseline !== null) hold.custodyBaseline = row.custody_baseline;
  if (row.custody_result !== null) hold.custodyResult = row.custody_result;
  if (row.transaction_custody !== null) hold.transactionCustody = row.transaction_custody;
  if (row.outcome === "expired") {
    hold.expiry = {
      receiptAddress: hold.receiptAddress,
      finalizedSlot: Number(row.finalized_slot),
      clockUnixTimestamp: row.clock_unix_timestamp,
    };
  }
  return hold;
}

function unexpiredHold(hold: StoredHold): SourceMigrationHold {
  if (hold.expiry) throw new SourceMigrationExpired("The source migration expired and its nonce cannot be reused.");
  const { expiry, custodyBaseline, custodyResult, transactionCustody, ...summary } = hold;
  return summary;
}

function requireCustodyBaseline(hold: StoredHold, plan: Plan): MigrationCustodySnapshot {
  const snapshot = hold.custodyBaseline;
  const expected = migrationCustodyPlan(plan.deployment, plan.command, plan.target);
  if (!snapshot || snapshot.finalizedSlot !== hold.observedAbsentSlot ||
      snapshot.genesisHash !== expected.genesisHash || snapshot.planHash !== expected.planHash ||
      snapshot.receiptAddress !== hold.receiptAddress || snapshot.asset !== hold.asset ||
      snapshot.source.address !== expected.sourceVault.toBase58() ||
      snapshot.successor.address !== expected.successorVault.toBase58()) {
    throw new Error("The source hold has no verified custody baseline.");
  }
  return snapshot;
}

function requireCustodyResult(hold: StoredHold, plan: Plan, signature?: string): void {
  const before = requireCustodyBaseline(hold, plan);
  const after = hold.custodyResult;
  const transaction = hold.transactionCustody;
  if (transaction) {
    if (after || hold.finalizedSlot === null)
      throw new Error("The source debit has inconsistent custody evidence.");
    assertRecordedMigrationTransactionCustody(transaction, {
      deployment: plan.deployment,
      command: plan.command,
      target: plan.target,
      observedAbsentSlot: hold.observedAbsentSlot,
      finalizedSlot: hold.finalizedSlot,
    });
    if (signature !== undefined && transaction.signature !== signature)
      throw new Error("The retry signature differs from the recorded migration transaction.");
    return;
  }
  if (signature !== undefined)
    throw new Error("The source debit has custody snapshots instead of a recorded transaction.");
  if (!after || after.finalizedSlot !== hold.finalizedSlot ||
      !Number.isSafeInteger(after.finalizedSlot) || after.finalizedSlot <= before.finalizedSlot ||
      after.planHash !== before.planHash || after.genesisHash !== before.genesisHash ||
      after.receiptAddress !== before.receiptAddress || after.asset !== before.asset ||
      after.source.address !== before.source.address || after.successor.address !== before.successor.address ||
      BigInt(before.source.atoms) - BigInt(after.source.atoms) !== BigInt(hold.amount) ||
      BigInt(after.successor.atoms) - BigInt(before.successor.atoms) !== BigInt(hold.amount)) {
    throw new Error("The source debit has no verified custody result.");
  }
}

async function requireHold(tx: Tx, db: Database, binding: Binding, plan: Plan): Promise<StoredHold> {
  await assertPinned(tx, db, binding);
  const hold = await storedHold(tx, db, plan);
  if (!hold) throw new Error("A source hold is required before migration resolution.");
  return hold;
}

async function lockAsset(tx: Tx, asset: string): Promise<void> {
  // Use the same lock order as ordinary sends and withdrawals.
  await tx.query("SELECT mint FROM assets WHERE mint=$1 FOR UPDATE", [asset]);
}

function requirePendingHold(hold: StoredHold, plan: Plan): MigrationCustodySnapshot {
  const pending = unexpiredHold(hold);
  if (pending.finalizedSlot !== null)
    throw new Error("The source migration has already been debited.");
  return requireCustodyBaseline(hold, plan);
}

function assertExpiryObservation(prior: SourceMigrationExpiry, slot: number, timestamp: bigint): void {
  const priorTime = BigInt(prior.clockUnixTimestamp);
  if (slot < prior.finalizedSlot || timestamp < priorTime ||
      (slot === prior.finalizedSlot && timestamp !== priorTime)) {
    throw new Error("Finalized Clock contradicts a prior migration expiry.");
  }
}

/** Bind the source deployment and, on version 14, the reviewed receiving ledger. */
export async function pinSourceMigrationRehearsal(
  db: Database,
  config: SuccessorReceiptRehearsal,
  successorLedgerId?: string,
  writer?: SuccessorWriter,
): Promise<void> {
  const binding = bindingFor(db, config);
  const pinnedWriter = writer && { ...writer };
  if (db.migrationVersions.includes(14)) {
    if (!successorLedgerId || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(successorLedgerId))
      throw new Error("The source migration requires a valid pinned receiving ledger ID.");
  } else if (successorLedgerId !== undefined) {
    throw new Error("Receiving-ledger pinning requires source rehearsal schema version 14.");
  }
  if (db.migrationVersions.includes(19) !== (pinnedWriter !== undefined) ||
      (pinnedWriter && pinnedWriter.ledgerId !== successorLedgerId)) {
    throw new Error("A pinned receiving writer and its ledger identity are required for source rehearsal schema version 19.");
  }
  await db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await tx.query(
      `INSERT INTO source_migration_binding
        (genesis_hash, source_program_id, source_config_id, successor_program_id, successor_config_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (singleton) DO NOTHING`, binding,
    );
    if (successorLedgerId) {
      await tx.query(
        "INSERT INTO source_migration_successor_ledger (ledger_id) VALUES ($1) ON CONFLICT (singleton) DO NOTHING",
        [successorLedgerId],
      );
    }
    if (pinnedWriter) await pinSuccessorWriter(tx, pinnedWriter);
    if ((await assertPinned(tx, db, binding)) !== successorLedgerId)
      throw new Error("The source migration is pinned to a different receiving ledger.");
  });
}

export type SourceSuccessorCreditPermit = {
  id: string;
  created: boolean;
  retryable?: boolean;
  attemptId?: string;
  receiverPlanHash?: string;
  receiverEvidenceHash?: string;
  recordConfirmedRollback?: () => Promise<void>;
};

/** Use the immutable source ledger as the credit authority outside receiver backups. */
export async function sourceSuccessorCreditPermit(
  db: Database,
  config: SuccessorReceiptRehearsal,
  writer: SuccessorWriter,
  receiptAddress: string,
  evidenceHash: string,
  claim: boolean,
  receiverPlanHash?: string,
): Promise<SourceSuccessorCreditPermit | undefined> {
  const binding = bindingFor(db, config);
  if (!db.migrationVersions.includes(19))
    throw new Error("A receiving writer permit requires source rehearsal schema version 19.");
  const approvedWriter = { ...writer };
  address(receiptAddress);
  const guarded = db.migrationVersions.includes(22);
  const withOutcomes = db.migrationVersions.includes(25);
  const previous = async (tx: Tx, id: string): Promise<SourceSuccessorCreditPermit> => {
    const attempt = guarded ? await readSuccessorCreditAttempt(tx, id, withOutcomes) : undefined;
    if (withOutcomes && !attempt)
      throw new Error("The source credit permit has no recorded attempt.");
    return {
      id, created: false,
      ...(attempt?.rolled_back ? { retryable: true } : {}),
      ...(withOutcomes && attempt ? { attemptId: attempt.id } : {}),
      ...(attempt?.receiver_plan_hash ? { receiverPlanHash: attempt.receiver_plan_hash } : {}),
      ...(attempt?.receiver_evidence_hash ? { receiverEvidenceHash: attempt.receiver_evidence_hash } : {}),
    };
  };
  return db.atomic(async (tx) => {
    if ((await assertPinned(tx, db, binding)) !== approvedWriter.ledgerId)
      throw new Error("The source migration is pinned to a different receiving ledger.");
    if (claim) {
      const permit = await claimSuccessorCreditPermit(tx, approvedWriter, receiptAddress, evidenceHash);
      if (!guarded) return permit;
      const attemptId = await beginSuccessorCreditAttempt(tx, permit, withOutcomes, receiverPlanHash);
      if (!attemptId) return withOutcomes ? previous(tx, permit.id) : { id: permit.id, created: false };
      return {
        id: permit.id, created: true,
        ...(withOutcomes ? { attemptId, receiverPlanHash } : {}),
        recordConfirmedRollback: () => recordSourceSuccessorCreditOutcome(
          db, binding, approvedWriter, receiptAddress, evidenceHash, permit.id, attemptId,
        ),
      };
    }
    const id = await readSuccessorCreditPermit(tx, approvedWriter, receiptAddress, evidenceHash);
    if (id === undefined) return undefined;
    return previous(tx, id);
  }, claim || withOutcomes ? { requireCommitAcknowledgement: true } : undefined);
}

/** Retain a positive observation from the original receiver independently of its backups. */
export async function confirmSourceSuccessorCredit(
  db: Database,
  config: SuccessorReceiptRehearsal,
  writer: SuccessorWriter,
  receiptAddress: string,
  evidenceHash: string,
  permitId: string,
  attemptId: string,
  receiverEvidenceHash: string,
): Promise<void> {
  const binding = bindingFor(db, config);
  if (!db.migrationVersions.includes(25))
    throw new Error("Recording a receiving credit requires source rehearsal schema version 25.");
  return recordSourceSuccessorCreditOutcome(db, binding, { ...writer }, receiptAddress, evidenceHash,
    permitId, attemptId, receiverEvidenceHash);
}

async function recordSourceSuccessorCreditOutcome(
  db: Database,
  binding: Binding,
  writer: SuccessorWriter,
  receiptAddress: string,
  evidenceHash: string,
  permitId: string,
  attemptId: string,
  receiverEvidenceHash?: string,
): Promise<void> {
  return db.atomic(async (tx) => {
    if ((await assertPinned(tx, db, binding)) !== writer.ledgerId)
      throw new Error("The source migration is pinned to a different receiving ledger.");
    const id = await readSuccessorCreditPermit(tx, writer, receiptAddress, evidenceHash);
    if (id !== permitId)
      throw new Error(receiverEvidenceHash === undefined
        ? "The receiving rollback does not match the recorded credit permit."
        : "The receiving credit does not match the recorded credit permit.");
    if (receiverEvidenceHash !== undefined)
      await recordSuccessorCreditOutcome(tx, permitId, attemptId, receiverEvidenceHash);
    else await recordSuccessorCreditRollback(tx, permitId, attemptId, db.migrationVersions.includes(25));
  }, { requireCommitAcknowledgement: true });
}

async function observeReviewedReceiver(
  db: Database,
  binding: Binding,
  plan: Plan,
  successorDb?: Database,
  mintObservation?: MigrationMintObservation,
): Promise<SuccessorWriter> {
  if (!successorDb)
    throw new Error("Connect the reviewed receiving writer before starting or staging a source migration.");
  if (db.migrationVersions.includes(25) !== successorDb.migrationVersions.includes(26))
    throw new Error("Source and successor rehearsal schemas must both use credit evidence.");
  const { asset, amount } = plan.command;
  const registeredDecimals = await db.atomic(async (tx) => {
    await assertPinned(tx, db, binding);
    const { rows: [row] } = await tx.query<{ decimals: number }>(
      "SELECT decimals FROM assets WHERE mint=$1", [asset],
    );
    if (!row || (asset === SOL_ASSET && row.decimals !== 9))
      throw new Error("The source migration asset is not registered with its expected precision.");
    return row.decimals;
  });
  const decimals = await readFinalizedMigrationMintDecimals(plan.deployment.genesisHash, asset, mintObservation);
  if (registeredDecimals !== decimals)
    throw new Error("The source migration asset decimals do not match the finalized mint.");
  const writer = await readSuccessorMigrationReadiness(successorDb, plan.deployment, {
    asset, amount, decimals, recipient: plan.target.policy,
  });
  await db.atomic(async (tx) => {
    if ((await assertPinned(tx, db, binding)) !== writer.ledgerId)
      throw new Error("The source migration is pinned to a different receiving ledger.");
    await assertSuccessorWriter(tx, writer);
  });
  return writer;
}

/** Check the reviewed writer immediately before authorizing a new migration proof or relaying signed bytes. */
export async function checkSourceMigrationReceivingReadiness(
  db: Database,
  successorDb: Database,
  config: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
  mintObservation?: MigrationMintObservation,
): Promise<SuccessorWriter> {
  const binding = bindingFor(db, config);
  if (!db.migrationVersions.includes(19))
    throw new Error("Receiving writer readiness requires source rehearsal schema version 19.");
  return observeReviewedReceiver(db, binding, migrationPlan(binding, command, target), successorDb, mintObservation);
}

/** Bind a fenced rehearsal hold to the current owner proof and the exact message and instruction under review. */
export async function prepareReviewedMigrationAdmission(
  db: Database,
  successorDb: Database,
  config: SuccessorReceiptRehearsal,
  rpc: ExpiryConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  review: MigrationSigningReview,
) {
  const binding = bindingFor(db, config);
  if (!db.migrationVersions.includes(19))
    throw new Error("Migration signing admission requires a fenced source rehearsal ledger.");
  const plan = migrationPlan(binding, command, target);
  const reviewed = structuredClone(review);
  const minContextSlot = reviewed.minContextSlot ?? 0;
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum migration signing slot.");
  const pendingBaseline = async (tx: Tx) => {
    await lockAsset(tx, plan.command.asset);
    return requirePendingHold(await requireHold(tx, db, binding, plan), plan);
  };
  const baseline = await db.atomic(pendingBaseline);
  const observation = await observeMigrationSigningAdmission(
    rpc, plan.deployment, plan.command, plan.target, reviewed,
    Math.max(baseline.finalizedSlot, minContextSlot),
  );
  const writer = await observeReviewedReceiver(db, binding, plan, successorDb, {
    primary: rpc, minContextSlot: observation.finalizedSlot,
  });
  await db.atomic(async (tx) => {
    await pendingBaseline(tx);
    await assertSuccessorWriter(tx, writer);
  });
  const reference = digest([
    "qubit-rehearsal-migration-signing-admission-v1", plan.hash, plan.receiptAddress, writer.ledgerId,
    writer.fingerprint, observation.finalizedSlot, observation.operatorEpoch,
    observation.message.toString("base64"), observation.instructionHash,
  ]);
  return { ...observation, reference, writer, receiptAddress: plan.receiptAddress };
}

/** Record the exact signed relay before making the reviewed operator proof public. */
export async function recordSourceMigrationSigningAdmission(
  db: Database,
  successorDb: Database,
  config: SuccessorReceiptRehearsal,
  rpc: ExpiryConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  review: MigrationSigningReview,
  signedTransaction: Uint8Array,
) {
  const binding = bindingFor(db, config);
  if (!db.migrationVersions.includes(24))
    throw new Error("Durable signing admission requires source rehearsal schema version 24.");
  const plan = migrationPlan(binding, command, target);
  const bytes = Uint8Array.from(signedTransaction);
  const admission = await prepareReviewedMigrationAdmission(
    db, successorDb, plan.deployment, rpc, plan.command, plan.target, review,
  );
  const { signature, wireHash } = verifyAdmittedMigrationTransaction(bytes, admission.instruction);
  const matching = [
    plan.receiptAddress, signature, wireHash, plan.hash, admission.writer.fingerprint,
    digest(["qubit-rehearsal-migration-signing-message-v1", admission.message.toString("base64")]),
    admission.instructionHash, admission.ownerProof, admission.operatorProof, admission.operatorEpoch,
  ];
  return db.atomic(async (tx) => {
    await lockAsset(tx, plan.command.asset);
    requirePendingHold(await requireHold(tx, db, binding, plan), plan);
    await assertSuccessorWriter(tx, admission.writer);
    await requireDurableSuccessorCommit(tx);
    await tx.query(
      `INSERT INTO source_migration_signing_admissions
        (receipt_address,signature,wire_hash,plan_hash,writer_fingerprint,message_hash,instruction_hash,
          owner_proof,operator_proof,operator_epoch,reference,finalized_slot)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (receipt_address,signature) DO NOTHING`,
      [...matching, admission.reference, admission.finalizedSlot],
    );
    const { rows: [record] } = await tx.query<{ reference: string; finalized_slot: string }>(
      `SELECT reference,finalized_slot FROM source_migration_signing_admissions
        WHERE receipt_address=$1 AND signature=$2 AND wire_hash=$3 AND plan_hash=$4 AND writer_fingerprint=$5
          AND message_hash=$6 AND instruction_hash=$7 AND owner_proof=$8 AND operator_proof=$9 AND operator_epoch=$10`,
      matching,
    );
    if (!record) throw new Error("The signed migration differs from its durable admission.");
    const finalizedSlot = Number(record.finalized_slot);
    if (!Number.isSafeInteger(finalizedSlot) || finalizedSlot < 0)
      throw new Error("The durable migration admission has an invalid finalized slot.");
    return {
      receiptAddress: plan.receiptAddress, signature, wireHash, reference: record.reference, finalizedSlot,
      message: admission.message, operatorProof: admission.operatorProof,
    };
  }, { requireCommitAcknowledgement: true });
}

async function assertAdmittedSubmission(tx: Tx, plan: Plan, signature: string, wireHash: string): Promise<void> {
  const admitted = await tx.query(
    `SELECT 1 FROM source_migration_signing_admissions a
       JOIN source_migration_successor_writer w ON w.singleton AND w.fingerprint=a.writer_fingerprint
      WHERE a.receipt_address=$1 AND a.signature=$2 AND a.wire_hash=$3 AND a.plan_hash=$4`,
    [plan.receiptAddress, signature, wireHash, plan.hash],
  );
  if (!admitted.rowCount) throw new Error("Record the exact durable signing admission before staging this migration.");
}

type RecordedMigrationAttempt = { signature: string; admission?: MigrationTransactionAdmission };

async function readRecordedMigrationAttempts(tx: Tx, plan: Plan, byAdmission: boolean): Promise<RecordedMigrationAttempt[]> {
  if (!byAdmission) {
    const { rows } = await tx.query<{ signature: string }>(
      `SELECT signature FROM source_migration_submission_attempts
       WHERE receipt_address=$1 ORDER BY created_at, signature`, [plan.receiptAddress],
    );
    return rows;
  }
  const { rows } = await tx.query<{
    signature: string;
    wire_hash: string;
    owner_proof: string;
    operator_proof: string;
    finalized_slot: string;
  }>(
    `SELECT a.signature,a.wire_hash,a.owner_proof,a.operator_proof,a.finalized_slot
     FROM source_migration_signing_admissions a
     JOIN source_migration_successor_writer w ON w.singleton AND w.fingerprint=a.writer_fingerprint
     LEFT JOIN source_migration_submission_attempts s USING (receipt_address,signature)
     WHERE a.receipt_address=$1 AND a.plan_hash=$2
     ORDER BY s.created_at NULLS LAST,a.finalized_slot,a.signature`,
    [plan.receiptAddress, plan.hash],
  );
  return rows.map(({ signature, wire_hash, owner_proof, operator_proof, finalized_slot }) => ({
    signature,
    admission: { wireHash: wire_hash, ownerProof: owner_proof, operatorProof: operator_proof, finalizedSlot: Number(finalized_slot) },
  }));
}

/** Reserve a reviewed plan before submitting a migration in an isolated rehearsal. */
export async function reserveSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: MigrationConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  successorDb?: Database,
): Promise<SourceMigrationHold> {
  const binding = bindingFor(db, config);
  const plan = migrationPlan(binding, command, target);
  const strict = requiresCustody(db);
  const fenced = db.migrationVersions.includes(19);
  const resume = (row: StoredHold) => {
    const hold = unexpiredHold(row);
    if (strict && hold.finalizedSlot === null) requireCustodyBaseline(row, plan);
    if (strict && hold.finalizedSlot !== null) requireCustodyResult(row, plan);
    return hold;
  };
  const previous = await db.atomic(async (tx) => {
    await assertPinned(tx, db, binding);
    return storedHold(tx, db, plan);
  });
  if (previous) return resume(previous);
  const mintObservation = fenced && plan.command.asset !== SOL_ASSET
    ? { primary: custodyRpc(connection) } : undefined;
  if (fenced) await observeReviewedReceiver(db, binding, plan, successorDb, mintObservation);

  const baseline = strict
    ? await captureMigrationCustodyBefore(custodyRpc(connection), plan.deployment, plan.command, plan.target)
    : null;
  let absentSlot = baseline?.finalizedSlot ?? -1;
  const receipt = baseline ? null : await findFinalizedMigrationReceipt({
    getGenesisHash: () => connection.getGenesisHash(),
    async getAccountInfoAndContext(key, options) {
      const result = await connection.getAccountInfoAndContext(key, options);
      absentSlot = result.context.slot;
      return result;
    },
  }, plan.source, plan.command, plan.target);
  const writer = fenced ? await observeReviewedReceiver(db, binding, plan, successorDb,
    mintObservation && { ...mintObservation, minContextSlot: absentSlot }) : undefined;

  return db.atomic(async (tx) => {
    const successorLedgerId = await assertPinned(tx, db, binding);
    const existing = await storedHold(tx, db, plan);
    if (existing) return resume(existing);
    if (receipt) throw new Error("A finalized migration already exists without a source hold.");
    if (absentSlot < 0 || absentSlot === Number.MAX_SAFE_INTEGER)
      throw new Error("Invalid finalized absence slot.");
    if (BigInt(plan.command.expiresAt) <= BigInt(Math.floor(Date.now() / 1000)))
      throw new Error("The reviewed migration has expired.");
    if (writer) {
      await assertSuccessorWriter(tx, writer);
      await requireDurableSuccessorCommit(tx);
    }

    const { policy, asset, amount } = plan.command;
    await lockAsset(tx, asset);
    const reserve = await tx.query(
      `UPDATE balances SET available=available-$3, reserved=reserved+$3
       WHERE mint=$1 AND owner=$2 AND available >= $3`, [asset, policy, amount],
    );
    if (!reserve.rowCount) throw new Fault("insufficient_funds", "Insufficient private balance.");
    const params = [plan.receiptAddress, plan.hash, policy, asset, amount, absentSlot];
    if (supportsStoredPlans(db)) {
      if (!baseline) throw new Error("A stored plan requires a verified custody baseline.");
      await tx.query(
        `INSERT INTO source_migration_holds
          (receipt_address, plan_hash, policy, asset, amount, observed_absent_slot, custody_baseline, reviewed_command, reviewed_target
           ${successorLedgerId ? ", successor_ledger_id" : ""})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9${successorLedgerId ? ", $10" : ""})`,
        [...params, baseline, plan.commandBytes, encodeMigrationTarget(plan.target),
          ...(successorLedgerId ? [successorLedgerId] : [])],
      );
    } else {
      await tx.query(
        baseline
          ? `INSERT INTO source_migration_holds (receipt_address, plan_hash, policy, asset, amount, observed_absent_slot, custody_baseline)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`
          : `INSERT INTO source_migration_holds (receipt_address, plan_hash, policy, asset, amount, observed_absent_slot)
             VALUES ($1, $2, $3, $4, $5, $6)`,
        baseline ? [...params, baseline] : params,
      );
    }
    return { receiptAddress: plan.receiptAddress, policy, asset, amount, observedAbsentSlot: absentSlot, finalizedSlot: null };
  });
}

/** Persist an exact signed attempt before any submission. Retrying the same signature is idempotent. */
export async function recordSourceMigrationSubmission(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: MigrationSubmissionRpc,
  command: QuantumCommand,
  target: MigrationTarget,
  signedTransaction: Uint8Array,
  successorDb?: Database,
): Promise<string> {
  const binding = bindingFor(db, config);
  if (!requiresSubmissionRecord(db))
    throw new Error("Recorded migration submissions require rehearsal schema version 10.");
  const plan = migrationPlan(binding, command, target);
  const fenced = db.migrationVersions.includes(19);
  const admissionRequired = db.migrationVersions.includes(24);
  const commitOptions = admissionRequired ? { requireCommitAcknowledgement: true } : undefined;
  const bytes = Uint8Array.from(signedTransaction);
  const signature = migrationSubmissionSignature(bytes);
  const wireHash = admissionRequired ? migrationSubmissionHash(bytes) : undefined;
  const existing = await db.atomic(async (tx) => {
    await lockAsset(tx, plan.command.asset);
    const baseline = requirePendingHold(await requireHold(tx, db, binding, plan), plan);
    if (wireHash) await assertAdmittedSubmission(tx, plan, signature, wireHash);
    const recorded = await tx.query(
      "SELECT 1 FROM source_migration_submission_attempts WHERE receipt_address=$1 AND signature=$2",
      [plan.receiptAddress, signature],
    );
    return { baseline, recorded: Boolean(recorded.rowCount) };
  });
  const mintObservation = { primary: connection, minContextSlot: existing.baseline.finalizedSlot };
  if (fenced) await observeReviewedReceiver(db, binding, plan, successorDb, mintObservation);
  if (existing.recorded) {
    if (fenced) await db.atomic(async (tx) => {
      await lockAsset(tx, plan.command.asset);
      requirePendingHold(await requireHold(tx, db, binding, plan), plan);
      if (wireHash) await assertAdmittedSubmission(tx, plan, signature, wireHash);
    }, commitOptions);
    return signature;
  }

  const verified = await verifyMigrationSubmission(connection, {
    deployment: plan.deployment, command: plan.command, target: plan.target,
    observedAbsentSlot: existing.baseline.finalizedSlot, signedTransaction: bytes,
  });
  if (verified !== signature) throw new Error("Verified migration submission signature changed.");
  const writer = fenced ? await observeReviewedReceiver(db, binding, plan, successorDb, mintObservation) : undefined;

  return db.atomic(async (tx) => {
    await lockAsset(tx, plan.command.asset);
    requirePendingHold(await requireHold(tx, db, binding, plan), plan);
    if (wireHash) await assertAdmittedSubmission(tx, plan, signature, wireHash);
    if (writer) {
      await assertSuccessorWriter(tx, writer);
      await requireDurableSuccessorCommit(tx);
    }
    await tx.query(
      `INSERT INTO source_migration_submission_attempts (receipt_address, signature)
       VALUES ($1, $2) ON CONFLICT (receipt_address, signature) DO NOTHING`,
      [plan.receiptAddress, signature],
    );
    return signature;
  }, commitOptions);
}

/** Debit a held amount only after independently reading the matching finalized receipt. */
export async function settleSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: MigrationConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot = 0,
  transactionSignature?: string,
  witness?: MigrationConnection,
): Promise<SourceMigrationHold | null> {
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");
  const binding = bindingFor(db, config);
  const plan = migrationPlan(binding, command, target);
  const byTransaction = requiresTransactionCustody(db);
  const bySubmission = requiresSubmissionRecord(db);
  const byAdmission = db.migrationVersions.includes(24);
  if (!byTransaction && transactionSignature !== undefined)
    throw new Error("Transaction-scoped custody requires rehearsal schema version 9.");
  const { record: previousRecord, attempts } = await db.atomic(async (tx) => {
    const record = await requireHold(tx, db, binding, plan);
    if (!bySubmission || record.finalizedSlot !== null || record.expiry) return { record, attempts: [] };
    return { record, attempts: await readRecordedMigrationAttempts(tx, plan, byAdmission) };
  });
  const previous = unexpiredHold(previousRecord);
  const strict = requiresCustody(db);
  if (strict && previous.finalizedSlot !== null)
    requireCustodyResult(previousRecord, plan, transactionSignature);
  const witnessConnection = previous.finalizedSlot === null ? independentWitness(db, connection, witness) : undefined;
  const floor = Math.max(previous.observedAbsentSlot + 1, previous.finalizedSlot ?? 0, minContextSlot);
  let transaction: MigrationTransactionCustody | null = null;
  let verifiedAdmission: MigrationTransactionAdmission | undefined;
  let corroboratedSlot: number | undefined;
  let snapshot: MigrationCustodySnapshot | undefined;
  let finalizedSlot: number | undefined;
  if (strict && previous.finalizedSlot === null) {
    const baseline = requireCustodyBaseline(previousRecord, plan);
    if (byTransaction) {
      if (!bySubmission && !transactionSignature) throw new Error("A migration transaction signature is required.");
      const candidates = bySubmission
        ? attempts.filter(({ signature }) => transactionSignature === undefined || transactionSignature === signature)
        : [{ signature: transactionSignature! }];
      if (bySubmission && transactionSignature !== undefined && candidates.length === 0)
        throw new Error("The migration transaction signature has not been recorded for this hold.");
      if (candidates.length === 0) {
        if (byAdmission) return null;
        throw new Error("Record a signed migration transaction before settlement.");
      }
      const rpc = transactionRpc(connection);
      const witnessRpc = witnessConnection && transactionRpc(witnessConnection);
      for (const { signature, admission } of candidates) {
        try {
          const input = {
            deployment: plan.deployment, command: plan.command, target: plan.target,
            signature, observedAbsentSlot: baseline.finalizedSlot, minContextSlot: floor,
            requireReceiptAfterExecution: supportsStoredPlans(db), admission,
          };
          if (witnessRpc) {
            const agreement = await corroborateMigrationTransaction(
              verifyFinalizedMigrationTransaction(rpc, input), verifyFinalizedMigrationTransaction(witnessRpc, input),
            );
            transaction = agreement?.transaction ?? null;
            corroboratedSlot = agreement?.corroboratedSlot;
          } else {
            transaction = await verifyFinalizedMigrationTransaction(rpc, input);
          }
        } catch (error) {
          if (!bySubmission || !(error instanceof FinalizedMigrationAttemptFailed)) throw error;
        }
        if (transaction) {
          verifiedAdmission = admission;
          break;
        }
      }
      finalizedSlot = transaction?.receiptSlot;
    } else {
      const proof = await verifyMigrationCustodyTransfer(
        custodyRpc(connection), plan.deployment, plan.command, plan.target, baseline, floor,
      );
      snapshot = proof?.after;
      finalizedSlot = proof?.receipt.finalizedSlot;
    }
  } else {
    const receipt = await findFinalizedMigrationReceipt(
      connection, plan.source, plan.command, plan.target, floor,
    );
    finalizedSlot = receipt?.finalizedSlot;
  }
  if (finalizedSlot === undefined) {
    if (previous.finalizedSlot !== null)
      throw new Error("A previously observed finalized migration receipt is missing.");
    return null;
  }

  const slot = finalizedSlot;
  return db.atomic(async (tx) => {
    await lockAsset(tx, plan.command.asset);
    const record = await requireHold(tx, db, binding, plan);
    const hold = unexpiredHold(record);
    if (hold.finalizedSlot !== null) {
      if (strict) requireCustodyResult(record, plan, byAdmission ? transaction?.signature ?? transactionSignature : transactionSignature);
      return hold;
    }
    if (db.migrationVersions.includes(19)) await requireDurableSuccessorCommit(tx);
    if (byAdmission) {
      if (!transaction || !verifiedAdmission || corroboratedSlot === undefined)
        throw new Error("Source settlement requires corroborated evidence for an admitted transaction.");
      await assertAdmittedSubmission(tx, plan, transaction.signature, verifiedAdmission.wireHash);
      await tx.query(
        `INSERT INTO source_migration_submission_attempts (receipt_address, signature)
         VALUES ($1, $2) ON CONFLICT (receipt_address, signature) DO NOTHING`,
        [plan.receiptAddress, transaction.signature],
      );
    }
    const { asset, policy, amount } = hold;
    const backing = await tx.query(
      "UPDATE assets SET backing=backing-$2 WHERE mint=$1 AND backing >= $2", [asset, amount],
    );
    if (!backing.rowCount) throw new Error("Source migration backing invariant violated.");
    const reserved = await tx.query(
      "UPDATE balances SET reserved=reserved-$3 WHERE mint=$1 AND owner=$2 AND reserved >= $3",
      [asset, policy, amount],
    );
    if (!reserved.rowCount) throw new Error("Source migration reservation invariant violated.");
    if (transaction) {
      await tx.query(
        corroboratedSlot === undefined
          ? `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, transaction_custody)
             VALUES ($1, $2, 'debited', $3)`
          : `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, transaction_custody, corroborated_slot)
             VALUES ($1, $2, 'debited', $3, $4)`,
        corroboratedSlot === undefined
          ? [hold.receiptAddress, slot, transaction]
          : [hold.receiptAddress, slot, transaction, corroboratedSlot],
      );
    } else if (snapshot) {
      await tx.query(
        `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, custody_result)
         VALUES ($1, $2, 'debited', $3)`, [hold.receiptAddress, slot, snapshot],
      );
    } else {
      const outcome = supportsExpiry(db)
        ? `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome) VALUES ($1, $2, 'debited')`
        : "INSERT INTO source_migration_debits (receipt_address, finalized_slot) VALUES ($1, $2)";
      await tx.query(outcome, [hold.receiptAddress, slot]);
    }
    return { ...hold, finalizedSlot: slot };
  }, byAdmission ? { requireCommitAcknowledgement: true } : undefined);
}

/** Read the immutable debit for the exact approved plan in a pinned rehearsal ledger. */
export async function readSettledSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
): Promise<SettledSourceMigration | null> {
  return (await readSettledSourceMigrationEvidence(db, config, command, target))?.debit ?? null;
}

/** Read the committed debit and its optional second observation in one ledger snapshot. */
export async function readSettledSourceMigrationEvidence(
  db: Database,
  config: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
): Promise<SettledSourceMigrationEvidence | null> {
  const binding = bindingFor(db, config);
  const plan = migrationPlan(binding, command, target);
  return db.atomic(async (tx) => {
    const successorLedgerId = await assertPinned(tx, db, binding);
    const record = await storedHold(tx, db, plan);
    return record && debitEvidence(tx, db, plan, record, successorLedgerId);
  });
}

async function debitEvidence(
  tx: Tx, db: Database, plan: Plan, record: StoredHold,
  successorLedgerId?: string,
): Promise<SettledSourceMigrationEvidence | null> {
  const hold = unexpiredHold(record);
  if (hold.finalizedSlot === null) return null;
  if (requiresCustody(db)) requireCustodyResult(record, plan);
  if (!Number.isSafeInteger(hold.finalizedSlot) || hold.finalizedSlot <= hold.observedAbsentSlot)
    throw new Error("The stored migration debit has an invalid finalized slot.");
  let corroboratedSlot: number | null = null;
  if (db.migrationVersions.includes(12)) {
    const { rows: [outcome] } = await tx.query<{ corroborated_slot: string | null }>(
      "SELECT corroborated_slot FROM source_migration_outcomes WHERE receipt_address=$1", [hold.receiptAddress],
    );
    if (!outcome) throw new Error("The stored migration debit is missing its outcome.");
    if (outcome.corroborated_slot !== null) {
      corroboratedSlot = Number(outcome.corroborated_slot);
      if (!Number.isSafeInteger(corroboratedSlot) || corroboratedSlot < hold.finalizedSlot)
        throw new Error("The stored migration debit has an invalid corroborated slot.");
    }
  }
  return {
    debit: { ...hold, finalizedSlot: hold.finalizedSlot }, corroboratedSlot,
    ...(successorLedgerId === undefined ? {} : { successorLedgerId }),
  };
}

async function observeMigrationExpiry(
  connection: ExpiryConnection,
  plan: Plan,
  floor: number,
) {
  if ((await connection.getGenesisHash()) !== plan.source.genesisHash)
    throw new Error("Migration expiry RPC is on the wrong network.");
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [SYSVAR_CLOCK_PUBKEY, address(plan.receiptAddress)],
    { commitment: "finalized", minContextSlot: floor },
  );
  const slot = context.slot;
  if (!Number.isSafeInteger(slot) || slot < floor)
    throw new Error("Migration expiry RPC returned a stale finalized context.");
  if (!Array.isArray(value) || value.length !== 2 || value[1] === undefined)
    throw new Error("Migration expiry RPC returned incomplete evidence.");
  const [clock, receipt] = value;
  if (!isFinalizedClockAccount(clock, slot)) {
    throw new Error("Migration expiry RPC returned an invalid Clock sysvar.");
  }
  // Both migration instructions require expires_at > Clock::get()?.unix_timestamp.
  return { slot, timestamp: clock.data.readBigInt64LE(32), receiptAbsent: isMigrationReceiptAbsent(receipt) };
}

/** Release an expired rehearsal hold only when finalized Clock and receipt evidence agree. */
export async function releaseExpiredSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: ExpiryConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot = 0,
  witness?: ExpiryConnection,
): Promise<SourceMigrationExpiry | null> {
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");
  const binding = bindingFor(db, config);
  if (!supportsExpiry(db)) throw new Error("Source migration expiry requires rehearsal schema version 7.");
  const plan = migrationPlan(binding, command, target);
  const previous = await db.atomic((tx) => requireHold(tx, db, binding, plan));
  if (previous.finalizedSlot !== null) throw new SourceMigrationDebited("The source migration has already been debited.");
  const witnessConnection = independentWitness(db, connection, witness);
  const floor = Math.max(minContextSlot, previous.observedAbsentSlot + 1, previous.expiry?.finalizedSlot ?? 0);
  const [first, second] = witnessConnection
    ? await Promise.all([observeMigrationExpiry(connection, plan, floor), observeMigrationExpiry(witnessConnection, plan, floor)])
    : [await observeMigrationExpiry(connection, plan, floor), undefined] as const;
  if (!first.receiptAbsent || (second && !second.receiptAbsent))
    throw new SourceMigrationReceiptPresent("An outbound account exists for this migration. Reconcile the receipt before releasing funds.");
  const earlier = second && second.slot < first.slot ? second : first;
  const later = second && (earlier === first ? second : first);
  if (later && (later.timestamp < earlier.timestamp ||
      (later.slot === earlier.slot && later.timestamp !== earlier.timestamp)))
    throw new Error("The finalized Clock observations disagree.");
  const { slot, timestamp } = earlier;
  if (previous.expiry) assertExpiryObservation(previous.expiry, slot, timestamp);
  if (timestamp < BigInt(plan.command.expiresAt)) return null;

  return db.atomic(async (tx) => {
    await lockAsset(tx, plan.command.asset);
    const hold = await requireHold(tx, db, binding, plan);
    if (hold.finalizedSlot !== null) throw new SourceMigrationDebited("The source migration has already been debited.");
    if (hold.expiry) {
      assertExpiryObservation(hold.expiry, slot, timestamp);
      return hold.expiry;
    }
    if (db.migrationVersions.includes(19)) await requireDurableSuccessorCommit(tx);
    const { asset, policy, amount } = hold;
    const restored = await tx.query(
      `UPDATE balances SET reserved=reserved-$3, available=available+$3
       WHERE mint=$1 AND owner=$2 AND reserved >= $3`, [asset, policy, amount],
    );
    if (!restored.rowCount) throw new Error("Source migration reservation invariant violated.");
    const expiry = { receiptAddress: hold.receiptAddress, finalizedSlot: slot, clockUnixTimestamp: timestamp.toString() };
    await tx.query(
      later
        ? `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, clock_unix_timestamp,
                                                  corroborated_slot, corroborated_clock_unix_timestamp)
           VALUES ($1, $2, 'expired', $3, $4, $5)`
        : `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, clock_unix_timestamp)
           VALUES ($1, $2, 'expired', $3)`,
      later
        ? [expiry.receiptAddress, expiry.finalizedSlot, expiry.clockUnixTimestamp, later.slot, later.timestamp.toString()]
        : [expiry.receiptAddress, expiry.finalizedSlot, expiry.clockUnixTimestamp],
    );
    return expiry;
  });
}

async function recordedResolution(
  tx: Tx,
  record: StoredHold,
  plan: Plan,
  receiptPresent = false,
): Promise<ResumedSourceMigration> {
  if (record.expiry) {
    const expiry = record.expiry;
    requireCustodyBaseline(record, plan);
    if (!Number.isSafeInteger(expiry.finalizedSlot) || expiry.finalizedSlot <= record.observedAbsentSlot ||
        BigInt(expiry.clockUnixTimestamp) < BigInt(plan.command.expiresAt))
      throw new Error("The stored migration expiry has invalid finalized evidence.");
    return { state: "expired", expiry };
  }
  const hold = unexpiredHold(record);
  if (hold.finalizedSlot === null) {
    requireCustodyBaseline(record, plan);
    if (receiptPresent) return { state: "reserved", hold, reason: "receipt_needs_verification" };
    const attempt = await tx.query(
      "SELECT 1 FROM source_migration_submission_attempts WHERE receipt_address=$1 LIMIT 1", [plan.receiptAddress],
    );
    const reason = attempt.rowCount ? "awaiting_finality" : "awaiting_submission";
    return { state: "reserved", hold, reason };
  }
  requireCustodyResult(record, plan);
  return { state: "debited", hold: { ...hold, finalizedSlot: hold.finalizedSlot } };
}

async function loadStoredPlan(
  tx: Tx,
  db: Database,
  receiptAddress: string,
): Promise<{ plan: Plan; binding: Binding; hold: StoredHold; successorLedgerId?: string } | null> {
  await assertIsolated(tx, db);
  const { rows: [row] } = await tx.query<{
    reviewed_command: Buffer | null;
    reviewed_target: Buffer | null;
    genesis_hash: string | null;
    source_program_id: string;
    source_config_id: string;
    successor_program_id: string;
    successor_config_id: string;
  }>(
    `SELECT h.reviewed_command, h.reviewed_target, b.genesis_hash, b.source_program_id,
            b.source_config_id, b.successor_program_id, b.successor_config_id
     FROM source_migration_holds h LEFT JOIN source_migration_binding b ON b.singleton
     WHERE h.receipt_address=$1`,
    [receiptAddress],
  );
  if (!row) return null;
  if (!row.genesis_hash) throw new Error("The rehearsal ledger has no pinned migration deployment.");
  if (!row.reviewed_command || !row.reviewed_target)
    throw new Error("This legacy hold requires its original reviewed plan.");
  const binding = bindingFor(db, {
    mode: "rehearsal", genesisHash: row.genesis_hash,
    sourceProgramId: row.source_program_id, sourceConfigId: row.source_config_id,
    successorProgramId: row.successor_program_id, successorConfigId: row.successor_config_id,
  });
  const plan = migrationPlan(binding, decodeCommand(row.reviewed_command), decodeMigrationTarget(row.reviewed_target));
  if (plan.receiptAddress !== receiptAddress)
    throw new Error("The stored plan does not match this migration receipt address.");
  const successorLedgerId = await assertPinned(tx, db, binding);
  const hold = await storedHold(tx, db, plan);
  if (!hold) throw new Error("A source hold is required before migration resolution.");
  return { plan, binding, hold, successorLedgerId };
}

type SourceMigrationHandoff =
  | { state: "reserved" }
  | { state: "expired" }
  | {
    state: "debited";
    deployment: SuccessorReceiptRehearsal;
    command: QuantumCommand;
    target: MigrationTarget;
    evidence: SettledSourceMigrationEvidence;
  };

/** Read the reviewed plan and source outcome without submitting or resolving a hold. */
export async function readSourceMigrationHandoff(db: Database, receiptAddress: string): Promise<SourceMigrationHandoff | null> {
  requireRehearsalSchema(db);
  if (!db.migrationVersions.includes(12))
    throw new Error("Resuming successor credit requires source rehearsal schema version 12.");
  address(receiptAddress);
  return db.atomic(async (tx) => {
    const loaded = await loadStoredPlan(tx, db, receiptAddress);
    if (!loaded) return null;
    const { plan, hold, successorLedgerId } = loaded;
    if (hold.expiry) {
      await recordedResolution(tx, hold, plan);
      return { state: "expired" };
    }
    if (hold.finalizedSlot === null) {
      requireCustodyBaseline(hold, plan);
      return { state: "reserved" };
    }
    const evidence = await debitEvidence(tx, db, plan, hold, successorLedgerId);
    if (!evidence) throw new Error("The source migration has no committed debit.");
    return { state: "debited", deployment: plan.deployment, command: plan.command, target: plan.target, evidence };
  });
}

/** Reconcile an isolated source hold from the stored plan and recorded attempts. */
export async function resumeSourceMigration(
  db: Database,
  connection: MigrationConnection & ExpiryConnection,
  receiptAddress: string,
  minContextSlot = 0,
  witness?: MigrationConnection & ExpiryConnection,
): Promise<ResumedSourceMigration | null> {
  requireRehearsalSchema(db);
  if (!supportsStoredPlans(db)) throw new Error("Resuming by receipt requires rehearsal schema version 11.");
  address(receiptAddress);
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");

  const loaded = await db.atomic(async (tx) => {
    const row = await loadStoredPlan(tx, db, receiptAddress);
    if (!row) return null;
    return { ...row, initial: await recordedResolution(tx, row.hold, row.plan) };
  });
  if (!loaded || loaded.initial.state !== "reserved") return loaded?.initial ?? null;

  const { plan, binding } = loaded;
  const refresh = (receiptPresent = false) => db.atomic(async (tx) =>
    recordedResolution(tx, await requireHold(tx, db, binding, plan), plan, receiptPresent),
  );
  const settle = async (): Promise<ResumedSourceMigration | null> => {
    try {
      const debit = await settleSourceMigration(db, plan.deployment, connection, plan.command, plan.target, minContextSlot, undefined, witness);
      if (debit) return refresh();
    } catch (error) {
      if (error instanceof SourceMigrationExpired) return refresh();
      throw error;
    }
    return null;
  };
  const staged = loaded.initial.reason === "awaiting_finality";
  if (staged) {
    const result = await settle();
    if (result) return result;
  }
  try {
    const expiry = await releaseExpiredSourceMigration(db, plan.deployment, connection, plan.command, plan.target, minContextSlot, witness);
    return expiry ? { state: "expired", expiry } : refresh();
  } catch (error) {
    if (error instanceof SourceMigrationDebited) return refresh();
    if (error instanceof SourceMigrationReceiptPresent) {
      // Check unstaged admissions once the retained receipt shows there is evidence to recover.
      if (!staged && db.migrationVersions.includes(24)) {
        const result = await settle();
        if (result) return result;
      }
      return refresh(true);
    }
    throw error;
  }
}
