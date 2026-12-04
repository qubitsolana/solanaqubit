import { isDeepStrictEqual } from "node:util";
import { PublicKey, type Connection } from "@solana/web3.js";
import { type Database, type Tx } from "../database.js";
import { digest } from "../domain.js";
import { assertRecordedDeposit, Ledger } from "../ledger.js";
import { requireIndependentMigrationWitness } from "./migration-corroboration.js";
import { findFinalizedMigrationReceipt, type VerifiedMigrationReceipt } from "./migration-receipt.js";
import {
  observeReviewedSuccessor, type BindingRpc, type CompatibleSuccessorReview, type RehearsalSuite,
  type SlhOperatorRotationContinuation, type SlhRecoveryContinuation,
} from "./migration-successor-observation.js";
import { migrationTargetHash, type MigrationTarget } from "./migration.js";
import { type QuantumCommand } from "./messages.js";
import {
  checkSourceMigrationReceivingReadiness, readSettledSourceMigrationEvidence,
  readSourceMigrationHandoff, sourceSuccessorCreditPermit,
  type SettledSourceMigrationEvidence,
} from "./source-migration-rehearsal.js";
import {
  assertIsolated, assertLocalWriter, assertPinned, assertReceivingLedger, canonicalAddress, rehearsalBinding,
  readSuccessorMigrationWriter, requireResumableSuccessorLedger, type SuccessorReceiptRehearsal,
} from "./successor-rehearsal-ledger.js";
import { requireDurableSuccessorCommit, type SuccessorWriter } from "./successor-writer-authority.js";

export {
  SUCCESSOR_CORROBORATION_VERSIONS, SUCCESSOR_PINNED_LEDGER_VERSIONS, SUCCESSOR_FENCED_WRITER_VERSIONS,
  pinSuccessorReceiptRehearsal, readSuccessorMigrationLedgerId, readSuccessorMigrationWriter,
  type SuccessorReceiptRehearsal,
} from "./successor-rehearsal-ledger.js";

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

type WriterAuthorization = {
  writer: SuccessorWriter;
  permitId: string;
  recordRollback?: () => Promise<void>;
};

type ResumedSuccessorCredit =
  | { state: "not_found" | "awaiting_source" | "source_expired" | "awaiting_successor" }
  | { state: "credited"; credit: SuccessorReceiptCredit };

function requireMatchingLedgerPair(sourceDb: Database, successorDb: Database): void {
  if (sourceDb.migrationVersions.includes(14) !== successorDb.migrationVersions.includes(15))
    throw new Error("Source and successor rehearsal schemas must both use receiving-ledger pinning.");
  if (sourceDb.migrationVersions.includes(19) !== successorDb.migrationVersions.includes(20))
    throw new Error("Source and successor rehearsal schemas must both use receiving-writer fencing.");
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
  const recipient = canonicalAddress(successorPolicy);
  const deposit = { id: operationId, owner: recipient, recipient, mint: receipt.asset, amount: receipt.amount };
  return { receipt, receiptIdentity, operationId, evidenceHash, successorPolicy: recipient, deposit };
}

type CreditPlan = ReturnType<typeof prepareCredit>;

async function readCredit(tx: Tx, credit: CreditPlan, permitId?: string): Promise<SuccessorReceiptCredit | null> {
  const { receipt, receiptIdentity, operationId, evidenceHash, successorPolicy } = credit;
  const { rows: [row] } = await tx.query(
    `SELECT evidence_hash, target_hash, finalized_slot, operation_id${permitId ? ", source_writer_claim_id" : ""}
     FROM successor_receipt_credits
     WHERE genesis_hash=$1 AND source_program_id=$2 AND receipt_address=$3`,
    receiptIdentity,
  );
  if (!row) {
    const orphan = await tx.query("SELECT 1 FROM operations WHERE id=$1 OR source_receipt=$1", [operationId]);
    if (orphan.rowCount) throw new Error("An existing operation has no matching receipt claim.");
    return null;
  }
  if (row.evidence_hash !== evidenceHash || row.target_hash !== receipt.targetHash || row.operation_id !== operationId)
    throw new Error("The migration receipt was already used with different evidence.");
  if (permitId !== undefined && row.source_writer_claim_id !== permitId)
    throw new Error("The recorded successor credit has a different source authorization.");
  const finalizedSlot = Number(row.finalized_slot);
  if (!Number.isSafeInteger(finalizedSlot) || finalizedSlot < 0)
    throw new Error("The successor credit has an invalid finalized slot.");
  await assertRecordedDeposit(tx, credit.deposit, operationId);
  return { operationId, receiptAddress: receipt.address, successorPolicy, asset: receipt.asset, amount: receipt.amount, finalizedSlot };
}

