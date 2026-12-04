import { isDeepStrictEqual } from "node:util";
import { PublicKey, type Connection } from "@solana/web3.js";
import { type Database, type Tx } from "../database.js";
import { digest } from "../domain.js";
import { Ledger } from "../ledger.js";
import { assertSolanaGenesis } from "../network.js";
import { requireIndependentMigrationWitness } from "./migration-corroboration.js";
import { findFinalizedMigrationReceipt, type VerifiedMigrationReceipt } from "./migration-receipt.js";
import {
  observeReviewedSuccessor, type BindingRpc, type CompatibleSuccessorReview, type RehearsalSuite,
  type SlhOperatorRotationContinuation, type SlhRecoveryContinuation,
} from "./migration-successor-observation.js";
import { migrationTargetHash, type MigrationTarget } from "./migration.js";
import { type QuantumCommand } from "./messages.js";
import {
  readSettledSourceMigrationEvidence, readSourceMigrationHandoff, sourceSuccessorCreditPermit,
  type SettledSourceMigrationEvidence,
} from "./source-migration-rehearsal.js";
import {
  readSuccessorWriter, requireDurableSuccessorCommit, type SuccessorWriter,
} from "./successor-writer-authority.js";

export type SuccessorReceiptRehearsal = {
  mode: "rehearsal";
  genesisHash: string;
  sourceProgramId: string;
  sourceConfigId: string;
  successorProgramId: string;
  successorConfigId: string;
};

export type SuccessorReceiptCredit = {
  operationId: string;
  receiptAddress: string;
  successorPolicy: string;
  asset: string;
  amount: string;
  finalizedSlot: number;
};

export type SuccessorCreditReview =
  | { suite: 1; review: CompatibleSuccessorReview }
  | {
    suite: 2;
    review: CompatibleSuccessorReview;
    continuation?:
      | { kind: "recovery"; recovery: SlhRecoveryContinuation }
      | { kind: "rotation"; rotation: SlhOperatorRotationContinuation };
  };

type ReviewedCreditPlan = {
  deployment: SuccessorReceiptRehearsal;
  command: QuantumCommand;
  target: MigrationTarget;
  review: CompatibleSuccessorReview;
  continuation?: SlhRecoveryContinuation;
  rotation?: Omit<SlhOperatorRotationContinuation, "recovery">;
};

type ResumedSuccessorCredit =
  | { state: "not_found" | "awaiting_source" | "source_expired" | "awaiting_successor" }
  | { state: "credited"; credit: SuccessorReceiptCredit };

const REHEARSAL_SCHEMA = /^qubit_successor_rehearsal_[a-z0-9_]{1,31}$/;
export const SUCCESSOR_CORROBORATION_VERSIONS = [1, 2, 5, 13] as const;
export const SUCCESSOR_PINNED_LEDGER_VERSIONS = [...SUCCESSOR_CORROBORATION_VERSIONS, 15] as const;
export const SUCCESSOR_FENCED_WRITER_VERSIONS = [...SUCCESSOR_PINNED_LEDGER_VERSIONS, 20] as const;

function canonicalAddress(value: unknown): string {
  if (typeof value !== "string" || new PublicKey(value).toBase58() !== value)
    throw new Error("Noncanonical rehearsal address.");
  return value;
}

function rehearsalBinding(
  db: Database,
  config: SuccessorReceiptRehearsal,
): [string, string, string, string, string] {
  if (config.mode !== "rehearsal" || !REHEARSAL_SCHEMA.test(db.schema) ||
      !["1,2,5", SUCCESSOR_CORROBORATION_VERSIONS.join(","), SUCCESSOR_PINNED_LEDGER_VERSIONS.join(","),
        SUCCESSOR_FENCED_WRITER_VERSIONS.join(",")].includes(db.migrationVersions.join(","))) {
    throw new Error("Successor receipt credit requires a dedicated rehearsal ledger.");
  }
  assertSolanaGenesis("localnet", config.genesisHash);
  if (config.sourceProgramId === config.successorProgramId)
    throw new Error("Successor program must differ from the source program.");
  return [
    config.genesisHash,
    canonicalAddress(config.sourceProgramId),
    canonicalAddress(config.sourceConfigId),
    canonicalAddress(config.successorProgramId),
    canonicalAddress(config.successorConfigId),
  ];
}

