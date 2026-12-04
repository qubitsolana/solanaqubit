import { isDeepStrictEqual } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { type Database, type Tx } from "../database.js";
import { amount, MAX_AMOUNT } from "../domain.js";
import { assertSolanaGenesis } from "../network.js";
import { SOL_ASSET } from "./messages.js";
import { readSuccessorWriter, type SuccessorWriter } from "./successor-writer-authority.js";

export type SuccessorReceiptRehearsal = {
  mode: "rehearsal";
  genesisHash: string;
  sourceProgramId: string;
  sourceConfigId: string;
  successorProgramId: string;
  successorConfigId: string;
};

const REHEARSAL_SCHEMA = /^qubit_successor_rehearsal_[a-z0-9_]{1,31}$/;
export const SUCCESSOR_CORROBORATION_VERSIONS = [1, 2, 5, 13] as const;
export const SUCCESSOR_PINNED_LEDGER_VERSIONS = [...SUCCESSOR_CORROBORATION_VERSIONS, 15] as const;
export const SUCCESSOR_FENCED_WRITER_VERSIONS = [...SUCCESSOR_PINNED_LEDGER_VERSIONS, 20] as const;
export const SUCCESSOR_CREDIT_EVIDENCE_VERSIONS = [...SUCCESSOR_FENCED_WRITER_VERSIONS, 26] as const;

const creditPrivileges = [
  {
    relation: "successor_receipt_credits", privilege: "INSERT",
    columns: ["genesis_hash", "source_program_id", "receipt_address", "evidence_hash", "target_hash", "finalized_slot",
      "operation_id", "source_debit_slot", "corroborated_slot", "binding_evidence_hash", "successor_ledger_id", "source_writer_claim_id"],
  },
  {
    relation: "successor_receipt_credits", privilege: "SELECT",
    columns: ["genesis_hash", "source_program_id", "receipt_address", "evidence_hash", "target_hash",
      "finalized_slot", "operation_id", "source_writer_claim_id"],
  },
  {
    relation: "operations", privilege: "INSERT",
    columns: ["id", "fingerprint", "kind", "mint", "owner", "recipient", "amount", "fee", "state"],
  },
  { relation: "operations", privilege: "UPDATE", columns: ["state", "source_receipt", "wire_signature"] },
  { relation: "assets", privilege: "UPDATE", columns: ["backing"] },
  { relation: "balances", privilege: "INSERT", columns: ["mint", "owner"] },
  { relation: "balances", privilege: "UPDATE", columns: ["available"] },
  { relation: "pending_deposits", privilege: "SELECT", columns: ["receipt", "signature"] },
  { relation: "journal", privilege: "INSERT", columns: ["event_id", "operation_id", "event_type", "entries"] },
  { relation: "journal", privilege: "SELECT", columns: ["event_id", "operation_id", "event_type", "entries"] },
];
const attemptCreditPrivileges = [
  { relation: "successor_receipt_credits", privilege: "INSERT", columns: ["source_writer_attempt_id"] },
  { relation: "successor_receipt_credits", privilege: "SELECT",
    columns: ["source_writer_attempt_id", "source_debit_slot", "corroborated_slot", "binding_evidence_hash"] },
];
const RESUMABLE_SCHEMAS = [
  SUCCESSOR_CORROBORATION_VERSIONS.join(","),
  SUCCESSOR_PINNED_LEDGER_VERSIONS.join(","),
  SUCCESSOR_FENCED_WRITER_VERSIONS.join(","),
  SUCCESSOR_CREDIT_EVIDENCE_VERSIONS.join(","),
];

export function requireResumableSuccessorLedger(db: Database): void {
  if (!REHEARSAL_SCHEMA.test(db.schema) || !RESUMABLE_SCHEMAS.includes(db.migrationVersions.join(",")))
    throw new Error("Resuming successor credit requires successor rehearsal schema version 13, 15, 20, or 26.");
}

export function canonicalAddress(value: unknown): string {
  if (typeof value !== "string" || new PublicKey(value).toBase58() !== value)
    throw new Error("Noncanonical rehearsal address.");
  return value;
}

