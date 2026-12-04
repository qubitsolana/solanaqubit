import type { Database } from "./database.js";
import { Fault } from "./domain.js";

const guardedTables = [
  "schema_migrations",
  "deployment_state",
  "payment_migration_ledger_identity",
  "payment_migration_export",
  "payment_migration_import",
  "payment_legacy_migration_policy",
  "payment_legacy_migration_receipt",
];
const activationTable = "payment_legacy_activation_receipt";

function denied() {
  return new Fault(
    "legacy_runtime_privileges",
    "Use a restricted PostgreSQL service login without authority over the legacy receiver's schema or control tables.",
    409,
  );
}

function unavailable() {
  return new Fault(
    "legacy_runtime_mismatch",
    "Connect to the reviewed legacy receiving schema with the expected migration tables.",
    409,
  );
}

export async function assertLegacyRuntimePrivileges(db: Database): Promise<void> {
  await db.atomic(async (tx) => {
    const login = tx.user;
    if (!login) throw denied();
    // ADMIN grants can turn into SET membership after the connection opens.
    const { rows: [access] } = await tx.query<{
      required_tables: number;
      activation_table: boolean;
      unexpected_object: boolean;
      known_login: boolean;
      unsafe: boolean;
    }>(
      `WITH RECURSIVE receiver AS (
         SELECT oid, nspowner
         FROM pg_catalog.pg_namespace
         WHERE nspname::text = $1 AND pg_catalog.current_schema()::text = $1
       ), guarded AS (
         SELECT c.oid, c.relowner, c.relname::text AS name, c.relkind
         FROM pg_catalog.pg_class c
         JOIN receiver r ON r.oid = c.relnamespace
         WHERE c.relname::text = ANY($2::text[]) OR c.relname::text = $3
       ), runtime_roles AS (
         SELECT oid, rolsuper
         FROM pg_catalog.pg_roles
         WHERE rolname::text IN ($4, SESSION_USER::text, CURRENT_USER::text)
         UNION
         SELECT candidate.oid, candidate.rolsuper
         FROM runtime_roles actor
         JOIN pg_catalog.pg_roles candidate ON NOT actor.rolsuper AND (
           pg_catalog.pg_has_role(actor.oid, candidate.oid, 'SET')
           OR pg_catalog.pg_has_role(actor.oid, candidate.oid, 'MEMBER WITH ADMIN OPTION')
         )
       )
       SELECT
         (SELECT count(*)::int FROM guarded WHERE name = ANY($2::text[]) AND relkind = 'r') AS required_tables,
         EXISTS (SELECT 1 FROM guarded WHERE name = $3 AND relkind = 'r') AS activation_table,
         EXISTS (
           SELECT 1 FROM guarded WHERE relkind <> 'r' OR NOT pg_catalog.pg_table_is_visible(oid)
         ) AS unexpected_object,
         EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname::text = $4 AND rolcanlogin) AS known_login,
         EXISTS (
           SELECT 1
           FROM runtime_roles actor
           CROSS JOIN receiver r
           WHERE actor.rolsuper
              OR pg_catalog.pg_has_role(actor.oid, r.nspowner, 'USAGE')
              OR pg_catalog.has_schema_privilege(actor.oid, r.oid, 'CREATE')
              OR EXISTS (
                SELECT 1
                FROM guarded g
                WHERE g.relkind = 'r' AND (
                  pg_catalog.pg_has_role(actor.oid, g.relowner, 'USAGE')
                  OR pg_catalog.has_table_privilege(actor.oid, g.oid, 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
                  OR pg_catalog.has_any_column_privilege(actor.oid, g.oid, 'INSERT')
                  OR (g.name <> 'deployment_state' AND pg_catalog.has_any_column_privilege(actor.oid, g.oid, 'UPDATE'))
                  OR (g.name = 'deployment_state' AND EXISTS (
                    SELECT 1 FROM pg_catalog.pg_attribute a
                    WHERE a.attrelid = g.oid AND a.attnum > 0 AND NOT a.attisdropped AND a.attname <> 'singleton'
                      AND pg_catalog.has_column_privilege(actor.oid, g.oid, a.attnum, 'UPDATE')
                  ))
                )
              )
         ) AS unsafe`,
      [db.schema, guardedTables, activationTable, login],
    );
    if (!access || access.unexpected_object || access.required_tables !== guardedTables.length)
      throw unavailable();
    if (!access.known_login || access.unsafe) throw denied();

    const versionTable = `${tx.escapeIdentifier(db.schema)}.schema_migrations`;
    const { rows: [versions] } = await tx.query<{ base: boolean; policy: boolean; activation: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM ${versionTable} WHERE version=16) AS base,
              EXISTS (SELECT 1 FROM ${versionTable} WHERE version=17) AS policy,
              EXISTS (SELECT 1 FROM ${versionTable} WHERE version=18) AS activation`,
    );
    if (!versions?.base || !versions.policy || versions.activation !== access.activation_table)
      throw unavailable();
  });
}