async function assertIsolated(tx: Tx, db: Database) {
  const state = await tx.query(
    `SELECT mode, current_schemas(false) = ARRAY[$1]::name[] AS exact_scope,
            (SELECT string_agg(version::text, ',' ORDER BY version) FROM schema_migrations) AS versions
     FROM deployment_state WHERE singleton FOR UPDATE`, [db.schema],
  );
  if (state.rows[0]?.mode !== "isolated" || !state.rows[0].exact_scope)
    throw new Error("Successor receipt credit requires an isolated ledger.");
  if (state.rows[0].versions !== db.migrationVersions.join(","))
    throw new Error("Successor rehearsal schema versions do not match the database.");
}

async function assertPinned(tx: Tx, expected: ReturnType<typeof rehearsalBinding>) {
  const { rows } = await tx.query(
    `SELECT genesis_hash, source_program_id, source_config_id,
            successor_program_id, successor_config_id
     FROM successor_rehearsal_binding WHERE singleton FOR UPDATE`,
  );
  const actual = rows[0];
  const [genesis, sourceProgram, sourceConfig, successorProgram, successorConfig] = expected;
  if (
    !actual ||
    actual.genesis_hash !== genesis ||
    actual.source_program_id !== sourceProgram ||
    actual.source_config_id !== sourceConfig ||
    actual.successor_program_id !== successorProgram ||
    actual.successor_config_id !== successorConfig
  )
    throw new Error("The ledger is not pinned to this source and successor.");
}

async function storedReceivingLedgerId(tx: Tx): Promise<string> {
  const { rows: [identity] } = await tx.query<{ ledger_id: string }>(
    "SELECT ledger_id FROM successor_migration_ledger_identity WHERE singleton AND schema_name = current_schema()",
  );
  if (!identity) throw new Error("The receiving ledger has no identity for this schema.");
  return identity.ledger_id;
}

async function assertReceivingLedger(tx: Tx, expectedId?: string): Promise<void> {
  if (expectedId !== undefined && (await storedReceivingLedgerId(tx)) !== expectedId)
    throw new Error("The source migration is pinned to a different receiving ledger.");
}

function requireMatchingLedgerPair(sourceDb: Database, successorDb: Database): void {
  if (sourceDb.migrationVersions.includes(14) !== successorDb.migrationVersions.includes(15))
    throw new Error("Source and successor rehearsal schemas must both use receiving-ledger pinning.");
  if (sourceDb.migrationVersions.includes(19) !== successorDb.migrationVersions.includes(20))
    throw new Error("Source and successor rehearsal schemas must both use receiving-writer fencing.");
}

/**
 * Bind a dedicated local schema once. Callers explicitly apply the rehearsal
 * migrations and register isolated ledger assets before testing an import.
 */
export async function pinSuccessorReceiptRehearsal(
  db: Database,
  config: SuccessorReceiptRehearsal,
): Promise<void> {
  const binding = rehearsalBinding(db, config);
  await db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await tx.query(
      `INSERT INTO successor_rehearsal_binding
         (genesis_hash,source_program_id,source_config_id,successor_program_id,successor_config_id)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (singleton) DO NOTHING`,
      binding,
    );
    await assertPinned(tx, binding);
  });
}

/** Read the identity of the isolated, reviewed receiving ledger before pinning its source. */
export async function readSuccessorMigrationLedgerId(
  db: Database, config: SuccessorReceiptRehearsal,
): Promise<string> {
  const binding = rehearsalBinding(db, config);
  if (!db.migrationVersions.includes(15))
    throw new Error("Reading a receiving ledger identity requires successor rehearsal schema version 15.");
  return db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await assertPinned(tx, binding);
    return storedReceivingLedgerId(tx);
  });
}

/** Record the reviewed receiver's database identity outside that receiver's backups. */
export async function readSuccessorMigrationWriter(
  db: Database, config: SuccessorReceiptRehearsal,
): Promise<SuccessorWriter> {
  const binding = rehearsalBinding(db, config);
  if (!db.migrationVersions.includes(20))
    throw new Error("Reading a receiving writer requires successor rehearsal schema version 20.");
  return db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await assertPinned(tx, binding);
    return readSuccessorWriter(tx, await storedReceivingLedgerId(tx));
  });
}

/**
 * Legacy receipt-only accounting fixture. Version 13 requires reviewed credit.
 */
