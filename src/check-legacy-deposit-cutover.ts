import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type { Snapshot } from "./migration.js";
import {
  type LegacyDepositCutoverEvidence,
  type LegacyDepositCutoverReview,
  legacyDepositCutoverApprovalMessage,
  verifyLegacyDepositCutover,
} from "./legacy-deposit-cutover.js";
import {
  type LegacyWithdrawalCutoverEvidence,
  type LegacyWithdrawalCutoverReview,
  legacyWithdrawalCutoverApprovalMessage,
  verifyLegacyWithdrawalCutover,
} from "./legacy-withdrawal-cutover.js";

const usage =
  "Usage: node build/src/check-legacy-deposit-cutover.js --review FILE --evidence FILE [--withdrawals] [--snapshot FILE]\n" +
  "Check legacy deposit evidence, or verify both deposits and terminal withdrawals with --withdrawals.";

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
      withdrawals: { type: "boolean" },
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
  const [review, evidence, snapshot] = await Promise.all([
    readJson<unknown>(values.review),
    readJson<unknown>(values.evidence),
    values.snapshot ? readJson<Snapshot>(values.snapshot) : undefined,
  ]);
  const result = values.withdrawals
    ? verifyLegacyWithdrawalCutover(review as LegacyWithdrawalCutoverReview, evidence as LegacyWithdrawalCutoverEvidence)
    : verifyLegacyDepositCutover(review as LegacyDepositCutoverReview, evidence as LegacyDepositCutoverEvidence);
  const approvalMessage = snapshot && (result.format === "qubit-legacy-payment-cutoff-v1"
    ? legacyWithdrawalCutoverApprovalMessage(result, snapshot)
    : legacyDepositCutoverApprovalMessage(result, snapshot));
  console.log(JSON.stringify({ ...result, approvalMessage }));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Legacy deposit cutoff verification failed.");
  process.exitCode = 1;
}
