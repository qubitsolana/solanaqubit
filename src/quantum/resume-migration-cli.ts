import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { Database } from "../database.js";
import { createSignerConnection } from "./signer-rpc.js";
import { resumeSourceMigration, SOURCE_MIGRATION_RESUME_VERSIONS } from "./source-migration-rehearsal.js";

const usage = `Usage: npm run --silent quantum:resume-migration -- --schema SCHEMA --receipt ADDRESS [--min-context-slot SLOT]
Resume a stored hold in an existing isolated version 11 rehearsal.
Set DATABASE_URL to the rehearsal database and MIGRATION_RPC_URL to its Solana RPC.
Output is one JSON result with state reserved, debited, expired, or not_found.`;

class InputError extends Error {}

function options() {
  let parsed;
  try {
    parsed = parseArgs({
      strict: true, allowPositionals: false, tokens: true,
      options: {
        help: { type: "boolean" }, schema: { type: "string" },
        receipt: { type: "string" }, "min-context-slot": { type: "string", default: "0" },
      },
    });
  } catch {
    throw new InputError("Use the documented migration recovery options.");
  }
  const names = parsed.tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new InputError("Supply each recovery option once.");
  const { help, schema, receipt, "min-context-slot": slot } = parsed.values;
  if (help) return null;
  if (!schema || !/^qubit_source_rehearsal_[a-z0-9_]{1,31}$/.test(schema))
    throw new InputError("Supply the name of a dedicated source rehearsal schema.");
  if (!receipt) throw new InputError("Supply a canonical migration receipt address.");
  try {
    if (new PublicKey(receipt).toBase58() !== receipt) throw new Error();
  } catch {
    throw new InputError("Supply a canonical migration receipt address.");
  }
  const minContextSlot = Number(slot);
  if (!/^(0|[1-9][0-9]*)$/.test(slot ?? "") || !Number.isSafeInteger(minContextSlot))
    throw new InputError("Supply a nonnegative, safe integer for the minimum finalized slot.");
  return { schema, receipt, minContextSlot };
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  try {
    if (!url || !["postgres:", "postgresql:"].includes(new URL(url).protocol)) throw new Error();
    return url;
  } catch {
    throw new InputError("Set DATABASE_URL to a PostgreSQL rehearsal connection.");
  }
}

async function main(): Promise<void> {
  const args = options();
  if (!args) {
    console.log(usage);
    return;
  }
  const url = databaseUrl();
  let connection;
  try {
    connection = createSignerConnection(process.env.MIGRATION_RPC_URL ?? "");
  } catch {
    throw new InputError("Set MIGRATION_RPC_URL to an HTTPS or loopback HTTP rehearsal endpoint.");
  }
  const db = new Database(url, args.schema, SOURCE_MIGRATION_RESUME_VERSIONS);
  let result;
  try {
    result = await resumeSourceMigration(db, connection, args.receipt, args.minContextSlot);
  } finally {
    await db.close();
  }
  console.log(JSON.stringify(result ?? { state: "not_found" }));
}

const recoveryMessages = new Set([
  "Source migration requires an isolated ledger.",
  "Source migration rehearsal schema versions do not match the database.",
  "This legacy hold requires its original reviewed plan.",
  "The finalized migration succeeded but its required receipt is missing.",
]);

main().catch((error: unknown) => {
  if (error instanceof InputError) {
    console.error(error.message);
    process.exitCode = 2;
  } else {
    if (error instanceof Error && recoveryMessages.has(error.message)) console.error(error.message);
    else console.error("Migration recovery could not confirm an outcome. Retry with the same receipt address.");
    process.exitCode = 1;
  }
});
