import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Database } from "./database.js";
import { Fault } from "./domain.js";
import { Ledger } from "./ledger.js";
import {
  type LegacyActivationImportInput,
  prepareLegacyActivationImportReference,
} from "./legacy-activation-import.js";
import {
  activateLegacyReceiver,
  freezeLegacyReceiver,
  LEGACY_PAYMENT_ACTIVATION_VERSIONS,
  type LegacyPaymentActivationEvidence,
  prepareLegacyPaymentActivation,
} from "./legacy-payment-activation.js";
import {
  type LegacyPaymentMigrationEvidence,
  type LegacyPaymentMigrationReview,
  verifyLegacyPaymentMigration,
} from "./legacy-payment-migration.js";
import {
  importLegacyCustodyApproved,
  LEGACY_PAYMENT_MIGRATION_VERSIONS,
  pinLegacyPaymentMigration,
  readMigrationReceiver,
  type Snapshot,
} from "./migration.js";

const usage = [
  "Review, import or activate a legacy payment snapshot on its receiving ledger.",
  "check --review FILE --evidence FILE --snapshot FILE",
  "pin --review FILE --schema NAME",
  "apply --review FILE --evidence FILE --snapshot FILE --approval FILE --schema NAME",
  "prepare-activation-import --review FILE --snapshot FILE --evidence FILE --approval FILE",
  "activation-check --review FILE --evidence FILE --snapshot FILE --activation FILE --schema NAME",
  "activate --review FILE --evidence FILE --snapshot FILE --activation FILE --approval FILE --schema NAME",
  "freeze --review FILE --migration-id HASH --schema NAME",
  "activation-check and activate accept full evidence or a prepared activation-import reference.",
].join("\n");

async function input(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch {
    throw new Fault("invalid_input", "Supply readable migration input files.");
  }
}

async function json<T>(path: string): Promise<T> {
  const contents = await input(path);
  try {
    return JSON.parse(contents) as T;
  } catch {
    throw new Fault("invalid_input", "Supply valid JSON migration input files.");
  }
}

async function main() {
  const { values, tokens, positionals } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      help: { type: "boolean" },
      review: { type: "string" },
      evidence: { type: "string" },
      snapshot: { type: "string" },
      approval: { type: "string" },
      schema: { type: "string" },
      activation: { type: "string" },
      "migration-id": { type: "string" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [action] = positionals;
  const names = tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  const { review, evidence, snapshot, approval, schema, activation } = values;
  const requiredOptions: Record<string, string[]> = {
    check: ["review", "evidence", "snapshot"],
    pin: ["review", "schema"],
    apply: ["review", "evidence", "snapshot", "approval", "schema"],
    "prepare-activation-import": ["review", "evidence", "snapshot", "approval"],
    "activation-check": ["review", "evidence", "snapshot", "activation", "schema"],
    activate: ["review", "evidence", "snapshot", "activation", "approval", "schema"],
    freeze: ["review", "migration-id", "schema"],
  };
  const required = action && Object.hasOwn(requiredOptions, action) ? requiredOptions[action] : undefined;
  if (!required || !review || positionals.length !== 1 || names.length !== required.length ||
      new Set(names).size !== names.length ||
      required.some((key) => !values[key as keyof typeof values]))
    throw new Fault("invalid_usage", usage);
  const plan = await json<LegacyPaymentMigrationReview>(review);
  if ((action === "check" || action === "prepare-activation-import") && evidence && snapshot) {
    const [frozen, observations, signature] = await Promise.all([
      json<Snapshot>(snapshot), json<LegacyPaymentMigrationEvidence>(evidence), approval ? input(approval) : undefined,
    ]);
    try {
      const result = signature === undefined
        ? verifyLegacyPaymentMigration(frozen, plan, observations)
        : prepareLegacyActivationImportReference(frozen, plan, observations, signature.trim());
      console.log(JSON.stringify(result));
    } catch (error) {
      throw new Fault("invalid_evidence", error instanceof Error ? error.message : "Legacy evidence verification failed.");
    }
    return;
  }
  const connection = process.env.DATABASE_URL ?? (process.env.DATABASE_URL_FILE
    ? (await input(process.env.DATABASE_URL_FILE)).trim() : undefined);
  if (!connection || !schema || !/^[a-z][a-z0-9_]*$/.test(schema))
    throw new Fault("invalid_database", "Provide the isolated receiving database and its explicit schema.");
  if (schema === "zer0" && action !== "freeze")
    throw new Fault("isolated_schema_required", "Use a dedicated schema separate from the default payment runtime.");
  const db = new Database(connection, schema,
    action === "activate" ? LEGACY_PAYMENT_ACTIVATION_VERSIONS : LEGACY_PAYMENT_MIGRATION_VERSIONS);
  try {
    if (action === "pin") {
      const actual = await readMigrationReceiver(db, plan.source.receiver);
      if (actual.ledgerId !== plan.source.receiver.ledgerId)
        throw new Fault("migration_receiver_mismatch", "This database is not the reviewed receiving ledger.");
      await db.migrate();
      await pinLegacyPaymentMigration(db, plan);
      console.log(JSON.stringify({ receivingLedgerId: actual.ledgerId }));
    } else if (action === "freeze") {
      console.log(JSON.stringify(await freezeLegacyReceiver(db, plan, values["migration-id"]!)));
    } else if (activation && evidence && snapshot) {
      const [frozen, imported, observations] = await Promise.all([
        json<Snapshot>(snapshot), json<LegacyActivationImportInput>(evidence), json<LegacyPaymentActivationEvidence>(activation),
      ]);
      const result = action === "activation-check"
        ? await prepareLegacyPaymentActivation(db, frozen, plan, imported, observations)
        : await activateLegacyReceiver(db, frozen, plan, imported, observations, (await input(approval!)).trim());
      console.log(JSON.stringify(result));
    } else if (action === "apply" && evidence && snapshot && approval) {
      const treasury = process.env.TREASURY_WALLET;
      if (!treasury) throw new Fault("invalid_treasury", "Provide the reviewed receiving treasury wallet.");
      const [frozen, proof, signature] = await Promise.all([
        json<Snapshot>(snapshot), json<LegacyPaymentMigrationEvidence>(evidence), input(approval),
      ]);
      const migrationId = await importLegacyCustodyApproved(new Ledger(db, treasury), frozen, plan, proof, signature.trim());
      console.log(JSON.stringify({ migrationId, mode: "frozen" }));
    }
  } finally {
    await db.close();
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Fault ? error.message
    : "Legacy migration verification or receiving database operation failed.";
  console.error(message);
  process.exitCode = 1;
}
