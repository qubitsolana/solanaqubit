import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { type Snapshot, snapshotMessage } from "./migration.js";
import {
  type LegacyArchiveWitness,
  type LegacyBlockAnchor,
  verifyLegacyCutoverArchive,
} from "./legacy-cutover-archive.js";
import {
  type LegacyCreditEvidence,
  type LegacyDepositCreditExpectation,
  legacyDepositEventId,
  verifyLegacyDepositCredit,
} from "./legacy-deposit-credit.js";
import {
  type LegacyEscrowEvent,
  type LegacyEscrowScope,
  readLegacyEscrowEvents,
} from "./legacy-escrow-events.js";

type EventPosition = Pick<LegacyEscrowEvent,
  "slot" | "transactionIndex" | "instructionIndex" | "innerIndex" | "signature"
>;

type MintReview = LegacyDepositCreditExpectation & {
  mint: string;
  escrowTokenProgram: string;
  escrowDecimals: number;
  pause: EventPosition;
};

export type LegacyDepositCutoverReview = {
  escrow: Omit<LegacyEscrowScope, "mint"> & { releaseSha256: string };
  archive: Parameters<typeof verifyLegacyCutoverArchive>[1];
  channel: { provider: string; genesisHash: string; through: LegacyBlockAnchor };
  mints: MintReview[];
};

type GateWitness = {
  provider: string;
  mint: string;
  slot: number;
  owner: string;
  address: string;
  data: string;
};

export type LegacyDepositCutoverEvidence = {
  archives: readonly [LegacyArchiveWitness, LegacyArchiveWitness];
  gates: GateWitness[];
  escrowCommittedSlot: number;
  channel: LegacyDepositCutoverReview["channel"] & { credits: LegacyCreditEvidence[] };
};

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const ordered = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const validSlot = (value: number) => Number.isSafeInteger(value) && value >= 0;
const position = ({ slot, transactionIndex, instructionIndex, innerIndex, signature }: EventPosition) =>
  [slot, transactionIndex, instructionIndex, innerIndex, signature] as const;
const byPosition = (a: EventPosition, b: EventPosition) =>
  a.slot - b.slot ||
  a.transactionIndex - b.transactionIndex ||
  a.instructionIndex - b.instructionIndex ||
  (a.innerIndex ?? -1) - (b.innerIndex ?? -1);

function address(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Expected a canonical Solana address.");
  return key;
}

function eventRecord(event: LegacyEscrowEvent) {
  return event.kind === "deposit"
    ? ["deposit", ...position(event), event.user, event.recipient, event.amount] as const
    : ["gate", ...position(event), event.depositsBlocked, event.withdrawalsBlocked] as const;
}

function checkMintGate(
  mint: MintReview,
  review: LegacyDepositCutoverReview,
  evidence: LegacyDepositCutoverEvidence,
  events: LegacyEscrowEvent[],
  archivedSlots: ReadonlySet<number>,
) {
  const [pda, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("allowed_mint"),
    address(review.escrow.instance).toBuffer(),
    address(mint.mint).toBuffer(),
  ], address(review.escrow.programId));
  const tokenProgram = address(mint.escrowTokenProgram).toBuffer();
  const observations = evidence.gates.filter((item) => item.mint === mint.mint);
  if (observations.length !== review.archive.providers.length)
    throw new Error("Each reviewed mint needs one gate read from each archive provider.");
  let gateData: string | undefined;
  return review.archive.providers.map((provider) => {
    const matches = observations.filter((item) => item.provider === provider);
    const gate = matches[0];
    if (
      matches.length !== 1 || !gate ||
      !validSlot(gate.slot) || gate.slot < mint.pause.slot || !archivedSlots.has(gate.slot) ||
      gate.address !== pda.toBase58() || gate.owner !== review.escrow.programId ||
      typeof gate.data !== "string"
    )
      throw new Error("A finalized mint gate read is missing, stale, or misbound.");
    const gateAtSlot = events.findLast((event) => event.kind === "gate" && event.slot <= gate.slot);
    const data = Buffer.from(gate.data, "base64");
    if (
      gateAtSlot?.kind !== "gate" || !gateAtSlot.depositsBlocked ||
      data.length !== 54 || data.toString("base64") !== gate.data ||
      data[0] !== 2 || data[1] !== bump || data[2] !== 1 ||
      data[3] !== Number(gateAtSlot.withdrawalsBlocked) || data[4] !== mint.escrowDecimals ||
      !data.subarray(5, 37).equals(tokenProgram)
    )
      throw new Error("The pinned mint account does not match its archived deposit pause.");
    const digest = sha256(data);
    if (gateData !== undefined && gateData !== digest)
      throw new Error("The archive providers disagree on the paused mint account.");
    gateData = digest;
    return [provider, gate.slot, digest] as const;
  });
}