export async function creditSuccessorReceipt(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot?: number,
): Promise<SuccessorReceiptCredit | null> {
  const binding = rehearsalBinding(db, config);
  if (db.migrationVersions.includes(13))
    throw new Error("Use reviewed corroborated credit for successor rehearsal schema version 13.");
  const [genesisHash, sourceProgramId, sourceConfigId, successorProgramId, successorConfigId] = binding;
  const pinnedTarget = structuredClone(target);
  if (pinnedTarget.program !== successorProgramId || pinnedTarget.config !== successorConfigId)
    throw new Error("The reviewed target does not belong to the pinned successor.");

  const receipt = await findFinalizedMigrationReceipt(
    connection,
    { genesisHash, programId: sourceProgramId, configId: sourceConfigId },
    structuredClone(command),
    pinnedTarget,
    minContextSlot,
  );
  if (!receipt) return null;
  return persistCredit(db, binding, prepareCredit(receipt, pinnedTarget.policy), receipt.finalizedSlot);
}

function prepareCredit(receipt: Omit<VerifiedMigrationReceipt, "finalizedSlot">, successorPolicy: string) {
  const receiptIdentity = [receipt.genesisHash, receipt.sourceProgramId, receipt.address];
  const operationId = `migration:${digest(receiptIdentity)}`;
  const evidenceHash = digest([
    ...receiptIdentity,
    receipt.sourceConfigId,
    receipt.policy,
    receipt.asset,
    receipt.amount,
    receipt.targetHash,
  ]);
  return { receipt, receiptIdentity, operationId, evidenceHash, successorPolicy: canonicalAddress(successorPolicy) };
}

type CreditPlan = ReturnType<typeof prepareCredit>;

async function readCredit(tx: Tx, credit: CreditPlan, permitId?: string): Promise<SuccessorReceiptCredit | null> {
  const { receipt, receiptIdentity, operationId, evidenceHash, successorPolicy } = credit;
  const { rows: [row] } = await tx.query(
    `SELECT evidence_hash, finalized_slot, operation_id${permitId ? ", source_writer_claim_id" : ""}
     FROM successor_receipt_credits
     WHERE genesis_hash=$1 AND source_program_id=$2 AND receipt_address=$3`,
    receiptIdentity,
  );
  if (!row) return null;
  if (row.evidence_hash !== evidenceHash || row.operation_id !== operationId)
    throw new Error("The migration receipt was already used with different evidence.");
  if (permitId !== undefined && row.source_writer_claim_id !== permitId)
    throw new Error("The recorded successor credit has a different source authorization.");
  const finalizedSlot = Number(row.finalized_slot);
  if (!Number.isSafeInteger(finalizedSlot) || finalizedSlot < 0)
    throw new Error("The successor credit has an invalid finalized slot.");
  return { operationId, receiptAddress: receipt.address, successorPolicy, asset: receipt.asset, amount: receipt.amount, finalizedSlot };
}

async function assertLocalWriter(tx: Tx, writer: SuccessorWriter): Promise<void> {
  const actual = await readSuccessorWriter(tx, writer.ledgerId);
  if (!isDeepStrictEqual(actual, writer))
    throw new Error("The source migration is pinned to a different receiving writer.");
}

async function persistCredit(
  db: Database,
  binding: ReturnType<typeof rehearsalBinding>,
  credit: CreditPlan,
  slot: number,
  corroboration?: {
    sourceDebitSlot: number; corroboratedSlot: number; bindingEvidenceHash: string; successorLedgerId?: string;
    writerAuthorization?: { writer: SuccessorWriter; permitId: string };
  },
): Promise<SuccessorReceiptCredit> {
  const { receipt, receiptIdentity, operationId, evidenceHash, successorPolicy } = credit;
  const ledger = new Ledger(db, binding[4], canonicalAddress);
  const successorLedgerId = corroboration?.successorLedgerId;
  const authorization = corroboration?.writerAuthorization;
  if (db.migrationVersions.includes(20) !== (authorization !== undefined))
    throw new Error("A source credit authorization is required for successor rehearsal schema version 20.");
  return db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await assertPinned(tx, binding);
    await assertReceivingLedger(tx, successorLedgerId);
    if (authorization) {
      await assertLocalWriter(tx, authorization.writer);
      await requireDurableSuccessorCommit(tx);
    }
    // Claim first so concurrent observations compete on the stable receipt
    // identity. The deferred FK and DB transaction tie the claim to credit.
    const claim = await tx.query(
      `INSERT INTO successor_receipt_credits
         (genesis_hash,source_program_id,receipt_address,evidence_hash,target_hash,finalized_slot,operation_id
          ${corroboration ? ",source_debit_slot,corroborated_slot,binding_evidence_hash" : ""}
          ${successorLedgerId ? ",successor_ledger_id" : ""}
          ${authorization ? ",source_writer_claim_id" : ""})
       VALUES($1,$2,$3,$4,$5,$6,$7${corroboration ? ",$8,$9,$10" : ""}${successorLedgerId ? ",$11" : ""}${authorization ? ",$12" : ""})
       ON CONFLICT (genesis_hash,source_program_id,receipt_address) DO NOTHING
       RETURNING finalized_slot`,
      [
        ...receiptIdentity, evidenceHash, receipt.targetHash, slot, operationId,
        ...(corroboration ? [corroboration.sourceDebitSlot, corroboration.corroboratedSlot, corroboration.bindingEvidenceHash] : []),
        ...(successorLedgerId ? [successorLedgerId] : []),
        ...(authorization ? [authorization.permitId] : []),
      ],
    );
    if (claim.rowCount) {
      const existing = await tx.query("SELECT id FROM operations WHERE id=$1", [operationId]);
      if (existing.rowCount)
        throw new Error("An existing operation has no matching receipt claim.");
      await ledger.deposit({
        id: operationId,
        owner: successorPolicy,
        recipient: successorPolicy,
        mint: receipt.asset,
        amount: receipt.amount,
      }, operationId, tx);
    }
    const existing = await readCredit(tx, credit, authorization?.permitId);
    if (!existing) throw new Error("The successor receipt claim is missing.");
    return existing;
  });
}