export function rehearsalBinding(
  db: Database,
  config: SuccessorReceiptRehearsal,
): [string, string, string, string, string] {
  if (config.mode !== "rehearsal" || !REHEARSAL_SCHEMA.test(db.schema) ||
      !["1,2,5", ...RESUMABLE_SCHEMAS].includes(db.migrationVersions.join(","))) {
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

export async function assertIsolated(tx: Tx, db: Database) {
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

export async function assertPinned(tx: Tx, expected: ReturnType<typeof rehearsalBinding>) {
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

export async function assertReceivingLedger(tx: Tx, expectedId?: string): Promise<void> {
  if (expectedId !== undefined && (await storedReceivingLedgerId(tx)) !== expectedId)
    throw new Error("The source migration is pinned to a different receiving ledger.");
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

/** Check current capacity for a new credit without reserving it or writing a ledger entry. */
export async function readSuccessorMigrationReadiness(
  db: Database,
  config: SuccessorReceiptRehearsal,
  input: { asset: string; amount: string; recipient: string; decimals: number },
): Promise<SuccessorWriter> {
  const binding = rehearsalBinding(db, config);
  if (!db.migrationVersions.includes(20))
    throw new Error("Checking receiving readiness requires successor rehearsal schema version 20.");
  const asset = canonicalAddress(input.asset);
  const recipient = canonicalAddress(input.recipient);
  const atoms = amount(input.amount).toString();
  if (!Number.isInteger(input.decimals) || input.decimals < 0 || input.decimals > 18)
    throw new Error("The source asset has invalid decimals.");
  const privileges = db.migrationVersions.includes(26) ? [...creditPrivileges, ...attemptCreditPrivileges] : creditPrivileges;
  return db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await assertPinned(tx, binding);
    const writer = await readSuccessorWriter(tx, await storedReceivingLedgerId(tx));
    const { rows: [capacity] } = await tx.query<{
      decimals: number;
      backing_fits: boolean;
      recipient_fits: boolean;
      credit_access: boolean;
    }>(
      `SELECT assets.decimals,
              assets.backing + $3::numeric <= $4::numeric AS backing_fits,
              COALESCE(balances.available, 0) + $3::numeric <= $4::numeric AS recipient_fits,
              (SELECT bool_and(COALESCE(pg_catalog.has_column_privilege(
                          pg_catalog.to_regclass(required.relation), column_name, required.privilege), false))
               FROM pg_catalog.jsonb_to_recordset($5::jsonb) AS required(relation text, privilege text, columns text[])
               CROSS JOIN LATERAL pg_catalog.unnest(required.columns) AS requested(column_name))
              AND (SELECT bool_and(pg_catalog.has_column_privilege(attrelid, attnum, 'SELECT'))
                   FROM pg_catalog.pg_attribute
                   WHERE attrelid = pg_catalog.to_regclass('operations') AND attnum > 0 AND NOT attisdropped)
                AS credit_access
       FROM assets
       LEFT JOIN balances ON balances.mint = assets.mint AND balances.owner = $2
       WHERE assets.mint = $1`,
      [asset, recipient, atoms, MAX_AMOUNT.toString(), JSON.stringify(privileges)],
    );
    if (!capacity) throw new Error("The asset is not enabled on the receiving ledger.");
    if (capacity.decimals !== input.decimals)
      throw new Error(asset === SOL_ASSET
        ? "The receiving ledger asset decimals do not match native SOL precision."
        : "The receiving ledger asset decimals do not match the finalized mint.");
    if (!capacity.backing_fits || !capacity.recipient_fits)
      throw new Error("The receiving ledger has insufficient capacity for this credit.");
    if (!capacity.credit_access)
      throw new Error("The receiving writer lacks required credit permissions.");
    return writer;
  });
}

export async function assertLocalWriter(tx: Tx, writer: SuccessorWriter): Promise<void> {
  const actual = await readSuccessorWriter(tx, writer.ledgerId);
  if (!isDeepStrictEqual(actual, writer))
    throw new Error("The source migration is pinned to a different receiving writer.");
}
