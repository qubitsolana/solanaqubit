import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { PublicKey } from "@solana/web3.js";
import { Database } from "../database.js";
import { requireIndependentMigrationWitness } from "./migration-corroboration.js";
import type { SlhRecoveryContinuation } from "./migration-successor-observation.js";
import { createSignerConnection } from "./signer-rpc.js";
import {
  SOURCE_MIGRATION_CORROBORATION_VERSIONS, SOURCE_MIGRATION_FENCED_WRITER_VERSIONS,
  SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS, SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS, SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS,
  SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS,
} from "./source-migration-rehearsal.js";
import {
  resumeReviewedSuccessorByReceipt, SUCCESSOR_CORROBORATION_VERSIONS, SUCCESSOR_PINNED_LEDGER_VERSIONS,
  SUCCESSOR_FENCED_WRITER_VERSIONS, SUCCESSOR_CREDIT_EVIDENCE_VERSIONS, type SuccessorCreditReview,
} from "./successor-receipt-credit.js";

const usage = `Usage: npm run --silent quantum:resume-successor -- --source-schema SCHEMA --successor-schema SCHEMA --receipt ADDRESS --review-file FILE [--min-context-slot SLOT] [--pinned-receiver | --fenced-receiver [--confirmed-rollback [--signing-admission [--credit-evidence]]]]
Resume credit for a stored migration receipt in an isolated successor rehearsal.
Use the reviewed successor's version 1 JSON file with public key records and fingerprints.
Set DATABASE_URL and set MIGRATION_RPC_URL and MIGRATION_WITNESS_RPC_URL to independently operated RPC origins.
Use --pinned-receiver for source version 14 and receiving ledger version 15.
Use --fenced-receiver for source version 19 and receiver version 20 with separate PostgreSQL TCP clusters.
Add --confirmed-rollback for source version 22 with the same version 20 receiver.
Add --signing-admission for source version 24 with the same version 20 receiver.
Add --credit-evidence for source version 25 and receiver version 26.
Set DATABASE_URL to the authoritative source and SUCCESSOR_DATABASE_URL to the reviewed receiving writer.
Output is one JSON result with state not_found, awaiting_source, source_expired, awaiting_successor, or credited.`;

const maxReviewBytes = 8192;
const reviewError = "Supply a valid version 1 successor review JSON file with the documented public fields.";

class InputError extends Error {}

function address(value: unknown): string {
  if (typeof value !== "string" || new PublicKey(value).toBase58() !== value) throw new Error();
  return value;
}

function options() {
  let parsed;
  try {
    parsed = parseArgs({
      strict: true, allowPositionals: false, tokens: true,
      options: {
        help: { type: "boolean" },
        "source-schema": { type: "string" },
        "successor-schema": { type: "string" },
        receipt: { type: "string" },
        "review-file": { type: "string" },
        "min-context-slot": { type: "string", default: "0" },
        "pinned-receiver": { type: "boolean" },
        "fenced-receiver": { type: "boolean" },
        "confirmed-rollback": { type: "boolean" },
        "signing-admission": { type: "boolean" },
        "credit-evidence": { type: "boolean" },
      },
    });
  } catch {
    throw new InputError("Use the documented successor recovery options.");
  }
  const names = parsed.tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  if (new Set(names).size !== names.length) throw new InputError("Supply each successor recovery option once.");
  const {
    help, "source-schema": sourceSchema, "successor-schema": successorSchema,
    receipt, "review-file": reviewFile, "min-context-slot": slot,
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
  if (!sourceSchema || !/^qubit_source_rehearsal_[a-z0-9_]{1,31}$/.test(sourceSchema))
    throw new InputError("Supply the name of a dedicated source rehearsal schema.");
  if (!successorSchema || !/^qubit_successor_rehearsal_[a-z0-9_]{1,31}$/.test(successorSchema))
    throw new InputError("Supply the name of a dedicated successor rehearsal schema.");
  let receiptAddress: string;
  try {
    receiptAddress = address(receipt);
  } catch {
    throw new InputError("Supply a canonical migration receipt address.");
  }
  if (!reviewFile) throw new InputError("Supply the reviewed successor JSON file.");
  const minContextSlot = Number(slot);
  if (!/^(0|[1-9][0-9]*)$/.test(slot ?? "") || !Number.isSafeInteger(minContextSlot))
    throw new InputError("Supply a nonnegative, safe integer for the minimum finalized slot.");
  return { sourceSchema, successorSchema, receiptAddress, reviewFile, minContextSlot, pinnedReceiver, fencedReceiver, confirmedRollback, signingAdmission, creditEvidence };
}

function exactObject(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const keys = Object.keys(value);
  if (required.some((field) => !keys.includes(field)) || keys.some((field) =>
    !required.includes(field) && !optional.includes(field))) throw new Error();
  return value as Record<string, unknown>;
}

function hex32(value: unknown): Buffer {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error();
  return Buffer.from(value, "hex");
}

function epoch(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) ||
      BigInt(value) > 0xffff_ffff_ffff_ffffn) throw new Error();
  return value;
}

