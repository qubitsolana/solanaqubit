import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import type { LegacyPaymentMigrationReview } from "./legacy-payment-migration.js";
import { normalizeLegacyRpcArchives } from "./legacy-rpc-archive.js";
import { normalizeLegacyRpcBank, type LegacyRpcBankCapture } from "./legacy-rpc-bank.js";
import { legacyArchiveCaptureRequests, legacyBankCaptureRequests } from "./legacy-rpc-capture-requests.js";
import {
  deriveLegacyArchiveCaptureScope, deriveLegacyBankCaptureScope, legacyArchiveCaptureStages, legacyBankCaptureStages,
} from "./legacy-rpc-evidence-plan.js";

const usage = [
  "Prepare or normalize offline RPC receipts for a reviewed migration.",
  "plan STAGE --review FILE [--anchor FILE]",
  "normalize STAGE --review FILE --input FILE [--anchor FILE]",
  `Archive stages: ${legacyArchiveCaptureStages.join(", ")}`,
  `Bank stages: ${legacyBankCaptureStages.join(", ")}`,
  "Give --anchor for activation-window and activation-close only.",
].join("\n");

type ExactJsonParser = (text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;

async function json<T>(path: string, exactField?: "lamports" | "priorityFee"): Promise<T> {
  try {
    const text = await readFile(path, "utf8");
    if (!exactField) return JSON.parse(text) as T;
    const parse = JSON.parse as ExactJsonParser;
    return parse(text, (key, value, context) => {
      if (key !== exactField || typeof value !== "number") return value;
      if (!context?.source || !/^(?:0|[1-9][0-9]*)$/.test(context.source))
        throw new Error("Receipt amounts must be exact unsigned integers.");
      return exactField === "lamports" || !Number.isSafeInteger(value) ? context.source : value;
    }) as T;
  } catch {
    throw new Error(exactField === "lamports" ? "Provide readable JSON receipt files with exact account lamports." :
      exactField === "priorityFee" ? "Provide readable JSON archives with exact transaction priority fees." :
        "Provide readable JSON review and checkpoint files.");
  }
}

async function main() {
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      review: { type: "string" },
      input: { type: "string" },
      anchor: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [operation, stage] = positionals;
  const names = tokens.filter((item) => item.kind === "option").map(({ name }) => name);
  const archiveStage = legacyArchiveCaptureStages.find((known) => known === stage);
  const bankStage = legacyBankCaptureStages.find((known) => known === stage);
  const needsAnchor = stage === "activation-window" || stage === "activation-close";
  if (positionals.length !== 2 || !values.review || (!archiveStage && !bankStage) ||
      (operation !== "plan" && operation !== "normalize") ||
      Boolean(values.input) !== (operation === "normalize") || Boolean(values.anchor) !== needsAnchor ||
      names.length !== (1 + Number(operation === "normalize") + Number(needsAnchor)) ||
      names.length !== new Set(names).size)
    throw new Error(usage);

  const review = await json<LegacyPaymentMigrationReview>(values.review);
  const anchor = values.anchor ? await json<LegacyBlockAnchor>(values.anchor) : undefined;
  if (archiveStage) {
    const scope = deriveLegacyArchiveCaptureScope(review, archiveStage, anchor);
    const result = values.input ? normalizeLegacyRpcArchives(scope, await json(values.input, "priorityFee")) :
      legacyArchiveCaptureRequests(scope);
    console.log(JSON.stringify(result));
  } else if (bankStage) {
    const scope = deriveLegacyBankCaptureScope(review, bankStage, anchor);
    const result = values.input ? normalizeLegacyRpcBank(scope, await json<LegacyRpcBankCapture>(values.input, "lamports")) :
      legacyBankCaptureRequests(scope);
    console.log(JSON.stringify(result));
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "RPC receipt preparation failed.");
  process.exitCode = 1;
}
