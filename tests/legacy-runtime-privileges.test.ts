import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { Database } from "../src/database.js";
import { assertLegacyRuntimePrivileges } from "../src/legacy-runtime-privileges.js";
import { lockLedgerMode } from "../src/ledger.js";
import { LEGACY_PAYMENT_MIGRATION_VERSIONS } from "../src/migration.js";
import { fixture } from "./support.js";

const guardedRelations = [
  "schema_migrations",
  "deployment_state",
  "payment_migration_ledger_identity",
  "payment_migration_export",
  "payment_migration_import",
  "payment_legacy_migration_policy",
  "payment_legacy_migration_receipt",
];

async function restrictedFixture(t: TestContext) {
  const owner = await fixture(LEGACY_PAYMENT_MIGRATION_VERSIONS);
  const role = owner.db.schema + "_runtime";
  const supplemental = owner.db.schema + "_supplemental";
  const password = randomBytes(20).toString("hex");
  const roles: string[] = [];
  let runtime: Database | undefined;
  t.after(async () => {
    try {
      await runtime?.close();
      if (roles.length) {
        await owner.db.pool.query("DROP OWNED BY " + roles.join(", "));
        await owner.db.pool.query("DROP ROLE " + roles.join(", "));
      }
    } finally {
      await owner.close();
    }
  });
  await owner.db.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  roles.push(role);

  async function grantReadAndLock(grantee: string) {
    await owner.db.pool.query(`GRANT USAGE ON SCHEMA ${owner.db.schema} TO ${grantee}`);
    await owner.db.pool.query(`GRANT SELECT ON ${guardedRelations.join(", ")} TO ${grantee}`);
    await owner.db.pool.query(`GRANT UPDATE (singleton) ON deployment_state TO ${grantee}`);
  }
  async function grantSupplementalRole(access: "set" | "admin" = "set") {
    await owner.db.pool.query(`CREATE ROLE ${supplemental} NOLOGIN`);
    roles.push(supplemental);
    await grantReadAndLock(supplemental);
    const options = access === "set" ? "INHERIT FALSE, SET TRUE" : "ADMIN TRUE, INHERIT FALSE, SET FALSE";
    await owner.db.pool.query(`GRANT ${supplemental} TO ${role} WITH ${options}`);
    return supplemental;
  }

  await grantReadAndLock(role);
  const url = new URL(owner.db.pool.options.connectionString!);
  url.username = role;
  url.password = password;
  runtime = new Database(url.toString(), owner.db.schema, LEGACY_PAYMENT_MIGRATION_VERSIONS);
  return { owner: owner.db, runtime, role, grantSupplementalRole };
}

test("legacy runtime accepts a restricted login and retains the shared ledger lock", async (t) => {
  const f = await restrictedFixture(t);
  const { rows: [identity] } = await f.runtime.pool.query(
    "SELECT session_user AS login, current_user AS effective",
  );
  assert.deepEqual(identity, { login: f.role, effective: f.role });
  await assertLegacyRuntimePrivileges(f.runtime);
  assert.equal(await f.runtime.atomic(lockLedgerMode), "isolated");
  await assert.rejects(f.runtime.pool.query("UPDATE deployment_state SET mode = 'serving'"), { code: "42501" });
  await assert.rejects(f.runtime.pool.query("DELETE FROM payment_legacy_migration_receipt"), { code: "42501" });
});

test("legacy runtime rejects the privileged migration connection", async (t) => {
  const owner = await fixture(LEGACY_PAYMENT_MIGRATION_VERSIONS);
  t.after(() => owner.close());
  await assert.rejects(assertLegacyRuntimePrivileges(owner.db), { code: "legacy_runtime_privileges" });
});

test("legacy runtime rejects an existing session-local table shadowing the deployment state", async (t) => {
  const f = await restrictedFixture(t);
  await assertLegacyRuntimePrivileges(f.runtime);
  await f.runtime.pool.query("CREATE TEMP TABLE deployment_state (singleton boolean, mode text)");
  await assert.rejects(assertLegacyRuntimePrivileges(f.runtime), { code: "legacy_runtime_mismatch" });
});

