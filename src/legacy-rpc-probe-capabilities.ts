import type { LegacyArchiveTransactionProjection } from "./legacy-cutover-archive.js";
import { readLegacyMintSourceEvent } from "./legacy-deposit-credit.js";
import type { LegacyDepositCutoverReview } from "./legacy-deposit-cutover.js";
import { decode58 } from "./encoding.js";
import { TOKEN_PROGRAM } from "./vault.js";

export type ArchiveProbeChain = "public" | "private";
export type ArchiveProbeKind = "v1" | "v0-lookups" | "token-cpi" | "private-credit";

const requiredKinds: Record<ArchiveProbeChain, readonly ArchiveProbeKind[]> = {
  public: ["v1", "v0-lookups", "token-cpi"],
  private: ["private-credit"],
};
const classicTokenProgram = TOKEN_PROGRAM.toBase58();
const transferCheckedOpcode = 12;

type ReviewedMint = LegacyDepositCutoverReview["mints"][number];
type Execution = LegacyArchiveTransactionProjection["execution"];
type TokenBalance = NonNullable<Execution["preTokenBalances"]>[number];
type InnerInstruction = NonNullable<Execution["innerInstructions"]>[number]["instructions"][number];

export function archiveProbeKinds(chain: ArchiveProbeChain): readonly ArchiveProbeKind[] {
  return requiredKinds[chain];
}

function demand(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function hasOrderedStack(instructions: InnerInstruction[]): boolean {
  let previousHeight = 1;
  for (const { stackHeight } of instructions) {
    if (stackHeight === null || stackHeight < 2 || stackHeight > previousHeight + 1) return false;
    previousHeight = stackHeight;
  }
  return instructions.length > 0;
}

function tokenDelta(
  before: TokenBalance | undefined, after: TokenBalance | undefined, mint: string, decimals: number,
): bigint | undefined {
  if (!before?.owner || !after || before.owner !== after.owner || before.mint !== mint || after.mint !== mint ||
      before.programId !== classicTokenProgram || after.programId !== classicTokenProgram ||
      before.decimals !== decimals || after.decimals !== decimals) return undefined;
  return BigInt(after.amount) - BigInt(before.amount);
}

function hasTransferCheckedCpi(view: LegacyArchiveTransactionProjection): boolean {
  const { compiled, execution } = view;
  const { innerInstructions, preTokenBalances, postTokenBalances } = execution;
  if (!innerInstructions?.length || !preTokenBalances?.length || !postTokenBalances?.length) return false;
  const keys = [...compiled.accountKeys, ...compiled.loadedAddresses.writable, ...compiled.loadedAddresses.readonly];
  const before = new Map(preTokenBalances.map((row) => [row.accountIndex, row]));
  const after = new Map(postTokenBalances.map((row) => [row.accountIndex, row]));
  return innerInstructions.some(({ instructions }) => hasOrderedStack(instructions) &&
    instructions.some((instruction) => {
      if (keys[instruction.programIdIndex] !== classicTokenProgram || instruction.accounts.length !== 4 ||
          instruction.data.length === 0 || instruction.data.length > 14) return false;
      const data = decode58(instruction.data, 14);
      if (data.length !== 10 || data[0] !== transferCheckedOpcode) return false;
      const amount = data.readBigUInt64LE(1);
      if (amount === 0n) return false;
      const [sourceIndex, mintIndex, destinationIndex, authorityIndex] = instruction.accounts as [number, number, number, number];
      const mint = keys[mintIndex]!;
      const decimals = data[9]!;
      const source = before.get(sourceIndex);
      return keys[sourceIndex] !== keys[destinationIndex] && source?.owner === keys[authorityIndex] &&
        tokenDelta(source, after.get(sourceIndex), mint, decimals) === -amount &&
        tokenDelta(before.get(destinationIndex), after.get(destinationIndex), mint, decimals) === amount;
    }));
}

/** Require a representative successful receipt for one archive capability. */
export function assertArchiveProbeCapability(
  kind: ArchiveProbeKind,
  view: LegacyArchiveTransactionProjection,
  raw: unknown,
  reviewedMints: readonly ReviewedMint[],
): void {
  demand(view.outcome === null, "The archive capability probe transaction must have succeeded.");
  switch (kind) {
    case "v1": {
      const [computeUnitLimit, , loadedAccountsDataSizeLimit] = view.budget ?? [];
      demand(view.version === 1 && typeof computeUnitLimit === "number" && computeUnitLimit > 0 &&
        typeof loadedAccountsDataSizeLimit === "number" && loadedAccountsDataSizeLimit > 0 &&
        view.compiled.instructions.length > 0,
      "The v1 probe needs positive inline compute and loaded account data limits and a compiled instruction.");
      return;
    }
    case "v0-lookups":
      demand(view.version === 0 && view.compiled.instructions.some(({ accounts }) =>
        accounts.some((index) => index >= view.compiled.accountKeys.length)),
      "The v0 lookup probe needs a compiled instruction that uses a resolved lookup account.");
      return;
    case "token-cpi":
      demand(hasTransferCheckedCpi(view),
        "The token CPI probe needs an ordered classic SPL TransferChecked and its exact pre- and post-transfer balances.");
      return;
    case "private-credit": {
      const channelMints = new Set(reviewedMints.map(({ channelMint }) => channelMint));
      const credit = readLegacyMintSourceEvent(raw, channelMints);
      demand(credit?.kind === "deposit" && credit.signature === view.signature &&
        reviewedMints.some(({ channelMint, mintAuthority, tokenProgram }) =>
          channelMint === credit.mint && mintAuthority === credit.authority && tokenProgram === credit.tokenProgram),
      "The private credit probe needs a deposit credit for a reviewed channel mint, its mint authority and token program.");
      return;
    }
  }
}
