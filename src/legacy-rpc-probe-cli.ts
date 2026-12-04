import { parseArgs } from "node:util";
import type { LegacyPaymentMigrationReview } from "./legacy-payment-migration.js";
import { readLegacyRpcJson } from "./legacy-rpc-input.js";
import { archiveProbeKinds } from "./legacy-rpc-probe-capabilities.js";
import { archiveProbePlan, deriveArchiveProbeReference, verifyArchiveProbes } from "./legacy-rpc-probe.js";

const usage = [
  "Check saved archive responses against independently reviewed reference transactions.",
  "reference CHAIN --review FILE --kind KIND --signature SIGNATURE --input TRUSTED_CAPTURE",
  "plan CHAIN --review FILE --references FILE",
  "check CHAIN --review FILE --references FILE --input CAPTURES",
  "CHAIN is public or private. The command reads local files.",
].join("\n");

async function main() {
  const { values, positionals, tokens } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      review: { type: "string" },
      input: { type: "string" },
      references: { type: "string" },
      kind: { type: "string" },
      signature: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [operation, chain] = positionals;
  const { review, input, references, signature } = values;
  if (!review || positionals.length !== 2 || (chain !== "public" && chain !== "private")) throw new Error(usage);
  const names = tokens.filter((item) => item.kind === "option").map(({ name }) => name);
  if (names.length !== new Set(names).size) throw new Error(usage);
  const kind = archiveProbeKinds(chain).find((entry) => entry === values.kind);
  const plan = await readLegacyRpcJson<LegacyPaymentMigrationReview>(review);

  if (operation === "reference" && kind && signature && input && names.length === 4) {
    console.log(JSON.stringify(deriveArchiveProbeReference(plan, chain, kind, signature,
      await readLegacyRpcJson(input, "priorityFee"))));
  } else if (operation === "plan" && references && names.length === 2) {
    console.log(JSON.stringify(archiveProbePlan(plan, chain, await readLegacyRpcJson(references))));
  } else if (operation === "check" && references && input && names.length === 3) {
    const [pins, captures] = await Promise.all([readLegacyRpcJson(references), readLegacyRpcJson(input, "priorityFee")]);
    console.log(JSON.stringify(verifyArchiveProbes(plan, chain, pins, captures)));
  } else {
    throw new Error(usage);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Archive reference verification failed.");
  process.exitCode = 1;
}
