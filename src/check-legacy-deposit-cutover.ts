import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { Snapshot } from "./migration.js";
import {
  type LegacyDepositCutoverEvidence,
  type LegacyDepositCutoverReview,
  legacyDepositCutoverApprovalMessage,
  verifyLegacyDepositCutover,
} from "./legacy-deposit-cutover.js";

const usage =
  "Usage: node build/src/check-legacy-deposit-cutover.js --review FILE --evidence FILE [--snapshot FILE]\n" +
  "Check two finalized escrow archives against the reviewed cutoff and private mint transactions.";

async function readJson<T>(path: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    throw new Error("Supply readable JSON files for the review, evidence and optional snapshot.");
  }
}

async function main() {
  const { values, tokens } = parseArgs({
    options: {
      help: { type: "boolean" },
      review: { type: "string" },
      evidence: { type: "string" },
      snapshot: { type: "string" },
    },
    tokens: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const names = tokens.filter((token) => token.kind === "option").map(({ name }) => name);
  if (!values.review || !values.evidence || new Set(names).size !== names.length)
    throw new Error(usage);
  const [review, evidence] = await Promise.all([
    readJson<LegacyDepositCutoverReview>(values.review),
    readJson<LegacyDepositCutoverEvidence>(values.evidence),
  ]);
  const result = verifyLegacyDepositCutover(review, evidence);
  const approvalMessage = values.snapshot
    ? legacyDepositCutoverApprovalMessage(result, await readJson<Snapshot>(values.snapshot))
    : undefined;
  console.log(JSON.stringify({ ...result, approvalMessage }));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Legacy deposit cutoff verification failed.");
  process.exitCode = 1;
}
