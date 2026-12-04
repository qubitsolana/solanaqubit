import { isIP } from "node:net";
import type { Tx } from "../database.js";
import { digest } from "../domain.js";
import { decode58 } from "../encoding.js";

export type SuccessorWriter = { ledgerId: string; clusterId: string; fingerprint: string };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function exactUuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && uuid.test(value);
}

function exactFingerprint(value: unknown): value is string {
  return typeof value === "string" && value.length === 64 && !/[^0-9a-f]/.test(value);
}

function exactClusterId(value: unknown): value is string {
  if (typeof value !== "string" || !/^-?[1-9][0-9]{0,18}$/.test(value) || value.trim() !== value) return false;
  const identifier = BigInt(value);
  return identifier >= -(1n << 63n) && identifier < (1n << 63n);
}

function exactOid(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value) && value.trim() === value &&
    Number(value) <= 0xffff_ffff;
}

function validateWriter(writer: SuccessorWriter): void {
  if (!writer || !exactUuid(writer.ledgerId) || !exactClusterId(writer.clusterId) || !exactFingerprint(writer.fingerprint))
    throw new Error("Provide the reviewed receiving writer identity.");
}

export async function readSuccessorWriter(tx: Tx, ledgerId: string): Promise<SuccessorWriter> {
  if (!exactUuid(ledgerId)) throw new Error("Provide the reviewed receiving ledger ID.");
  const { rows: [writer] } = await tx.query<{
    cluster_id: string; database_oid: string; schema_oid: string;
    server_address: string | null; server_port: number | null; in_recovery: boolean; durable: boolean;
  }>(
    `SELECT control.system_identifier::text AS cluster_id,
            db.oid::text AS database_oid, ns.oid::text AS schema_oid,
            pg_catalog.host(pg_catalog.inet_server_addr()) AS server_address,
            pg_catalog.inet_server_port() AS server_port, pg_catalog.pg_is_in_recovery() AS in_recovery,
            pg_catalog.current_setting('fsync') = 'on' AS durable
       FROM successor_migration_ledger_identity AS ledger
       JOIN pg_catalog.pg_namespace AS ns ON ns.nspname = ledger.schema_name
       JOIN pg_catalog.pg_database AS db ON db.datname = pg_catalog.current_database()
       CROSS JOIN pg_catalog.pg_control_system() AS control
      WHERE ledger.singleton AND ledger.ledger_id = $1 AND ns.nspname = pg_catalog.current_schema()
        AND pg_catalog.pg_my_temp_schema() = 0`,
    [ledgerId],
  );
  if (!writer || writer.in_recovery !== false || !exactClusterId(writer.cluster_id) ||
      !exactOid(writer.database_oid) || !exactOid(writer.schema_oid) ||
      typeof writer.server_address !== "string" || !isIP(writer.server_address) ||
      typeof writer.server_port !== "number" || !Number.isInteger(writer.server_port) ||
      writer.server_port < 1 || writer.server_port > 65535)
    throw new Error("The reviewed receiving ledger must be connected directly to a primary TCP PostgreSQL writer.");
  if (!writer.durable) throw new Error("The receiving writer must retain durable PostgreSQL commits.");
  const { cluster_id: clusterId, database_oid, schema_oid, server_address, server_port } = writer;
  const fingerprint = digest(["qubit-successor-writer-v1", clusterId, database_oid, schema_oid, server_address, server_port, ledgerId]);
  return { ledgerId, clusterId, fingerprint };
}

export async function requireDurableSuccessorCommit(tx: Tx): Promise<void> {
  const { rows: [settings] } = await tx.query<{ fsync: string }>(
    `SELECT pg_catalog.current_setting('fsync') AS fsync,
            pg_catalog.set_config('synchronous_commit',
              CASE pg_catalog.current_setting('synchronous_commit') WHEN 'off' THEN 'on'
                ELSE pg_catalog.current_setting('synchronous_commit') END, true)`,
  );
  if (settings?.fsync !== "on")
    throw new Error("The source authority and receiving writer must retain durable PostgreSQL commits.");
}

async function assertIndependentSource(tx: Tx, writer: SuccessorWriter): Promise<void> {
  validateWriter(writer);
  const { rows: [source] } = await tx.query<{ cluster_id: string; in_recovery: boolean; tcp: boolean }>(
    `SELECT system_identifier::text AS cluster_id, pg_catalog.pg_is_in_recovery() AS in_recovery,
            pg_catalog.inet_server_addr() IS NOT NULL AS tcp
       FROM pg_catalog.pg_control_system() WHERE pg_catalog.pg_my_temp_schema() = 0`,
  );
  if (!source || !exactClusterId(source.cluster_id) || source.in_recovery !== false ||
      !source.tcp || source.cluster_id === writer.clusterId)
    throw new Error("Source authority and receiving writer must use different primary PostgreSQL clusters.");
}

