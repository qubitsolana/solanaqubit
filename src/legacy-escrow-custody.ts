import { createHash } from "node:crypto";
import { verifyWallet } from "./auth.js";
import { amount, digest, wallet } from "./domain.js";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import {
  type LegacyEscrowBankAccount,
  readLegacyEscrowCustody,
} from "./legacy-escrow-bank.js";
import { type Snapshot, snapshotMessage } from "./migration.js";
import type { reconcileLegacySourceBalances } from "./legacy-source-balance.js";
import type {
  LegacyWithdrawalCutoverReview,
  verifyLegacyWithdrawalCutover,
} from "./legacy-withdrawal-cutover.js";

type Bank = {
  genesisHash: string;
  tip: LegacyBlockAnchor;
  accounts: LegacyEscrowBankAccount[];
};

export type LegacyEscrowCustodyReview = {
  observers: readonly [{ name: string; signer: string }, { name: string; signer: string }];
  mints: { mint: string; freezeAuthority: string | null; openingSupplyAtoms: string }[];
};

export type LegacyEscrowCustodyEvidence = {
  opening: Bank;
  closing: Bank;
  attestations: { observer: string; signature: string }[];
};

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const observerName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const hexDigest = /^[a-f0-9]{64}$/;
const atoms = (value: string) => value === "0" ? 0n : amount(value);

function accountMap(bank: Bank, genesisHash: string, anchor: LegacyBlockAnchor, mintCount: number) {
  if (!bank || bank.genesisHash !== genesisHash || bank.tip?.slot !== anchor.slot ||
      bank.tip?.blockhash !== anchor.blockhash || !Array.isArray(bank.accounts) ||
      bank.accounts.length !== 2 * mintCount)
    throw new Error("Supply the complete escrow accounts at the exact reviewed finalized bank.");
  const accounts = new Map(bank.accounts.map((row) => [row.address, row]));
  if (accounts.size !== bank.accounts.length)
    throw new Error("The escrow bank contains duplicate account addresses.");
  return accounts;
}

function bankFingerprint(bank: Bank, accounts: Map<string, LegacyEscrowBankAccount>) {
  return [
    bank.genesisHash, bank.tip.slot, bank.tip.blockhash,
    [...accounts.values()].sort((a, b) => compare(a.address, b.address))
      .map(({ address, owner, lamports, executable, data }) => [address, owner, lamports, executable, data]),
  ];
}

function collectCustody(
  payment: LegacyWithdrawalCutoverReview,
  review: LegacyEscrowCustodyReview,
  evidence: Pick<LegacyEscrowCustodyEvidence, "opening" | "closing">,
) {
  const { escrow, archive, mints } = payment.deposit;
  const profiles = new Map(review.mints.map((profile) => [profile.mint, profile]));
  if (!mints.length || profiles.size !== mints.length || profiles.size !== review.mints.length ||
      new Set(mints.map(({ mint }) => mint)).size !== mints.length)
    throw new Error("The custody review must include each reviewed escrow mint exactly once.");
  const openingAccounts = accountMap(evidence.opening, archive.genesisHash, archive.lower, mints.length);
  const closingAccounts = accountMap(evidence.closing, archive.genesisHash, payment.escrowThrough, mints.length);
  const custody = [...mints].sort((a, b) => compare(a.mint, b.mint)).map((entry) => {
    const profile = profiles.get(entry.mint);
    if (!profile) throw new Error("The custody profile does not match the reviewed escrow mint.");
    const params = {
      instance: escrow.instance, mint: entry.mint, decimals: entry.escrowDecimals,
      tokenProgram: entry.escrowTokenProgram, freezeAuthority: profile.freezeAuthority,
    };
    const openingAtoms = readLegacyEscrowCustody(params, openingAccounts);
    const closingAtoms = readLegacyEscrowCustody(params, closingAccounts);
    if (openingAtoms !== atoms(profile.openingSupplyAtoms))
      throw new Error("Opening private supply does not match finalized escrow custody.");
    return { mint: entry.mint, openingAtoms, closingAtoms, freezeAuthority: profile.freezeAuthority };
  });
  const { genesisHash, lower } = payment.channelArchive;
  const statement = {
    instance: escrow.instance,
    openingPrivate: [genesisHash, lower.slot, lower.blockhash],
    openingBoundary: "reviewed-no-unresolved-payments",
    mintProfiles: custody.map(({ mint, openingAtoms, freezeAuthority }) => [mint, openingAtoms.toString(), freezeAuthority]),
    openingEscrow: bankFingerprint(evidence.opening, openingAccounts),
    closingEscrow: bankFingerprint(evidence.closing, closingAccounts),
  };
  return { custody, observationsSha256: digest(statement) };
}

