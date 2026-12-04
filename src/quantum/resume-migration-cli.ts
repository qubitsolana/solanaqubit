import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { Database } from "../database.js";
import { createSignerConnection } from "./signer-rpc.js";
import {
  resumeSourceMigration, SOURCE_MIGRATION_CORROBORATION_VERSIONS, SOURCE_MIGRATION_FENCED_WRITER_VERSIONS,
  SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS, SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS,
  SOURCE_MIGRATION_RESUME_VERSIONS, SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS, SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS,
} from "./source-migration-rehearsal.js";

const usage = `Usage: npm run --silent quantum:resume-migration -- --schema SCHEMA --receipt ADDRESS [--min-context-slot SLOT] [--pinned-receiver | --fenced-receiver [--confirmed-rollback [--signing-admission [--credit-evidence]]]]
Resume a stored hold in an existing isolated migration rehearsal.
Set DATABASE_URL to the rehearsal database and MIGRATION_RPC_URL to its Solana RPC.
Set MIGRATION_WITNESS_RPC_URL to a separately operated RPC origin for version 12, 14, 19, 22, 24, or 25.
Use --pinned-receiver to resume a version 14 source ledger.
Use --fenced-receiver with DATABASE_URL pointing to the authoritative version 19 source ledger over TCP.
Add --confirmed-rollback when the fenced source ledger uses version 22.
Add --signing-admission when that source ledger uses version 24.
Add --credit-evidence when that source ledger uses version 25.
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
        "pinned-receiver": { type: "boolean" },
        "fenced-receiver": { type: "boolean" },
        "confirmed-rollback": { type: "boolean" },
        "signing-admission": { type: "boolean" },
        "credit-evidence": { type: "boolean" },
      },
    });
  } catch {
    throw new InputError("Use the documented migration recovery options.");
  }
  const names = parsed.tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new InputError("Supply each recovery option once.");
  const {
    help, schema, receipt, "min-context-slot": slot,
    "pinned-receiver": pinnedReceiver, "fenced-receiver": fencedReceiver,
    "confirmed-rollback": confirmedRollback, "signing-admission": signingAdmission,
    "credit-evidence": creditEvidence,
  } = parsed.values;
  if (help) return null;
  if (pinnedReceiver && fencedReceiver)
    throw new InputError("Choose either --pinned-receiver or --fenced-receiver.");
  if (confirmedRollback && !fencedReceiver)
    throw new InputError("Use --confirmed-rollback with --fenced-receiver.");
  if (signingAdmission && !confirmedRollback)
    throw new InputError("Use --signing-admission with --confirmed-rollback and --fenced-receiver.");
  if (creditEvidence && !signingAdmission)
    throw new InputError("Use --credit-evidence with --signing-admission, --confirmed-rollback and --fenced-receiver.");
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
  return { schema, receipt, minContextSlot, pinnedReceiver, fencedReceiver, confirmedRollback, signingAdmission, creditEvidence };
}

function databaseUrl(requireTcp: boolean): string {
  const url = process.env.DATABASE_URL;
  try {
    if (!url) throw new Error();
    const endpoint = new URL(url);
    if (!["postgres:", "postgresql:"].includes(endpoint.protocol) || (requireTcp && !endpoint.hostname))
      throw new Error();
    return url;
  } catch {
    throw new InputError(requireTcp
      ? "Set DATABASE_URL to the authoritative source PostgreSQL TCP connection."
      : "Set DATABASE_URL to a PostgreSQL rehearsal connection.");
  }
}

function rpcConnection(setting: "MIGRATION_RPC_URL" | "MIGRATION_WITNESS_RPC_URL") {
  const endpoint = process.env[setting] ?? "";
  try {
    return { connection: createSignerConnection(endpoint), origin: new URL(endpoint).origin };
  } catch {
    throw new InputError(`Set ${setting} to an HTTPS or loopback HTTP rehearsal endpoint.`);
  }
}

async function main(): Promise<void> {
  const args = options();
  if (!args) {
    console.log(usage);
    return;
  }
  const url = databaseUrl(args.fencedReceiver === true);
  const primary = rpcConnection("MIGRATION_RPC_URL");
  const witness = process.env.MIGRATION_WITNESS_RPC_URL === undefined
    ? undefined : rpcConnection("MIGRATION_WITNESS_RPC_URL");
  if (args.pinnedReceiver && !witness)
    throw new InputError("Set MIGRATION_WITNESS_RPC_URL for a pinned receiving ledger.");
  if (args.fencedReceiver && !witness)
    throw new InputError("Set MIGRATION_WITNESS_RPC_URL for a fenced receiving ledger.");
  if (witness?.origin === primary.origin) throw new InputError("Use distinct primary and witness RPC origins.");
  const versions = args.creditEvidence ? SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS
    : args.signingAdmission ? SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS
    : args.confirmedRollback ? SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS
    : args.fencedReceiver ? SOURCE_MIGRATION_FENCED_WRITER_VERSIONS
    : args.pinnedReceiver ? SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS
    : witness ? SOURCE_MIGRATION_CORROBORATION_VERSIONS : SOURCE_MIGRATION_RESUME_VERSIONS;
  const db = new Database(url, args.schema, versions);
  let result;
  try {
    result = await resumeSourceMigration(db, primary.connection, args.receipt, args.minContextSlot, witness?.connection);
  } finally {
    await db.close();
  }
  console.log(JSON.stringify(result ?? { state: "not_found" }));
}

const recoveryMessages = new Set([
  "Source migration requires an isolated ledger.",
  "Source migration rehearsal schema versions do not match the database.",
  "The source migration requires a pinned receiving ledger.",
  "The source migration requires a pinned receiving writer.",
  "The source migration is pinned to a different receiving writer.",
  "This legacy hold requires its original reviewed plan.",
  "The finalized migration succeeded but its required receipt is missing.",
  "The RPCs did not corroborate the finalized migration transaction.",
  "The RPCs disagree on finalized migration transaction evidence.",
  "The finalized Clock observations disagree.",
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