async function assertPinnedWriter(tx: Tx, writer: SuccessorWriter): Promise<void> {
  const pinned = await tx.query(
    `SELECT 1 FROM source_migration_successor_writer
      WHERE singleton AND ledger_id=$1 AND cluster_id=$2 AND fingerprint=$3`,
    [writer.ledgerId, writer.clusterId, writer.fingerprint],
  );
  if (!pinned.rowCount) throw new Error("The source migration is pinned to a different receiving writer.");
}

export async function pinSuccessorWriter(tx: Tx, writer: SuccessorWriter): Promise<void> {
  await assertIndependentSource(tx, writer);
  await requireDurableSuccessorCommit(tx);
  await tx.query(
    `INSERT INTO source_migration_successor_writer (ledger_id, cluster_id, fingerprint)
     SELECT ledger_id, $2::bigint, $3::text FROM source_migration_successor_ledger WHERE singleton AND ledger_id=$1
     ON CONFLICT (singleton) DO NOTHING`,
    [writer.ledgerId, writer.clusterId, writer.fingerprint],
  );
  await assertPinnedWriter(tx, writer);
}

export async function assertSuccessorWriter(tx: Tx, writer: SuccessorWriter): Promise<void> {
  await assertIndependentSource(tx, writer);
  await assertPinnedWriter(tx, writer);
}

function validateReceipt(receiptAddress: string, evidenceHash: string): void {
  if (!exactFingerprint(evidenceHash)) throw new Error("Provide the exact successor credit evidence hash.");
  try {
    if (decode58(receiptAddress, 44).length === 32) return;
  } catch {
    // Report only the invalid reference, without including its contents.
  }
  throw new Error("Provide a canonical migration receipt address.");
}

async function existingPermit(tx: Tx, writer: SuccessorWriter, receiptAddress: string, evidenceHash: string) {
  const { rows: [permit] } = await tx.query<{ permit_id: string; ledger_id: string; evidence_hash: string }>(
    `SELECT permit_id, ledger_id, evidence_hash FROM source_migration_successor_credit_permits WHERE receipt_address=$1`,
    [receiptAddress],
  );
  if (!permit) return undefined;
  if (!exactUuid(permit.permit_id) || permit.ledger_id !== writer.ledgerId || permit.evidence_hash !== evidenceHash)
    throw new Error("The source migration receipt already has a different successor credit permit.");
  return permit.permit_id;
}

export async function readSuccessorCreditPermit(
  tx: Tx, writer: SuccessorWriter, receiptAddress: string, evidenceHash: string,
): Promise<string | undefined> {
  validateReceipt(receiptAddress, evidenceHash);
  await assertSuccessorWriter(tx, writer);
  return existingPermit(tx, writer, receiptAddress, evidenceHash);
}

/** Record the one-time authorization for attempting a successor credit. */
export async function claimSuccessorCreditPermit(
  tx: Tx, writer: SuccessorWriter, receiptAddress: string, evidenceHash: string,
): Promise<{ id: string; created: boolean }> {
  validateReceipt(receiptAddress, evidenceHash);
  await assertSuccessorWriter(tx, writer);
  await requireDurableSuccessorCommit(tx);
  const { rows: [inserted] } = await tx.query<{ permit_id: string }>(
    `INSERT INTO source_migration_successor_credit_permits (receipt_address, ledger_id, evidence_hash, corroborated_slot)
     SELECT migration_hold.receipt_address, migration_hold.successor_ledger_id, $3::text, outcome.corroborated_slot
       FROM source_migration_holds AS migration_hold
       JOIN source_migration_outcomes AS outcome USING (receipt_address)
      WHERE migration_hold.receipt_address=$1 AND migration_hold.successor_ledger_id=$2 AND outcome.outcome='debited'
        AND outcome.corroborated_slot >= outcome.finalized_slot AND outcome.transaction_custody IS NOT NULL
     ON CONFLICT (receipt_address) DO NOTHING RETURNING permit_id`,
    [receiptAddress, writer.ledgerId, evidenceHash],
  );
  if (inserted) return { id: inserted.permit_id, created: true };
  const id = await existingPermit(tx, writer, receiptAddress, evidenceHash);
  if (!id) throw new Error("The source migration has no committed corroborated debit for this successor credit permit.");
  return { id, created: false };
}

async function lockCreditAttempt(tx: Tx, permitId: string): Promise<void> {
  await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))", [
    `qubit-successor-credit-attempt:${permitId}`,
  ]);
}