/** Require a committed source debit and verified successor state before ledger credit. */
export async function creditReviewedSuccessor(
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
  witness?: BindingRpc,
): Promise<SuccessorReceiptCredit | null> {
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");
  requireMatchingLedgerPair(sourceDb, successorDb);
  const pinned = structuredClone({ deployment, command, target, review, continuation, rotation });
  const source = await readSettledSourceMigrationEvidence(sourceDb, pinned.deployment, pinned.command, pinned.target);
  if (!source) throw new Error("The source migration debit must be committed before successor credit.");
  return creditCommittedSuccessor(suite, sourceDb, successorDb, connection, pinned, source, minContextSlot, witness);
}

/** Resume an isolated successor credit using the immutable source review and debit. */
export async function resumeReviewedSuccessorByReceipt(
  sourceDb: Database,
  successorDb: Database,
  connection: BindingRpc,
  witness: BindingRpc,
  receiptAddress: string,
  reviewed: SuccessorCreditReview,
  minContextSlot = 0,
): Promise<ResumedSuccessorCredit> {
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");
  requireMatchingLedgerPair(sourceDb, successorDb);
  if (!REHEARSAL_SCHEMA.test(successorDb.schema) ||
      ![SUCCESSOR_CORROBORATION_VERSIONS.join(","), SUCCESSOR_PINNED_LEDGER_VERSIONS.join(","),
        SUCCESSOR_FENCED_WRITER_VERSIONS.join(",")]
        .includes(successorDb.migrationVersions.join(",")))
    throw new Error("Resuming successor credit requires successor rehearsal schema version 13, 15, or 20.");

  const pinned = structuredClone(reviewed);
  const handoff = await readSourceMigrationHandoff(sourceDb, receiptAddress);
  if (!handoff) return { state: "not_found" };
  if (handoff.state === "reserved") return { state: "awaiting_source" };
  if (handoff.state === "expired") return { state: "source_expired" };
  const { deployment, command, target, evidence } = handoff;
  if (target.suiteId !== pinned.suite)
    throw new Error("The successor review suite differs from the stored target.");

  const followup = pinned.suite === 2 ? pinned.continuation : undefined;
  const rotation = followup?.kind === "rotation" ? followup.rotation : undefined;
  const continuation = followup?.kind === "recovery" ? followup.recovery : rotation?.recovery;
  const credit = await creditCommittedSuccessor(
    pinned.suite, sourceDb, successorDb, connection,
    { deployment, command, target, review: pinned.review, continuation, rotation },
    evidence, minContextSlot, witness,
  );
  return credit ? { state: "credited", credit } : { state: "awaiting_successor" };
}

