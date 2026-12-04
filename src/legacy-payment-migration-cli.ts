import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { Database } from "./database.js";
import { Fault } from "./domain.js";
import { Ledger } from "./ledger.js";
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
  "Review or import a legacy payment snapshot on an isolated receiving ledger.",
  "check --review FILE --evidence FILE --snapshot FILE",
  "pin --review FILE --schema NAME",
  "apply --review FILE --evidence FILE --snapshot FILE --approval FILE --schema NAME",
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
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [action] = positionals;
  const names = tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  const { review, evidence, snapshot, approval, schema } = values;
  const valid = action === "check" ? evidence && snapshot && !approval && !schema
    : action === "pin" ? schema && !evidence && !snapshot && !approval
      : action === "apply" && evidence && snapshot && approval && schema;
  if (!valid || !review || positionals.length !== 1 || new Set(names).size !== names.length)
    throw new Fault("invalid_usage", usage);
  const plan = await json<LegacyPaymentMigrationReview>(review);
  if (action === "check" && evidence && snapshot) {
    const frozen = await json<Snapshot>(snapshot);
    const observations = await json<LegacyPaymentMigrationEvidence>(evidence);
    try {
      console.log(JSON.stringify(verifyLegacyPaymentMigration(frozen, plan, observations)));
    } catch (error) {
      throw new Fault("invalid_evidence", error instanceof Error ? error.message : "Legacy evidence verification failed.");
    }
    return;
  }
  const connection = process.env.DATABASE_URL ?? (process.env.DATABASE_URL_FILE
    ? (await input(process.env.DATABASE_URL_FILE)).trim() : undefined);
  if (!connection || !schema || !/^[a-z][a-z0-9_]*$/.test(schema))
    throw new Fault("invalid_database", "Provide the isolated receiving database and its explicit schema.");
  const db = new Database(connection, schema, LEGACY_PAYMENT_MIGRATION_VERSIONS);
  try {
    if (action === "pin") {
      const actual = await readMigrationReceiver(db, plan.source.receiver);
      if (actual.ledgerId !== plan.source.receiver.ledgerId)
        throw new Fault("migration_receiver_mismatch", "This database is not the reviewed receiving ledger.");
      await db.migrate();
      await pinLegacyPaymentMigration(db, plan);
      console.log(JSON.stringify({ receivingLedgerId: actual.ledgerId }));
    } else if (evidence && snapshot && approval) {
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