export async function readSuccessorCreditAttempt(tx: Tx, permitId: string, withOutcomes: boolean) {
  const { rows: [attempt] } = await tx.query<{
    id: string; number: string; rolled_back: boolean;
    receiver_plan_hash: string | null; receiver_evidence_hash: string | null;
  }>(
    withOutcomes
      ? `SELECT a.attempt_id AS id,a.attempt_number AS number,COALESCE(o.outcome='rolled_back',false) AS rolled_back,
                a.receiver_plan_hash,o.receiver_evidence_hash
           FROM source_migration_successor_credit_attempts a
           LEFT JOIN source_migration_successor_credit_outcomes o USING (permit_id,attempt_number)
          WHERE a.permit_id=$1 ORDER BY a.attempt_number DESC LIMIT 1`
      : `SELECT a.attempt_id AS id,a.attempt_number AS number,(r.attempt_id IS NOT NULL) AS rolled_back,
                NULL::text AS receiver_plan_hash,NULL::text AS receiver_evidence_hash
           FROM source_migration_successor_credit_attempts a
           LEFT JOIN source_migration_successor_credit_rollbacks r USING (attempt_id)
          WHERE a.permit_id=$1 ORDER BY a.attempt_number DESC LIMIT 1`,
    [permitId],
  );
  return attempt;
}

/** Give only one caller permission to use a new attempt under the same receipt permit. */
export async function beginSuccessorCreditAttempt(
  tx: Tx,
  permit: { id: string; created: boolean },
  withOutcomes = false,
  receiverPlanHash?: string,
): Promise<string | undefined> {
  if (withOutcomes && !exactFingerprint(receiverPlanHash))
    throw new Error("Provide the corroborated receiving credit plan hash.");
  await lockCreditAttempt(tx, permit.id);
  const last = await readSuccessorCreditAttempt(tx, permit.id, withOutcomes);
  if (last ? !last.rolled_back : !permit.created) return undefined;
  const { rows: [next] } = await tx.query<{ attempt_id: string }>(
    `INSERT INTO source_migration_successor_credit_attempts (permit_id,attempt_number${withOutcomes ? ",receiver_plan_hash" : ""})
     VALUES($1,$2${withOutcomes ? ",$3" : ""}) ON CONFLICT (permit_id,attempt_number) DO NOTHING RETURNING attempt_id`,
    [permit.id, (BigInt(last?.number ?? "0") + 1n).toString(), ...(withOutcomes ? [receiverPlanHash] : [])],
  );
  return next?.attempt_id;
}

export function successorCreditObservationHash(permitId: string, attemptId: string, receiverPlanHash: string): string {
  return digest(["qubit-successor-credit-observation-v1", permitId, attemptId, receiverPlanHash]);
}

export async function recordSuccessorCreditRollback(
  tx: Tx,
  permitId: string,
  attemptId: string,
  withOutcomes = false,
): Promise<void> {
  if (withOutcomes) return recordSuccessorCreditOutcome(tx, permitId, attemptId, null);
  await requireDurableSuccessorCommit(tx);
  await lockCreditAttempt(tx, permitId);
  const active = await readSuccessorCreditAttempt(tx, permitId, false);
  if (active?.id !== attemptId)
    throw new Error("The successor credit attempt has been superseded or is unknown.");
  await tx.query(
    `INSERT INTO source_migration_successor_credit_rollbacks (attempt_id)
     VALUES($1) ON CONFLICT (attempt_id) DO NOTHING`,
    [attemptId],
  );
}

/** Match the exact current attempt and record one durable positive or negative outcome. */
export async function recordSuccessorCreditOutcome(
  tx: Tx, permitId: string, attemptId: string, receiverEvidenceHash: string | null,
): Promise<void> {
  if (receiverEvidenceHash !== null && !exactFingerprint(receiverEvidenceHash))
    throw new Error("Provide the exact receiving credit evidence hash.");
  await requireDurableSuccessorCommit(tx);
  await lockCreditAttempt(tx, permitId);
  const active = await readSuccessorCreditAttempt(tx, permitId, true);
  if (active?.id !== attemptId)
    throw new Error("The successor credit attempt has been superseded or is unknown.");
  if (receiverEvidenceHash !== null && (!active.receiver_plan_hash ||
      receiverEvidenceHash !== successorCreditObservationHash(permitId, attemptId, active.receiver_plan_hash)))
    throw new Error("The receiving credit evidence conflicts with the approved attempt.");
  const outcome = receiverEvidenceHash === null ? "rolled_back" : "credited";
  await tx.query(
    `INSERT INTO source_migration_successor_credit_outcomes (permit_id,attempt_number,outcome,receiver_evidence_hash)
     VALUES($1,$2,$3,$4) ON CONFLICT (permit_id,attempt_number) DO NOTHING`,
    [permitId, active.number, outcome, receiverEvidenceHash],
  );
  const recorded = await readSuccessorCreditAttempt(tx, permitId, true);
  if (recorded?.id !== attemptId || recorded.rolled_back !== (receiverEvidenceHash === null) ||
      recorded.receiver_evidence_hash !== receiverEvidenceHash)
    throw new Error("The receiving credit evidence conflicts with the recorded attempt outcome.");
}
