import { PublicKey, type Connection } from "@solana/web3.js";
import { type Database, type Tx } from "../database.js";
import { digest } from "../domain.js";
import { Ledger } from "../ledger.js";
import { assertSolanaGenesis } from "../network.js";
import { findFinalizedMigrationReceipt } from "./migration-receipt.js";
import { type MigrationTarget } from "./migration.js";
import { type QuantumCommand } from "./messages.js";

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

const REHEARSAL_SCHEMA = /^qubit_successor_rehearsal_[a-z0-9_]{1,31}$/;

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
      db.migrationVersions.join(",") !== "1,2,5") {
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

async function assertIsolated(tx: Tx) {
  const state = await tx.query("SELECT mode FROM deployment_state WHERE singleton FOR UPDATE");
  if (state.rows[0]?.mode !== "isolated")
    throw new Error("Successor receipt credit requires an isolated ledger.");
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

/**
 * Bind a dedicated local schema once. Callers explicitly apply migrations
 * [1, 2, 5] and register isolated ledger assets before testing an import.
 */
export async function pinSuccessorReceiptRehearsal(
  db: Database,
  config: SuccessorReceiptRehearsal,
): Promise<void> {
  const binding = rehearsalBinding(db, config);
  await db.atomic(async (tx) => {
    await assertIsolated(tx);
    await tx.query(
      `INSERT INTO successor_rehearsal_binding
         (genesis_hash,source_program_id,source_config_id,successor_program_id,successor_config_id)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (singleton) DO NOTHING`,
      binding,
    );
    await assertPinned(tx, binding);
  });
}

/**
 * Rehearse crediting a separately reviewed successor plan. Only an observed
 * finalized receipt can start a credit. This module has no source-debit,
 * authorization, chain submission, HTTP, worker, or runtime integration.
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
  const ledger = new Ledger(db, successorConfigId, canonicalAddress);
  const successorPolicy = canonicalAddress(pinnedTarget.policy);
  return db.atomic(async (tx) => {
    await assertIsolated(tx);
    await assertPinned(tx, binding);
    // Claim first so concurrent observations compete on the stable receipt
    // identity. The deferred FK and DB transaction tie the claim to credit.
    const claim = await tx.query(
      `INSERT INTO successor_receipt_credits
         (genesis_hash,source_program_id,receipt_address,evidence_hash,target_hash,finalized_slot,operation_id)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (genesis_hash,source_program_id,receipt_address) DO NOTHING
       RETURNING finalized_slot`,
      [...receiptIdentity, evidenceHash, receipt.targetHash, receipt.finalizedSlot, operationId],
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
    const existing = await tx.query(
      `SELECT evidence_hash, finalized_slot, operation_id FROM successor_receipt_credits
       WHERE genesis_hash=$1 AND source_program_id=$2 AND receipt_address=$3`,
      receiptIdentity,
    );
    const row = existing.rows[0];
    if (!row || row.evidence_hash !== evidenceHash || row.operation_id !== operationId)
      throw new Error("The migration receipt was already used with different evidence.");
    return {
      operationId,
      receiptAddress: receipt.address,
      successorPolicy,
      asset: receipt.asset,
      amount: receipt.amount,
      finalizedSlot: Number(row.finalized_slot),
    };
  });
}
