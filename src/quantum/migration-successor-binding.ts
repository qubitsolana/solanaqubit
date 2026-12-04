import type { Database } from "../database.js";
import type { MigrationTarget } from "./migration.js";
import type { QuantumCommand } from "./messages.js";
import type {
  BindingRpc,
  CompatibleSuccessorReview,
  SlhOperatorRotationContinuation,
  SlhRecoveryContinuation,
} from "./migration-successor-observation.js";
import { creditReviewedSuccessor, type SuccessorReceiptRehearsal } from "./successor-receipt-credit.js";

export {
  verifyReviewedMigrationSuccessor,
  verifyReviewedSlhMigrationSuccessor,
  verifyReviewedSlhMigrationAfterRecovery,
  verifyReviewedSlhMigrationAfterOperatorRotation,
  type CompatibleSuccessorReview,
  type SlhRecoveryContinuation,
  type SlhOperatorRotationContinuation,
  type SlhRecoveryBindingEvidence,
  type SlhOperatorRotationBindingEvidence,
} from "./migration-successor-observation.js";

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
  witness?: BindingRpc,
) {
  return creditReviewedSuccessor(1, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot, undefined, undefined, witness);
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
  witness?: BindingRpc,
) {
  return creditReviewedSuccessor(2, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot, undefined, undefined, witness);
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
  witness?: BindingRpc,
) {
  return creditReviewedSuccessor(2, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot, continuation, undefined, witness);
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
  witness?: BindingRpc,
) {
  return creditReviewedSuccessor(2, sourceDb, successorDb, deployment, connection,
    command, target, review, minContextSlot, rotation.recovery, rotation, witness);
}