function recovery(value: unknown): SlhRecoveryContinuation {
  const data = exactObject(value, ["fromEpoch", "toEpoch", "activeOwnerKeyRecord", "activeOwnerFingerprint"]);
  const fromEpoch = epoch(data.fromEpoch);
  const toEpoch = epoch(data.toEpoch);
  if (BigInt(toEpoch) <= BigInt(fromEpoch)) throw new Error();
  return {
    fromEpoch, toEpoch,
    activeOwnerKeyRecord: address(data.activeOwnerKeyRecord),
    activeOwnerFingerprint: hex32(data.activeOwnerFingerprint),
  };
}

function parseReview(input: string): SuccessorCreditReview {
  const json: unknown = JSON.parse(input);
  // The descriptor has literal ASCII values. A round trip rejects ambiguous
  // duplicate fields even when both copies contain otherwise valid values.
  const compact = input.replace(/"(?:[^"\\]|\\.)*"|[\t\n\r ]+/g, (text) => text.startsWith('"') ? text : "");
  if (JSON.stringify(json) !== compact) throw new Error();
  const data = exactObject(json, ["version", "suite", "review"], ["continuation"]);
  if (data.version !== 1) throw new Error();
  const record = exactObject(data.review, ["domain", "ownerKeyRecord", "operatorKeyRecord", "operatorFingerprint"]);
  const review = {
    domain: hex32(record.domain),
    ownerKeyRecord: address(record.ownerKeyRecord),
    operatorKeyRecord: address(record.operatorKeyRecord),
    operatorFingerprint: hex32(record.operatorFingerprint),
  };
  if (data.suite === "ml-dsa-44" && data.continuation === undefined) return { suite: 1, review };
  if (data.suite !== "slh-dsa-sha2-128s") throw new Error();
  if (data.continuation === undefined) return { suite: 2, review };
  const continuation = exactObject(data.continuation, ["kind"], ["recovery", "rotation"]);
  if (continuation.kind === "recovery" && continuation.rotation === undefined) {
    return { suite: 2, review, continuation: { kind: "recovery", recovery: recovery(continuation.recovery) } };
  }
  if (continuation.kind === "rotation" && continuation.recovery === undefined) {
    const data = exactObject(continuation.rotation, ["activeOperatorKeyRecord", "activeOperatorFingerprint"], ["recovery"]);
    const rotation = {
      activeOperatorKeyRecord: address(data.activeOperatorKeyRecord),
      activeOperatorFingerprint: hex32(data.activeOperatorFingerprint),
      ...(data.recovery === undefined ? {} : { recovery: recovery(data.recovery) }),
    };
    return { suite: 2, review, continuation: { kind: "rotation", rotation } };
  }
  throw new Error();
}

async function readReview(path: string): Promise<SuccessorCreditReview> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxReviewBytes) throw new Error();
      const bytes = Buffer.alloc(maxReviewBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await file.read(bytes, length, bytes.length - length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > maxReviewBytes) throw new Error();
      return parseReview(bytes.toString("utf8", 0, length));
    } finally {
      await file.close();
    }
  } catch {
    throw new InputError(reviewError);
  }
}

function databaseUrl(setting: "DATABASE_URL" | "SUCCESSOR_DATABASE_URL", requireTcp: boolean): string {
  const url = process.env[setting];
  try {
    if (!url) throw new Error();
    const endpoint = new URL(url);
    if (!["postgres:", "postgresql:"].includes(endpoint.protocol) || (requireTcp && !endpoint.hostname))
      throw new Error();
    return url;
  } catch {
    throw new InputError(requireTcp
      ? `Set ${setting} to its reviewed PostgreSQL TCP connection.`
      : "Set DATABASE_URL to a PostgreSQL rehearsal connection.");
  }
}