async function creditCommittedSuccessor(
  suite: RehearsalSuite,
  sourceDb: Database,
  successorDb: Database,
  connection: BindingRpc,
  pinned: ReviewedCreditPlan,
  source: SettledSourceMigrationEvidence,
  minContextSlot: number,
  witness?: BindingRpc,
): Promise<SuccessorReceiptCredit | null> {
  const { debit, corroboratedSlot, successorLedgerId } = source;
  if (successorDb.migrationVersions.includes(15) !== (successorLedgerId !== undefined))
    throw new Error("Source and successor rehearsal schemas must both use receiving-ledger pinning.");
  const binding = rehearsalBinding(successorDb, pinned.deployment);
  const [genesisHash, sourceProgramId, sourceConfigId] = binding;
  const strict = successorDb.migrationVersions.includes(13);
  const receiptAddress = new PublicKey(debit.receiptAddress);
  const credit = prepareCredit({
    address: debit.receiptAddress, genesisHash, sourceProgramId, sourceConfigId,
    policy: debit.policy, asset: debit.asset, amount: debit.amount,
    targetHash: migrationTargetHash(pinned.target).toString("hex"),
  }, pinned.target.policy);

  const writer = successorDb.migrationVersions.includes(20)
    ? await readSuccessorMigrationWriter(successorDb, pinned.deployment) : undefined;
  const readRecorded = (permitId?: string) => successorDb.atomic(async (tx) => {
    await assertIsolated(tx, successorDb);
    await assertPinned(tx, binding);
    await assertReceivingLedger(tx, successorLedgerId);
    if (writer) await assertLocalWriter(tx, writer);
    return readCredit(tx, credit, permitId);
  });
  const reconcileAuthorizedCredit = async (id: string) => {
    const recorded = await readRecorded(id);
    if (!recorded) throw new Error("The earlier credit authorization is unresolved. Reconcile the original receiving ledger.");
    return recorded;
  };
  if (strict) {
    if (writer) {
      const prior = await sourceSuccessorCreditPermit(
        sourceDb, pinned.deployment, writer, debit.receiptAddress, credit.evidenceHash, false,
      );
      if (prior) return reconcileAuthorizedCredit(prior.id);
    } else {
      const recorded = await readRecorded();
      if (recorded) return recorded;
    }
    if (corroboratedSlot === null) throw new Error("Successor credit requires a corroborated source debit.");
  } else if (witness || corroboratedSlot !== null) {
    throw new Error("Corroborated successor credit requires rehearsal schema version 13.");
  }

  const floor = Math.max(minContextSlot, debit.finalizedSlot, corroboratedSlot ?? 0);
  const observe = async (rpc: BindingRpc) => {
    const observation = await observeReviewedSuccessor(
      rpc, pinned.deployment, pinned.target, pinned.review, pinned.command.asset, floor, suite, receiptAddress,
      pinned.continuation, pinned.rotation,
    );
    const receipt = await findFinalizedMigrationReceipt({
      async getGenesisHash() { return genesisHash; },
      async getAccountInfoAndContext(derived) {
        if (!derived.equals(receiptAddress)) throw new Error("The source debit belongs to a different migration receipt.");
        return { context: { slot: observation.evidence.finalizedSlot }, value: observation.receipt };
      },
    }, { genesisHash, programId: sourceProgramId, configId: sourceConfigId }, pinned.command, pinned.target, floor);
    if (!receipt) return null;
    const { finalizedSlot, ...receiptEvidence } = receipt;
    return { finalizedSlot, receiptEvidence, bindingEvidenceHash: observation.bindingEvidenceHash };
  };

  if (!strict) {
    const evidence = await observe(connection);
    return evidence ? persistCredit(successorDb, binding, credit, evidence.finalizedSlot) : null;
  }
  const secondConnection = requireIndependentMigrationWitness(connection, witness);
  const [primary, secondary] = await Promise.all([observe(connection), observe(secondConnection)]);
  if (!primary && !secondary) return null;
  if (!primary || !secondary) throw new Error("The RPCs did not corroborate the successor receipt.");
  if (primary.bindingEvidenceHash !== secondary.bindingEvidenceHash ||
      !isDeepStrictEqual(primary.receiptEvidence, secondary.receiptEvidence))
    throw new Error("The RPCs disagree on finalized successor evidence.");
  const slot = Math.min(primary.finalizedSlot, secondary.finalizedSlot);
  let writerAuthorization: { writer: SuccessorWriter; permitId: string } | undefined;
  if (writer) {
    const permit = await sourceSuccessorCreditPermit(
      sourceDb, pinned.deployment, writer, debit.receiptAddress, credit.evidenceHash, true,
    );
    if (!permit) throw new Error("The source credit authorization was not confirmed.");
    if (!permit.created) return reconcileAuthorizedCredit(permit.id);
    writerAuthorization = { writer, permitId: permit.id };
  }
  return persistCredit(successorDb, binding, credit, slot, {
    sourceDebitSlot: corroboratedSlot!,
    corroboratedSlot: Math.max(primary.finalizedSlot, secondary.finalizedSlot),
    bindingEvidenceHash: primary.bindingEvidenceHash,
    successorLedgerId,
    writerAuthorization,
  });
}