test("legacy runtime rejects direct receipt and deployment-state write grants", async (t) => {
  const f = await restrictedFixture(t);
  await assertLegacyRuntimePrivileges(f.runtime);
  await f.owner.pool.query(`GRANT UPDATE (approval_signature) ON payment_legacy_migration_receipt TO ${f.role}`);
  const { rows: [grants] } = await f.runtime.pool.query(
    `SELECT has_table_privilege('payment_legacy_migration_receipt', 'UPDATE') AS table_write,
            has_column_privilege('payment_legacy_migration_receipt', 'approval_signature', 'UPDATE') AS column_write`,
  );
  assert.deepEqual(grants, { table_write: false, column_write: true });
  await assert.rejects(assertLegacyRuntimePrivileges(f.runtime), { code: "legacy_runtime_privileges" });

  await f.owner.pool.query(`REVOKE UPDATE (approval_signature) ON payment_legacy_migration_receipt FROM ${f.role}`);
  await assertLegacyRuntimePrivileges(f.runtime);
  await f.owner.pool.query(`GRANT UPDATE (mode) ON deployment_state TO ${f.role}`);
  await assert.rejects(assertLegacyRuntimePrivileges(f.runtime), { code: "legacy_runtime_privileges" });
});

test("legacy runtime rejects guarded privileges reachable through SET ROLE", async (t) => {
  const f = await restrictedFixture(t);
  const supplemental = await f.grantSupplementalRole();
  await f.owner.pool.query(`GRANT UPDATE (approval_signature) ON payment_legacy_migration_receipt TO ${supplemental}`);
  const { rows: [grants] } = await f.runtime.pool.query(
    `SELECT current_user AS effective,
            has_column_privilege('payment_legacy_migration_receipt', 'approval_signature', 'UPDATE') AS column_write`,
  );
  assert.deepEqual(grants, { effective: f.role, column_write: false });
  await assert.rejects(assertLegacyRuntimePrivileges(f.runtime), { code: "legacy_runtime_privileges" });
});

test("legacy runtime rejects administrative control of a guarded writer role", async (t) => {
  const f = await restrictedFixture(t);
  const supplemental = await f.grantSupplementalRole("admin");
  await f.owner.pool.query(`GRANT UPDATE (approval_signature) ON payment_legacy_migration_receipt TO ${supplemental}`);
  const { rows: [grants] } = await f.runtime.pool.query(
    `SELECT pg_has_role(current_user, $1, 'SET') AS can_set,
            pg_has_role(current_user, $1, 'MEMBER WITH ADMIN OPTION') AS can_administer,
            has_column_privilege('payment_legacy_migration_receipt', 'approval_signature', 'UPDATE') AS column_write`,
    [supplemental],
  );
  assert.deepEqual(grants, { can_set: false, can_administer: true, column_write: false });
  await assert.rejects(assertLegacyRuntimePrivileges(f.runtime), { code: "legacy_runtime_privileges" });
});

test("legacy runtime checks the authenticated login after role changes", async (t) => {
  const f = await restrictedFixture(t);
  await assertLegacyRuntimePrivileges(f.runtime);
  await f.owner.pool.query(`SET ROLE ${f.role}`);
  try {
    const { rows: [identity] } = await f.owner.pool.query(
      "SELECT session_user AS login, current_user AS effective",
    );
    assert.equal(identity?.effective, f.role);
    assert.notEqual(identity?.login, f.role);
    await assert.rejects(assertLegacyRuntimePrivileges(f.owner), { code: "legacy_runtime_privileges" });
  } finally {
    await f.owner.pool.query("RESET ROLE");
  }

  await f.owner.pool.query(`SET SESSION AUTHORIZATION ${f.role}`);
  try {
    const { rows: [identity] } = await f.owner.pool.query(
      "SELECT session_user AS login, current_user AS effective",
    );
    assert.deepEqual(identity, { login: f.role, effective: f.role });
    await assert.rejects(assertLegacyRuntimePrivileges(f.owner), { code: "legacy_runtime_privileges" });
  } finally {
    await f.owner.pool.query("RESET SESSION AUTHORIZATION");
  }
});