function rpcConnection(setting: "MIGRATION_RPC_URL" | "MIGRATION_WITNESS_RPC_URL") {
  try {
    return createSignerConnection(process.env[setting] ?? "");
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
  const review = await readReview(args.reviewFile);
  const sourceUrl = databaseUrl("DATABASE_URL", args.fencedReceiver === true);
  const successorUrl = args.fencedReceiver ? databaseUrl("SUCCESSOR_DATABASE_URL", true) : sourceUrl;
  const primary = rpcConnection("MIGRATION_RPC_URL");
  const witness = rpcConnection("MIGRATION_WITNESS_RPC_URL");
  try {
    requireIndependentMigrationWitness(primary, witness);
  } catch {
    throw new InputError("Use distinct primary and witness RPC origins.");
  }
  const fencedSource = args.creditEvidence ? SOURCE_MIGRATION_CREDIT_EVIDENCE_VERSIONS
    : args.signingAdmission ? SOURCE_MIGRATION_SIGNING_ADMISSION_VERSIONS
    : args.confirmedRollback ? SOURCE_MIGRATION_CONFIRMED_ROLLBACK_VERSIONS : SOURCE_MIGRATION_FENCED_WRITER_VERSIONS;
  const [sourceVersions, successorVersions] = args.fencedReceiver
    ? [fencedSource, args.creditEvidence ? SUCCESSOR_CREDIT_EVIDENCE_VERSIONS : SUCCESSOR_FENCED_WRITER_VERSIONS]
    : args.pinnedReceiver
      ? [SOURCE_MIGRATION_PINNED_SUCCESSOR_VERSIONS, SUCCESSOR_PINNED_LEDGER_VERSIONS]
      : [SOURCE_MIGRATION_CORROBORATION_VERSIONS, SUCCESSOR_CORROBORATION_VERSIONS];
  const source = new Database(sourceUrl, args.sourceSchema, sourceVersions);
  const successor = new Database(successorUrl, args.successorSchema, successorVersions);
  let result;
  try {
    result = await resumeReviewedSuccessorByReceipt(
      source, successor, primary, witness, args.receiptAddress, review, args.minContextSlot,
    );
  } finally {
    await Promise.all([source.close(), successor.close()]);
  }
  console.log(JSON.stringify(result));
}

const successorMessages = new Set([
  "The source migration asset is not registered with its expected precision.",
  "The source migration asset decimals do not match the finalized mint.",
  "The asset is not enabled on the receiving ledger.",
  "The receiving ledger asset decimals do not match the finalized mint.",
  "The receiving ledger asset decimals do not match native SOL precision.",
  "A finalized RPC observation is required for a classic SPL migration mint.",
  "Invalid minimum finalized mint slot.",
  "The migration asset is not a canonical Solana mint.",
  "Migration mint RPC is on the wrong isolated network.",
  "Finalized migration mint evidence is unavailable.",
  "Migration mint RPC returned a stale finalized observation.",
  "Migration requires a finalized classic SPL mint account.",
  "The finalized migration mint uses unsupported precision.",
  "The RPCs disagree on finalized migration mint decimals.",
  "The receiving ledger has insufficient capacity for this credit.",
  "The receiving writer lacks required credit permissions.",
  "The source authority and receiving writer must retain durable PostgreSQL commits.",
  "The receiving writer must retain durable PostgreSQL commits.",
  "The source migration is pinned to a different receiving ledger.",
  "The source migration is pinned to a different receiving writer.",
  "The source migration requires a pinned receiving writer.",
  "Source and successor rehearsal schemas must both use receiving-writer fencing.",
  "Source and successor rehearsal schemas must both use credit evidence.",
  "The earlier credit authorization is unresolved. Reconcile the original receiving ledger.",
  "The original receiving ledger is missing a credit confirmed by the source.",
  "The receiving credit evidence conflicts with the recorded attempt outcome.",
  "The recorded successor credit does not match the authorized source attempt.",
  "The recorded successor credit differs from the approved receiving plan.",
  "The recorded successor credit has a different source authorization.",
  "The recorded successor credit has no source authorization.",
  "The recorded successor operation does not match the migration credit.",
  "The recorded successor journal does not match the migration credit.",
  "The migration receipt was already used with different evidence.",
  "An existing operation has no matching receipt claim.",
  "The reviewed receiving ledger must be connected directly to a primary TCP PostgreSQL writer.",
  "Source authority and receiving writer must use different primary PostgreSQL clusters.",
  "The source migration receipt already has a different successor credit permit.",
  "The source migration has no committed corroborated debit for this successor credit permit.",
  "The receiving ledger has no identity for this schema.",
  "Source migration rehearsal schema versions do not match the database.",
  "Successor rehearsal schema versions do not match the database.",
  "Successor credit requires a corroborated source debit.",
  "The successor review suite differs from the stored target.",
]);

main().catch((error: unknown) => {
  if (error instanceof InputError) {
    console.error(error.message);
    process.exitCode = 2;
  } else {
    if (error instanceof Error && successorMessages.has(error.message)) console.error(error.message);
    else console.error("Successor credit could not be confirmed. Retry with the same receipt address and reviewed successor file.");
    process.exitCode = 1;
  }
});
