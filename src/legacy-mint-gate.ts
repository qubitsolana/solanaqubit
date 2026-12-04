import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import type { LegacyEscrowEvent } from "./legacy-escrow-events.js";

export type LegacyEventPosition = Pick<LegacyEscrowEvent,
  "slot" | "transactionIndex" | "instructionIndex" | "innerIndex" | "signature"
>;

export type LegacyMintGateReview = {
  mint: string;
  escrowTokenProgram: string;
  escrowDecimals: number;
  pause: LegacyEventPosition;
};

export type LegacyMintGateWitness = {
  provider: string;
  mint: string;
  slot: number;
  owner: string;
  address: string;
  data: string;
};

export const validSlot = (value: number) => Number.isSafeInteger(value) && value >= 0;
export const position = ({ slot, transactionIndex, instructionIndex, innerIndex, signature }: LegacyEventPosition) =>
  [slot, transactionIndex, instructionIndex, innerIndex, signature] as const;
export const byPosition = (a: LegacyEventPosition, b: LegacyEventPosition) =>
  a.slot - b.slot ||
  a.transactionIndex - b.transactionIndex ||
  a.instructionIndex - b.instructionIndex ||
  (a.innerIndex ?? -1) - (b.innerIndex ?? -1);

export function address(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Expected a canonical Solana address.");
  return key;
}

export function checkMintGate(
  mint: LegacyMintGateReview,
  escrow: { programId: string; instance: string },
  providers: readonly [string, string],
  gates: LegacyMintGateWitness[],
  events: LegacyEscrowEvent[],
  archivedSlots: ReadonlySet<number>,
  requireWithdrawalPause: boolean,
) {
  const [pda, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("allowed_mint"),
    address(escrow.instance).toBuffer(),
    address(mint.mint).toBuffer(),
  ], address(escrow.programId));
  const tokenProgram = address(mint.escrowTokenProgram).toBuffer();
  const observations = gates.filter((item) => item.mint === mint.mint);
  if (observations.length !== providers.length)
    throw new Error("Each reviewed mint needs one gate read from each archive provider.");
  let gateData: string | undefined;
  return providers.map((provider) => {
    const matches = observations.filter((item) => item.provider === provider);
    const gate = matches[0];
    if (
      matches.length !== 1 || !gate ||
      !validSlot(gate.slot) || gate.slot < mint.pause.slot || !archivedSlots.has(gate.slot) ||
      gate.address !== pda.toBase58() || gate.owner !== escrow.programId ||
      typeof gate.data !== "string"
    )
      throw new Error("A finalized mint gate read is missing, stale, or misbound.");
    const gateAtSlot = events.findLast((event) => event.kind === "gate" && event.slot <= gate.slot);
    const data = Buffer.from(gate.data, "base64");
    if (
      gateAtSlot?.kind !== "gate" || !gateAtSlot.depositsBlocked ||
      (requireWithdrawalPause && !gateAtSlot.withdrawalsBlocked) ||
      data.length !== 54 || data.toString("base64") !== gate.data ||
      data[0] !== 2 || data[1] !== bump || data[2] !== 1 ||
      data[3] !== Number(gateAtSlot.withdrawalsBlocked) || data[4] !== mint.escrowDecimals ||
      !data.subarray(5, 37).equals(tokenProgram)
    )
      throw new Error("The pinned mint account does not match its archived pause.");
    const digest = createHash("sha256").update(data).digest("hex");
    if (gateData !== undefined && gateData !== digest)
      throw new Error("The archive providers disagree on the paused mint account.");
    gateData = digest;
    return [provider, gate.slot, digest] as const;
  });
}