async function persistCredit(
  db: Database,
  binding: ReturnType<typeof rehearsalBinding>,
  credit: CreditPlan,
  slot: number,
  corroboration?: {
    sourceDebitSlot: number; corroboratedSlot: number; bindingEvidenceHash: string; successorLedgerId?: string;
    writerAuthorization?: WriterAuthorization;
  },
): Promise<SuccessorReceiptCredit> {
  const { receipt, receiptIdentity, operationId, evidenceHash } = credit;
  const ledger = new Ledger(db, binding[4], canonicalAddress);
  const successorLedgerId = corroboration?.successorLedgerId;
  const authorization = corroboration?.writerAuthorization;
  if (db.migrationVersions.includes(20) !== (authorization !== undefined))
    throw new Error("A source credit authorization is required for successor rehearsal schema version 20.");
  let verifiedWriterConnection: Tx | undefined;
  let rollbackConfirmed = false;
  return db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await assertPinned(tx, binding);
    await assertReceivingLedger(tx, successorLedgerId);
    if (authorization) {
      await assertLocalWriter(tx, authorization.writer);
      await requireDurableSuccessorCommit(tx);
      verifiedWriterConnection = tx;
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
      await ledger.deposit(credit.deposit, operationId, tx);
    }
    const existing = await readCredit(tx, credit, authorization?.permitId);
    if (!existing) throw new Error("The successor receipt claim is missing.");
    return existing;
  }, authorization?.recordRollback ? {
    onConfirmedPreCommitRollback(tx) {
      rollbackConfirmed = verifiedWriterConnection === tx;
    },
  } : undefined).catch(async (error: unknown) => {
    if (rollbackConfirmed) await authorization?.recordRollback?.();
    throw error;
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
  requireResumableSuccessorLedger(successorDb);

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
      if (prior) {
        if (!prior.retryable) return reconcileAuthorizedCredit(prior.id);
        const recorded = await readRecorded(prior.id);
        if (recorded) return recorded;
      } else if (await readRecorded()) {
        throw new Error("The recorded successor credit has no source authorization.");
      }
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
  let writerAuthorization: WriterAuthorization | undefined;
  if (writer) {
    const readyWriter = await checkSourceMigrationReceivingReadiness(
      sourceDb, successorDb, pinned.deployment, pinned.command, pinned.target,
      {
        primary: connection, witness: secondConnection,
        minContextSlot: primary.finalizedSlot, witnessMinContextSlot: secondary.finalizedSlot,
      },
    );
    if (!isDeepStrictEqual(readyWriter, writer))
      throw new Error("The source migration is pinned to a different receiving writer.");
    const permit = await sourceSuccessorCreditPermit(
      sourceDb, pinned.deployment, writer, debit.receiptAddress, credit.evidenceHash, true,
    );
    if (!permit) throw new Error("The source credit authorization was not confirmed.");
    if (!permit.created) return reconcileAuthorizedCredit(permit.id);
    writerAuthorization = { writer, permitId: permit.id, recordRollback: permit.recordConfirmedRollback };
  }
  return persistCredit(successorDb, binding, credit, slot, {
    sourceDebitSlot: corroboratedSlot!,
    corroboratedSlot: Math.max(primary.finalizedSlot, secondary.finalizedSlot),
    bindingEvidenceHash: primary.bindingEvidenceHash,
    successorLedgerId,
    writerAuthorization,
  });
}
