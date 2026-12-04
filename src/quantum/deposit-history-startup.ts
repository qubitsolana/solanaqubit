import { packagedSchemaMigrations, type Database, type Tx } from "../database.js";
import { QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS } from "./service.js";

const lockTimeoutMs = 1_500;
type Migration = { version: number; checksum: string };

async function assertDatabaseIdentity(tx: Tx) {
  const { rows: [state] } = await tx.query<{
    exact_schema: boolean;
    primary: boolean;
    fsync: string;
  }>(`SELECT pg_catalog.current_schema()='zer0_quantum'
               AND pg_catalog.current_schemas(false)=ARRAY['zer0_quantum'::name]
               AND pg_catalog.pg_my_temp_schema()=0
               AND pg_catalog.to_regclass('schema_migrations')=pg_catalog.to_regclass('zer0_quantum.schema_migrations') AS exact_schema,
             NOT pg_catalog.pg_is_in_recovery() AS primary,
             pg_catalog.current_setting('fsync') AS fsync`);
  if (!state?.exact_schema || !state.primary || state.fsync !== "on")
    throw new Error("Deposit history requires the exact protected schema on a durable PostgreSQL primary.");
}

function exactMigrations(installed: Migration[], expected: Migration[]) {
  return installed.length === expected.length && installed.every(({ version, checksum }, i) =>
    version === expected[i]!.version && checksum === expected[i]!.checksum);
}

async function readInstalledMigrations(tx: Tx) {
  return (await tx.query<Migration>("SELECT version,checksum FROM zer0_quantum.schema_migrations ORDER BY version")).rows;
}

export async function migrateDepositHistory(db: Database): Promise<void> {
  if (db.schema !== "zer0_quantum" || db.migrationVersions.join(",") !== QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS.join(","))
    throw new Error("Deposit history requires the configured protected migration set.");
  const target = await packagedSchemaMigrations(QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS);
  const prior = target.slice(0, -1);
  await db.migrate({
    lockTimeoutMs,
    async verifyExistingSchema(tx) {
      await assertDatabaseIdentity(tx);
      const installed = await readInstalledMigrations(tx);
      if (!exactMigrations(installed, prior) && !exactMigrations(installed, target))
        throw new Error("The exact protected schema is required before installing deposit history.");
      await tx.query(`SELECT pg_catalog.set_config('synchronous_commit',
        CASE pg_catalog.current_setting('synchronous_commit') WHEN 'off' THEN 'on'
          ELSE pg_catalog.current_setting('synchronous_commit') END, true)`);
    },
  });
  await verifyDepositHistory(db);
}

export async function verifyDepositHistory(db: Database): Promise<void> {
  const expected = await packagedSchemaMigrations(QUANTUM_DEPOSIT_HISTORY_SCHEMA_VERSIONS);
  await db.atomic(async (tx) => {
    await tx.query("SELECT pg_catalog.set_config('lock_timeout',$1,true)", [`${lockTimeoutMs}ms`]);
    await assertDatabaseIdentity(tx);
    if (!exactMigrations(await readInstalledMigrations(tx), expected))
      throw new Error("The deposit history migration and packaged checksums must be installed before serving.");
    const { rows: [state] } = await tx.query<{ ready: boolean }>(`SELECT
      c.relkind='r' AND c.relpersistence='p' AND NOT c.relrowsecurity
      AND pg_catalog.has_table_privilege(c.oid,'SELECT')
      AND pg_catalog.has_table_privilege(c.oid,'INSERT')
      AND ARRAY(SELECT a.attname::text || ':' || pg_catalog.format_type(a.atttypid,a.atttypmod) ||
                        CASE WHEN a.attnotnull AND a.attidentity='' AND a.attgenerated='' THEN '' ELSE '?' END
           FROM pg_catalog.pg_attribute a
           WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum)
        =ARRAY['signature:text','policy:text','recorded_epoch:numeric(20,0)','receipt:text','payer:text',
               'mint:text','amount:numeric(20,0)','nonce_hash:bytea','message_hash:bytea','recorded_at:timestamp with time zone']
      AND (SELECT count(*) FROM pg_catalog.pg_constraint k
           WHERE k.conrelid=c.oid AND k.convalidated
             AND ((k.contype='p' AND k.conname='quantum_deposit_attempts_pkey'
                   AND k.conkey=ARRAY[1::smallint])
               OR (k.contype='f' AND k.conname='quantum_deposit_attempts_policy_fkey'
                   AND k.conkey=ARRAY[2::smallint] AND k.confkey=ARRAY[1::smallint]
                   AND k.confrelid=pg_catalog.to_regclass('zer0_quantum.quantum_accounts'))
               OR (k.contype='f' AND k.conname='quantum_deposit_attempts_mint_fkey'
                   AND k.conkey=ARRAY[6::smallint] AND k.confkey=ARRAY[1::smallint]
                   AND k.confrelid=pg_catalog.to_regclass('zer0_quantum.assets'))))=3
      AND EXISTS (
        SELECT FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class index_class ON index_class.oid=i.indexrelid
          JOIN pg_catalog.pg_am am ON am.oid=index_class.relam
         WHERE i.indexrelid=pg_catalog.to_regclass('zer0_quantum.quantum_deposit_attempts_recent')
           AND i.indrelid=c.oid AND i.indisvalid AND i.indisready AND i.indislive
           AND NOT i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL AND am.amname='btree'
           -- policy ASC, recorded_at DESC, signature DESC. Options 3 means DESC NULLS FIRST.
           AND i.indnkeyatts=3 AND i.indnatts=3 AND i.indkey::text='2 10 1' AND i.indoption::text='0 3 3'
      )
      AND (SELECT count(*) FROM pg_catalog.pg_trigger t
           WHERE t.tgrelid=c.oid AND t.tgenabled IN ('O','A') AND NOT t.tgisinternal
             AND t.tgnargs=0 AND t.tgqual IS NULL AND t.tgattr::text=''
             AND t.tgfoid='zer0_quantum.reject_journal_mutation()'::regprocedure
             -- BEFORE UPDATE OR DELETE FOR EACH ROW, and BEFORE TRUNCATE FOR EACH STATEMENT.
             AND ((t.tgname='immutable_quantum_deposit_attempts' AND t.tgtype=27)
               OR (t.tgname='immutable_quantum_deposit_attempts_truncate' AND t.tgtype=34)))=2
      AS ready
      FROM pg_catalog.pg_class c WHERE c.oid=pg_catalog.to_regclass('zer0_quantum.quantum_deposit_attempts')`);
    if (!state?.ready) throw new Error("Protected deposit history catalogue or runtime permissions are incomplete.");
  }, { readOnly: true, requireCommitAcknowledgement: true });
}
