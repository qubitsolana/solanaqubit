import { createHash } from "node:crypto";
import { MAX_AMOUNT } from "./domain.js";
import { type Snapshot, snapshotMessage } from "./migration.js";
import {
  type LegacyArchiveWitness,
  type LegacyBlockAnchor,
  verifyLegacyCutoverArchive,
} from "./legacy-cutover-archive.js";
import {
  legacyDepositEventId,
  readLegacyMintSourceEvent,
  verifyLegacyWithdrawalRemint,
} from "./legacy-deposit-credit.js";
import {
  type LegacyDepositCutoverEvidence,
  type LegacyDepositCutoverReview,
  verifyLegacyDepositCutover,
} from "./legacy-deposit-cutover.js";
import { type LegacyEscrowEvent, readLegacyEscrowEvents } from "./legacy-escrow-events.js";
import {
  type LegacyEventPosition,
  type LegacyMintGateWitness,
  address,
  byPosition,
  checkMintGate,
  position,
  validSlot,
} from "./legacy-mint-gate.js";
import { readLegacyReleaseEvents } from "./legacy-release-proof.js";
import { readLegacyWithdrawalEvents } from "./legacy-withdrawal-events.js";

type Witnesses = readonly [LegacyArchiveWitness, LegacyArchiveWitness];
type Release = ReturnType<typeof readLegacyReleaseEvents>[number];
type Burn = ReturnType<typeof readLegacyWithdrawalEvents>[number];

export type LegacyWithdrawalCutoverReview = {
  deposit: LegacyDepositCutoverReview;
  escrowThrough: LegacyBlockAnchor;
  escrowPriorNonceCeiling: string;
  channelArchive: Parameters<typeof verifyLegacyCutoverArchive>[1];
  withdrawalProgram: { programId: string; releaseSha256: string };
  releasePauses: { mint: string; pause: LegacyEventPosition }[];
  nonces: { sourceEventId: string; nonce: string }[];
};

export type LegacyWithdrawalCutoverEvidence = {
  escrowArchives: Witnesses;
  channelArchives: Witnesses;
  deposit: Omit<LegacyDepositCutoverEvidence, "archives">;
  releaseGates: LegacyMintGateWitness[];
  withdrawalCommittedSlot: number;
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function records<T>(
  witness: LegacyArchiveWitness,
  read: (transaction: unknown, slot: number, index: number) => T[],
): T[] {
  return witness.blocks.flatMap((block) =>
    block.transactions.flatMap((transaction, index) => read(transaction, block.slot, index)),
  );
}

function agreed<T>(
  witnesses: Witnesses,
  read: (transaction: unknown, slot: number, index: number) => T[],
  describe: (record: T) => unknown = (record) => record,
): readonly [T[], T[]] {
  const left = records(witnesses[0], read);
  const right = records(witnesses[1], read);
  if (JSON.stringify(left.map(describe)) !== JSON.stringify(right.map(describe)))
    throw new Error("Archive witnesses disagree on withdrawal evidence.");
  return [left, right];
}

function gateRecord(event: LegacyEscrowEvent) {
  return event.kind === "gate"
    ? ["gate", ...position(event), event.depositsBlocked, event.withdrawalsBlocked]
    : ["deposit", ...position(event), event.user, event.recipient, event.amount];
}

function releaseRecord(release: Release) {
  return [...position(release), release.nonce, release.initiator, release.recipient, release.amount];
}

function burnRecord(burn: Burn) {
  return [...position(burn), burn.initiator, burn.recipient, burn.amount];
}

function snapshotAt(witness: LegacyArchiveWitness, through: LegacyBlockAnchor): LegacyArchiveWitness {
  return { ...witness, blocks: witness.blocks.filter(({ slot }) => slot <= through.slot) };
}

function checkNonces(review: LegacyWithdrawalCutoverReview) {
  function nonceAtoms(value: string): bigint {
    if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > MAX_AMOUNT)
      throw new Error("Use canonical u64 nonces in the reviewed release history.");
    return BigInt(value);
  }
  const ceiling = nonceAtoms(review.escrowPriorNonceCeiling);
  const result = new Map<string, string>();
  const used = new Set<string>();
  for (const { sourceEventId, nonce } of review.nonces) {
    address(sourceEventId);
    if (nonceAtoms(nonce) <= ceiling || result.has(sourceEventId) || used.has(nonce))
      throw new Error("Each reviewed burn must have a distinct canonical release nonce above the reconciled baseline.");
    result.set(sourceEventId, nonce);
    used.add(nonce);
  }
  return result;
}