function observationMessage(observationsSha256: string, observer: string) {
  if (typeof observer !== "string" || !observerName.test(observer))
    throw new Error("Invalid escrow custody observer name.");
  return "Solana Qubit finalized escrow custody observation v1\n" +
    JSON.stringify({ observer, observationsSha256 });
}

/** Sign after independently observing both banks and reconciling the paired opening checkpoint. */
export function legacyEscrowCustodyObservationMessage(
  payment: LegacyWithdrawalCutoverReview,
  review: LegacyEscrowCustodyReview,
  evidence: Pick<LegacyEscrowCustodyEvidence, "opening" | "closing">,
  observer: string,
) {
  return observationMessage(collectCustody(payment, review, evidence).observationsSha256, observer);
}

export function reconcileLegacyEscrowCustody(
  payment: LegacyWithdrawalCutoverReview,
  cutoff: ReturnType<typeof verifyLegacyWithdrawalCutover>,
  inventory: ReturnType<typeof reconcileLegacySourceBalances>,
  review: LegacyEscrowCustodyReview,
  evidence: LegacyEscrowCustodyEvidence,
) {
  if (!cutoff.custodyWindowAligned)
    throw new Error("Recheck the payment cutoff with the paired custody window before reconciling custody.");
  const { custody, observationsSha256 } = collectCustody(payment, review, evidence);
  const { observers } = review;
  if (!Array.isArray(observers) || observers.length !== 2 ||
      new Set(observers.map(({ name }) => name)).size !== 2 ||
      new Set(observers.map(({ signer }) => wallet(signer))).size !== 2 ||
      !Array.isArray(evidence.attestations) || evidence.attestations.length !== 2)
    throw new Error("Pin two distinct escrow custody observers and their signing keys.");
  for (const observer of observers) {
    const signed = evidence.attestations.find((entry) => entry?.observer === observer.name);
    if (!signed || !verifyWallet(observer.signer, observationMessage(observationsSha256, observer.name), signed.signature))
      throw new Error("The finalized escrow evidence is missing a valid observer signature.");
  }
  const mints = custody.map(({ mint, openingAtoms, closingAtoms }) => {
    const flow = cutoff.flows.find((entry) => entry.mint === mint);
    const closingPrivate = inventory.mints.find((entry) => entry.mint === mint);
    if (!flow || !closingPrivate ||
        openingAtoms + BigInt(flow.depositedAtoms) - BigInt(flow.paidAtoms) !== closingAtoms ||
        atoms(closingPrivate.supply) !== closingAtoms)
      throw new Error("Finalized escrow custody differs from the verified payment flows or frozen liabilities.");
    return {
      mint, openingAtoms: openingAtoms.toString(), closingAtoms: closingAtoms.toString(),
      depositedAtoms: flow.depositedAtoms, paidAtoms: flow.paidAtoms,
    };
  });
  return {
    mints,
    custodySha256: digest({ observationsSha256, observers: [...observers]
      .sort((a, b) => compare(a.name, b.name)).map(({ name, signer }) => [name, signer]), mints }),
  };
}

export function legacyEscrowCustodyApprovalMessage(
  evidenceSha256: string, inventorySha256: string, custodySha256: string, snapshot: Snapshot,
) {
  if (![evidenceSha256, inventorySha256, custodySha256].every((value) => hexDigest.test(value)) ||
      snapshot.format !== "qubit-balance-snapshot-v2")
    throw new Error("Supply the verified cutoff, inventory and custody digests and v2 snapshot.");
  return "Solana Qubit reconciled legacy escrow custody cutover v1\n" + JSON.stringify({
    evidenceSha256, inventorySha256, custodySha256,
    snapshotSha256: createHash("sha256").update(snapshotMessage(snapshot)).digest("hex"),
  });
}
