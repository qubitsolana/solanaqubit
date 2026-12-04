import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  type LegacyActivationImportInput,
  resolveLegacyActivationImport,
} from "./legacy-activation-import.js";
import {
  type LegacyActivationPublicEvidence,
  legacyActivationPublicObservationMessage,
} from "./legacy-activation-public-bank.js";
import {
  type LegacyActivationSourceFenceObservation,
  legacyActivationSourceFenceObservationMessage,
} from "./legacy-activation-source-fence.js";
import { verifyLegacyCustodyQuietInterval } from "./legacy-custody-transfer.js";
import {
  type LegacyEscrowCustodyEvidence,
  legacyEscrowCustodyObservationMessage,
} from "./legacy-escrow-custody.js";
import {
  assertSharedLegacyEscrowCutoffBank,
  type LegacyPaymentMigrationEvidence,
  type LegacyPaymentMigrationReview,
  verifyLegacyEscrowMigration,
} from "./legacy-payment-migration.js";
import {
  type LegacyReceivingCustodyBinding,
  type LegacyReceivingCustodyEvidence,
  legacyReceivingCustodyObservationMessage,
} from "./legacy-receiving-custody.js";
import {
  type LegacySourceInventory,
  legacySourceInventoryMessageForReview,
} from "./legacy-source-balance.js";
import type { Snapshot } from "./migration.js";

const stages = ["source-inventory", "escrow-custody", "receiving-custody",
  "source-retirement", "activation-custody", "activation-bank"] as const;
type Stage = typeof stages[number];
type BankPair = Pick<LegacyReceivingCustodyEvidence, "opening" | "closing">;
type ActivationBankCapture = Pick<LegacyActivationPublicEvidence, "closing" | "archives">;
type ImportEvidence = Omit<LegacyPaymentMigrationEvidence, "receivingVault">;

const usage = [
  "Prepare the exact detached-signature message for a reviewed migration observer.",
  "STAGE --review FILE --input FILE --observer NAME [--evidence FILE --snapshot FILE]",
  "source-inventory and escrow-custody require only the review and input.",
  "receiving-custody, source-retirement, activation-custody and activation-bank require the import evidence and snapshot.",
  "source-retirement, activation-custody and activation-bank accept a prepared activation-import reference.",
].join("\n");

async function json<T>(path: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    throw new Error("Provide readable JSON witness input files.");
  }
}

function receivingBinding(review: LegacyPaymentMigrationReview, liabilities: LegacyReceivingCustodyBinding["liabilities"],
  through = review.transfer.through): LegacyReceivingCustodyBinding {
  return {
    payment: review.payment, receiver: review.source.receiver, through, custodyReview: review.custody, liabilities,
    vaultReview: review.receivingVault, sourceProgramReview: review.sourceProgram,
  };
}

async function witness(stage: Stage, review: LegacyPaymentMigrationReview, input: string, observer: string,
  evidence?: string, snapshot?: string): Promise<string> {
  const source = stage === "source-inventory" || stage === "source-retirement";
  const observers = source ? review.source.observers : review.custody.observers;
  if (!observers.some(({ name }) => name === observer))
    throw new Error("Select an observer named in the exact review for this witness.");
  if (stage === "source-inventory")
    return legacySourceInventoryMessageForReview(review.payment, review.source, await json<LegacySourceInventory>(input), observer);
  if (stage === "escrow-custody")
    return legacyEscrowCustodyObservationMessage(review.payment, review.custody,
      await json<Pick<LegacyEscrowCustodyEvidence, "opening" | "closing">>(input), observer);
  if (!evidence || !snapshot) throw new Error(usage);

  const frozen = await json<Snapshot>(snapshot);
  if (stage === "receiving-custody") {
    const recorded = await json<ImportEvidence>(evidence);
    const verified = verifyLegacyEscrowMigration(frozen, review, recorded);
    const banks = await json<BankPair>(input);
    assertSharedLegacyEscrowCutoffBank(recorded.custody.closing, banks.opening);
    return legacyReceivingCustodyObservationMessage(receivingBinding(review, verified.custody.mints), banks, observer);
  }
  const recorded = await json<LegacyActivationImportInput>(evidence);
  const { imported, opening } = resolveLegacyActivationImport(frozen, review, recorded);
  if (stage === "source-retirement")
    return legacyActivationSourceFenceObservationMessage({ review, imported },
      await json<LegacyActivationSourceFenceObservation>(input), observer);
  if (stage === "activation-custody") {
    const { closing, archives } = await json<ActivationBankCapture>(input);
    verifyLegacyCustodyQuietInterval(review.payment, review.source.receiver, review.transfer.through, closing.tip, archives);
    return legacyReceivingCustodyObservationMessage(receivingBinding(review,
      imported.mints.map(({ mint, atoms }) => ({ mint, closingAtoms: atoms })), closing.tip), { opening, closing }, observer);
  }
  return legacyActivationPublicObservationMessage({ review, imported, opening },
    await json<LegacyActivationPublicEvidence>(input), observer);
}

async function main() {
  const { values, tokens, positionals } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      review: { type: "string" },
      input: { type: "string" },
      observer: { type: "string" },
      evidence: { type: "string" },
      snapshot: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [stage] = positionals;
  const { review, input, observer, evidence, snapshot } = values;
  const names = tokens.filter((item) => item.kind === "option").map(({ name }) => name);
  const early = stage === "source-inventory" || stage === "escrow-custody";
  if (!stage || !stages.some((known) => known === stage) || positionals.length !== 1 ||
      !review || !input || !observer || names.length !== (early ? 3 : 5) || names.length !== new Set(names).size ||
      (!early && (!evidence || !snapshot)))
    throw new Error(usage);
  const message = await witness(stage as Stage, await json<LegacyPaymentMigrationReview>(review), input, observer, evidence, snapshot);
  console.log(JSON.stringify({ observer, message }));
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Witness message preparation failed.");
  process.exitCode = 1;
}