export function verifyLegacyDepositCutover(
  review: LegacyDepositCutoverReview,
  evidence: LegacyDepositCutoverEvidence,
) {
  verifyLegacyCutoverArchive(evidence.archives, review.archive);
  const escrow = review.escrow;
  const [instance] = PublicKey.findProgramAddressSync([
    Buffer.from("instance"),
    address(escrow.instanceSeed).toBuffer(),
  ], address(escrow.programId));
  if (instance.toBase58() !== escrow.instance ||
      typeof escrow.releaseSha256 !== "string" || !/^[a-f0-9]{64}$/.test(escrow.releaseSha256))
    throw new Error("The legacy escrow instance or reviewed release is invalid.");
  if (!validSlot(evidence.escrowCommittedSlot) ||
      evidence.escrowCommittedSlot < review.archive.upper.slot)
    throw new Error("The escrow indexer has not committed through the archive cutoff.");
  if (
    !review.channel.provider.trim() ||
    review.channel.genesisHash === review.archive.genesisHash ||
    evidence.channel.provider !== review.channel.provider ||
    evidence.channel.genesisHash !== review.channel.genesisHash ||
    !validSlot(review.channel.through.slot) ||
    evidence.channel.through.slot !== review.channel.through.slot ||
    evidence.channel.through.blockhash !== review.channel.through.blockhash
  )
    throw new Error("The private channel archive does not match the reviewed finality checkpoint.");
  address(review.channel.genesisHash);
  address(review.channel.through.blockhash);

  const mints = [...review.mints].sort((a, b) => ordered(a.mint, b.mint));
  if (!mints.length || new Set(mints.map(({ mint }) => mint)).size !== mints.length)
    throw new Error("Review each covered escrow mint exactly once.");
  if (evidence.gates.length !== mints.length * review.archive.providers.length)
    throw new Error("The supplied mint gate reads do not match the reviewed mint list.");

  const credits = new Map<string, LegacyCreditEvidence>();
  for (const credit of evidence.channel.credits) {
    if (
      typeof credit.sourceEventId !== "string" || credits.has(credit.sourceEventId) ||
      !validSlot(credit.slot) || credit.slot > review.channel.through.slot
    )
      throw new Error("A private credit is duplicated or outside the reviewed finality checkpoint.");
    credits.set(credit.sourceEventId, credit);
  }

  const usedTransactions = new Set<string>();
  const archivedSlots = new Set(evidence.archives[0].blocks.map(({ slot }) => slot));
  let verifiedDeposits = 0;
  const mintRecords = mints.map((mint) => {
    const scope = { programId: escrow.programId, instance: escrow.instance, instanceSeed: escrow.instanceSeed, mint: mint.mint };
    const channels = evidence.archives.map((archive) => archive.blocks.flatMap((block) =>
      block.transactions.flatMap((transaction, index) => readLegacyEscrowEvents(transaction, block.slot, index, scope)),
    ).sort(byPosition));
    const [events, mirror] = channels;
    if (!events || !mirror || JSON.stringify(events.map(eventRecord)) !== JSON.stringify(mirror.map(eventRecord)))
      throw new Error("Archive providers disagree on the legacy escrow events.");

    const selected = JSON.stringify(position(mint.pause));
    let pauseSeen = false;
    const matchedCredits = [];
    for (const event of events) {
      if (event.kind === "gate") {
        if (JSON.stringify(position(event)) === selected) {
          if (!event.depositsBlocked || event.withdrawalsBlocked)
            throw new Error("The reviewed pause must close deposits while allowing withdrawals.");
          pauseSeen = true;
        }
        if (pauseSeen && !event.depositsBlocked)
          throw new Error("A reviewed mint reopened after its recorded pause.");
        continue;
      }
      if (pauseSeen) throw new Error("A finalized deposit occurred after the reviewed pause.");
      const id = legacyDepositEventId(event);
      const credit = credits.get(id);
      if (!credit) throw new Error("A finalized escrow deposit lacks a verified private credit.");
      const signature = verifyLegacyDepositCredit(event, credit, mint);
      if (usedTransactions.has(signature))
        throw new Error("A private mint transaction was reused for multiple deposits.");
      credits.delete(id);
      usedTransactions.add(signature);
      matchedCredits.push([id, credit.slot, signature] as const);
      verifiedDeposits++;
    }
    if (!pauseSeen) throw new Error("The reviewed deposit pause is missing from the finalized archives.");
    return {
      mint: mint.mint,
      escrowMint: [mint.escrowTokenProgram, mint.escrowDecimals],
      recipientMint: [mint.channelMint, mint.mintAuthority, mint.tokenProgram],
      pause: position(mint.pause),
      gates: checkMintGate(mint, review, evidence, events, archivedSlots),
      events: events.map(eventRecord),
      credits: matchedCredits,
    };
  });
  if (credits.size) throw new Error("A private credit has no matching escrow deposit in the reviewed window.");

  const lower = [review.archive.lower.slot, review.archive.lower.blockhash];
  const upper = [review.archive.upper.slot, review.archive.upper.blockhash];
  const through = [review.channel.through.slot, review.channel.through.blockhash];
  return {
    format: "qubit-legacy-deposit-cutoff-v1" as const,
    escrowCutoffSlot: review.archive.upper.slot,
    channelCutoffSlot: review.channel.through.slot,
    verifiedDeposits,
    evidenceSha256: sha256(JSON.stringify({
      format: "qubit-legacy-deposit-cutoff-v1",
      escrow: [escrow.programId, escrow.instance, escrow.instanceSeed, escrow.releaseSha256],
      archive: [review.archive.genesisHash, review.archive.providers, lower, upper],
      blocks: evidence.archives[0].blocks.map(({ slot, blockhash }) => [slot, blockhash]),
      escrowCommittedSlot: evidence.escrowCommittedSlot,
      channel: [review.channel.provider, review.channel.genesisHash, through],
      mints: mintRecords,
    })),
  };
}

export function legacyDepositCutoverApprovalMessage(
  cutoff: ReturnType<typeof verifyLegacyDepositCutover>,
  snapshot: Snapshot,
): string {
  if (cutoff.format !== "qubit-legacy-deposit-cutoff-v1" ||
      !/^[a-f0-9]{64}$/.test(cutoff.evidenceSha256) ||
      snapshot.format !== "qubit-balance-snapshot-v2")
    throw new Error("A legacy cutoff and v2 migration snapshot are required for approval.");
  return "Solana Qubit legacy deposit cutover approval v1\n" + JSON.stringify({
    evidenceSha256: cutoff.evidenceSha256,
    snapshotSha256: sha256(snapshotMessage(snapshot)),
  });
}