function checkReleasePause(
  depositPause: LegacyEventPosition,
  releasePause: LegacyEventPosition,
  events: LegacyEscrowEvent[],
  releases: Release[],
): void {
  if (byPosition(depositPause, releasePause) >= 0)
    throw new Error("The release pause must follow the deposit pause.");
  const selected = events.find((item) =>
    JSON.stringify(position(item)) === JSON.stringify(position(releasePause)),
  );
  if (selected?.kind !== "gate" || !selected.depositsBlocked || !selected.withdrawalsBlocked)
    throw new Error("The reviewed final pause must close both escrow gates.");
  for (const event of events) {
    if (byPosition(event, depositPause) <= 0) continue;
    if (event.kind !== "gate" || !event.depositsBlocked)
      throw new Error("Deposit admission changed after the reconciled deposit pause.");
    if (byPosition(event, releasePause) > 0 && !event.withdrawalsBlocked)
      throw new Error("A reviewed withdrawal gate reopened after its final pause.");
  }
  if (releases.some((release) => byPosition(release, releasePause) > 0))
    throw new Error("An escrow payout occurred after the reviewed release pause.");
}

export function verifyLegacyWithdrawalCutover(
  review: LegacyWithdrawalCutoverReview,
  evidence: LegacyWithdrawalCutoverEvidence,
  { alignCustodyWindow = false }: { alignCustodyWindow?: boolean } = {},
) {
  const depositReview = review.deposit;
  const escrowArchive = { ...depositReview.archive, upper: review.escrowThrough };
  verifyLegacyCutoverArchive(evidence.escrowArchives, escrowArchive);
  verifyLegacyCutoverArchive(evidence.channelArchives, review.channelArchive);
  const cutoff = verifyLegacyDepositCutover(depositReview, {
    ...evidence.deposit,
    archives: [
      snapshotAt(evidence.escrowArchives[0], depositReview.archive.upper),
      snapshotAt(evidence.escrowArchives[1], depositReview.archive.upper),
    ],
  });
  if (
    review.channelArchive.genesisHash !== depositReview.channel.genesisHash ||
    ![review.channelArchive.lower, ...evidence.channelArchives[0].blocks].some(
      ({ slot, blockhash }) => slot === depositReview.channel.through.slot &&
        blockhash === depositReview.channel.through.blockhash,
    )
  )
    throw new Error("The withdrawal archive does not contain the reviewed deposit credit checkpoint.");
  if (alignCustodyWindow && evidence.deposit.channel.credits.some(
    ({ slot }) => slot <= review.channelArchive.lower.slot,
  ))
    throw new Error("A public-window deposit was privately credited at or before the opening custody checkpoint.");
  address(review.withdrawalProgram.programId);
  if (typeof review.withdrawalProgram.releaseSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(review.withdrawalProgram.releaseSha256))
    throw new Error("Pin the reviewed private withdrawal program release.");
  if (evidence.deposit.escrowCommittedSlot < escrowArchive.upper.slot ||
      !validSlot(evidence.withdrawalCommittedSlot) ||
      evidence.withdrawalCommittedSlot < review.channelArchive.upper.slot)
    throw new Error("Both indexers must have committed through their reviewed cutoffs.");

  const escrow = depositReview.escrow;
  const mints = [...depositReview.mints].sort((a, b) => a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0);
  const channelMints = new Set(mints.map(({ channelMint }) => channelMint));
  if (channelMints.size !== mints.length)
    throw new Error("Each reviewed escrow mint must have its own private mint.");
  const releasePauses = new Map(review.releasePauses.map(({ mint, pause }) => [mint, pause]));
  if (releasePauses.size !== mints.length || review.releasePauses.length !== mints.length ||
      evidence.releaseGates.length !== 2 * mints.length)
    throw new Error("Review one final release pause and two gate reads per covered mint.");
  const nonces = checkNonces(review);
  const archivedSlots = new Set(evidence.escrowArchives[0].blocks.map(({ slot }) => slot));

  const depositCredits = new Map(evidence.deposit.channel.credits.map((credit) => [
    credit.sourceEventId,
    { slot: credit.slot, mint: readLegacyMintSourceEvent(credit.transaction) },
  ]));
  const [credits, mirroredCredits] = agreed(
    evidence.channelArchives,
    (transaction, slot, index) => {
      const mint = readLegacyMintSourceEvent(transaction, channelMints);
      return mint ? [{ sourceEventId: mint.sourceEventId, mint, slot, index, transaction }] : [];
    },
    ({ mint, slot, index }) => [mint, slot, index],
  );
  const remintById = new Map<string, { record: typeof credits[number]; mirror: typeof credits[number] }>();
  for (const [index, credit] of credits.entries()) {
    const id = credit.sourceEventId;
    if (credit.mint.kind === "remint") {
      if (remintById.has(id)) throw new Error("The private archive repeats a withdrawal remint.");
      remintById.set(id, { record: credit, mirror: mirroredCredits[index]! });
      continue;
    }
    const approved = depositCredits.get(id);
    if (approved?.slot !== credit.slot || JSON.stringify(approved.mint) !== JSON.stringify(credit.mint))
      throw new Error("The private archive contains an extra or changed deposit credit.");
    depositCredits.delete(id);
  }
  if ([...depositCredits.values()].some(({ slot }) => slot > review.channelArchive.lower.slot))
    throw new Error("The private archive omits a deposit credit inside the reviewed window.");

  const depositTotals = new Map(cutoff.flows.map(({ mint, depositedAtoms }) => [mint, depositedAtoms]));
  const flows: { mint: string; depositedAtoms: string; paidAtoms: string }[] = [];
  let paidWithdrawals = 0;
  let refundedWithdrawals = 0;
  const perMint = mints.map((mint) => {
    const releasePause = releasePauses.get(mint.mint);
    if (!releasePause || releasePause.slot < depositReview.archive.upper.slot)
      throw new Error("The release pause is missing or predates the reconciled deposit cutoff.");
    const escrowScope = {
      programId: escrow.programId,
      instance: escrow.instance,
      instanceSeed: escrow.instanceSeed,
      mint: mint.mint,
    };
    const [gates] = agreed(evidence.escrowArchives,
      (transaction, slot, index) => readLegacyEscrowEvents(transaction, slot, index, escrowScope),
      gateRecord,
    );
    const [releases] = agreed(evidence.escrowArchives,
      (transaction, slot, index) => readLegacyReleaseEvents(transaction, slot, index, {
        ...escrowScope, tokenProgram: mint.escrowTokenProgram,
      }),
      releaseRecord,
    );
    checkReleasePause(mint.pause, releasePause, gates, releases);
    const gateReads = checkMintGate(
      { ...mint, pause: releasePause }, escrow, escrowArchive.providers,
      evidence.releaseGates, gates, archivedSlots, true,
    );

    const [burns] = agreed(evidence.channelArchives,
      (transaction, slot, index) => readLegacyWithdrawalEvents(transaction, slot, index, {
        programId: review.withdrawalProgram.programId,
        mint: mint.channelMint,
        tokenProgram: mint.tokenProgram,
      }),
      burnRecord,
    );
    const releasesByNonce = new Map(releases.map((release) => [release.nonce, release]));
    if (releasesByNonce.size !== releases.length)
      throw new Error("The escrow archive repeats a release nonce.");

    let paidAtoms = 0n;
    const withdrawals = burns.map((burn) => {
      const id = legacyDepositEventId(burn);
      const nonce = nonces.get(id);
      if (nonce === undefined) throw new Error("A finalized burn lacks its reviewed release nonce.");
      nonces.delete(id);
      const release = releasesByNonce.get(nonce);
      const remint = remintById.get(id);
      if (release && remint) throw new Error("A withdrawal has both a finalized payout and refund.");
      if (release) {
        if (
          release.initiator !== burn.initiator || release.recipient !== burn.recipient ||
          release.amount !== burn.amount
        )
          throw new Error("The finalized escrow payout differs from its approved burn.");
        releasesByNonce.delete(nonce);
        paidAtoms += BigInt(release.amount);
        paidWithdrawals++;
        return [id, nonce, burnRecord(burn), "paid", releaseRecord(release)];
      }
      if (!remint) throw new Error("A finalized burn lacks a verified payout or refund.");
      const { record, mirror } = remint;
      if (record.slot < burn.slot || (record.slot === burn.slot && record.index <= burn.transactionIndex))
        throw new Error("The private refund must follow its burn.");
      const signature = verifyLegacyWithdrawalRemint(burn, record, mint);
      if (signature !== verifyLegacyWithdrawalRemint(burn, mirror, mint))
        throw new Error("Private archives disagree on the verified refund.");
      remintById.delete(id);
      refundedWithdrawals++;
      return [id, nonce, burnRecord(burn), "refunded", [record.slot, record.index, signature]];
    });
    if (releasesByNonce.size)
      throw new Error("The escrow archive contains a payout without a reviewed burn in the window.");
    flows.push({ mint: mint.mint, depositedAtoms: depositTotals.get(mint.mint)!, paidAtoms: paidAtoms.toString() });
    return { mint: mint.mint, releasePause: position(releasePause), gateReads, withdrawals };
  });

  if (nonces.size || remintById.size)
    throw new Error("A reviewed nonce or finalized refund has no matching burn in the window.");

  return {
    format: "qubit-legacy-payment-cutoff-v1" as const,
    escrowCutoffSlot: escrowArchive.upper.slot,
    channelCutoffSlot: review.channelArchive.upper.slot,
    verifiedDeposits: cutoff.verifiedDeposits,
    paidWithdrawals,
    refundedWithdrawals,
    custodyWindowAligned: alignCustodyWindow,
    flows,
    evidenceSha256: sha256(JSON.stringify({
      format: "qubit-legacy-payment-cutoff-v1",
      ...(alignCustodyWindow ? { alignCustodyWindow: true } : {}),
      depositCutoff: cutoff.evidenceSha256,
      escrowPriorNonceCeiling: review.escrowPriorNonceCeiling,
      escrowBlocks: evidence.escrowArchives[0].blocks.map(({ slot, blockhash }) => [slot, blockhash]),
      channelArchive: [
        review.channelArchive.genesisHash,
        review.channelArchive.providers,
        [review.channelArchive.lower.slot, review.channelArchive.lower.blockhash],
        [review.channelArchive.upper.slot, review.channelArchive.upper.blockhash],
      ],
      channelBlocks: evidence.channelArchives[0].blocks.map(({ slot, blockhash }) => [slot, blockhash]),
      withdrawalProgram: [review.withdrawalProgram.programId, review.withdrawalProgram.releaseSha256],
      indexers: [evidence.deposit.escrowCommittedSlot, evidence.withdrawalCommittedSlot],
      mints: perMint,
    })),
  };
}

export function legacyWithdrawalCutoverApprovalMessage(
  result: ReturnType<typeof verifyLegacyWithdrawalCutover>,
  snapshot: Snapshot,
): string {
  if (result.format !== "qubit-legacy-payment-cutoff-v1" ||
      !/^[a-f0-9]{64}$/.test(result.evidenceSha256) ||
      snapshot.format !== "qubit-balance-snapshot-v2")
    throw new Error("A legacy payment cutoff and v2 migration snapshot are required for approval.");
  return "Solana Qubit legacy payment cutover approval v1\n" + JSON.stringify({
    evidenceSha256: result.evidenceSha256,
    snapshotSha256: sha256(snapshotMessage(snapshot)),
  });
}
