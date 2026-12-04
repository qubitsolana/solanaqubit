import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { verifyWallet } from "./auth.js";
import { amount, digest, wallet } from "./domain.js";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import { readLegacyEscrowCustody, type LegacyEscrowBankAccount } from "./legacy-escrow-bank.js";
import type { LegacyEscrowCustodyEvidence, LegacyEscrowCustodyReview } from "./legacy-escrow-custody.js";
import { address, validSlot } from "./legacy-mint-gate.js";
import type { LegacyWithdrawalCutoverReview } from "./legacy-withdrawal-cutover.js";
import { validateReceiver, type MigrationReceiver } from "./migration.js";
import { discriminator } from "./vault.js";

export type LegacyReceivingCustodyBinding = {
  payment: LegacyWithdrawalCutoverReview;
  receiver: MigrationReceiver;
  through: LegacyBlockAnchor;
  custodyReview: LegacyEscrowCustodyReview;
  liabilities: readonly { mint: string; closingAtoms: string }[];
  vaultReview: { binaryByteLength: number; admin: string; operator: string };
  sourceProgramReview: { binaryByteLength: number; upgradeAuthority: string | null };
};

export type LegacyReceivingCustodyEvidence = LegacyEscrowCustodyEvidence;

type Bank = LegacyReceivingCustodyEvidence["opening"];
type BankPair = Pick<LegacyReceivingCustodyEvidence, "opening" | "closing">;
type Accounts = ReadonlyMap<string, LegacyEscrowBankAccount>;

const upgradeableLoader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const configuration = discriminator("account", "Configuration");
const assetPolicy = discriminator("account", "AssetPolicy");
const maxAccountBytes = 10 * 1024 * 1024;
const programDataOffset = 45;
const observerName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function exactBankAccounts(bank: Bank, genesisHash: string, anchor: LegacyBlockAnchor, count: number): Accounts {
  if (!bank || bank.genesisHash !== genesisHash || bank.tip?.slot !== anchor.slot ||
      bank.tip.blockhash !== anchor.blockhash || !Array.isArray(bank.accounts) || bank.accounts.length !== count ||
      bank.accounts.some((row) => !row || typeof row.address !== "string"))
    throw new Error("Supply complete receiving custody accounts at the exact reviewed finalized banks.");
  const accounts = new Map(bank.accounts.map((row) => [row.address, row]));
  if (accounts.size !== count) throw new Error("The receiving bank contains duplicate account addresses.");
  return accounts;
}

function accountData(
  accounts: Accounts, key: PublicKey, owner: PublicKey, executable: boolean, minBytes: number, maxBytes = minBytes,
): Buffer {
  const row = accounts.get(key.toBase58());
  if (!row || row.owner !== owner.toBase58() || row.executable !== executable ||
      typeof row.data !== "string" || row.data.length > 4 * Math.ceil(maxBytes / 3))
    throw new Error("A required receiving vault account is missing or misbound.");
  amount(row.lamports);
  const data = Buffer.from(row.data, "base64");
  if (data.length < minBytes || data.length > maxBytes || data.toString("base64") !== row.data)
    throw new Error("A receiving vault account has invalid bytes.");
  return data;
}

function verifyProgram(
  accounts: Accounts,
  slot: number,
  program: PublicKey,
  releaseSha256: string,
  review: LegacyReceivingCustodyBinding["sourceProgramReview"],
  label: "source escrow" | "receiving vault",
) {
  if (!review || !Number.isSafeInteger(review.binaryByteLength) || review.binaryByteLength <= 0 ||
      review.binaryByteLength > maxAccountBytes - programDataOffset)
    throw new Error(`Pin the exact ${label} artifact byte length.`);
  const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], upgradeableLoader);
  const deployed = accountData(accounts, program, upgradeableLoader, true, 36);
  if (deployed.readUInt32LE(0) !== 2 || !deployed.subarray(4).equals(programData.toBuffer()))
    throw new Error(`The ${label} program has an invalid loader link.`);

  const artifactEnd = programDataOffset + review.binaryByteLength;
  const code = accountData(accounts, programData, upgradeableLoader, false, artifactEnd, maxAccountBytes);
  if (code.readUInt32LE(0) !== 3 || code.readBigUInt64LE(4) > BigInt(slot))
    throw new Error(`The ${label} ProgramData is invalid for the reviewed bank.`);
  const authority = review.upgradeAuthority === null ? null : address(review.upgradeAuthority);
  const authorityMatches = authority === null
    ? code[12] === 0
    : code[12] === 1 && code.subarray(13, 45).equals(authority.toBuffer());
  if (!authorityMatches) throw new Error(`The ${label} ProgramData differs from the reviewed upgrade authority.`);
  if (createHash("sha256").update(code.subarray(programDataOffset, artifactEnd)).digest("hex") !== releaseSha256 ||
      code.subarray(artifactEnd).some((byte) => byte !== 0))
    throw new Error(`The ${label} code differs from the reviewed ${authority ? "" : "immutable "}artifact.`);
  return createHash("sha256").update(code).digest("hex");
}

export function legacyReceiverDepositsPaused(
  state: Buffer,
  receiver: MigrationReceiver,
  review: LegacyReceivingCustodyBinding["vaultReview"],
) {
  const program = address(receiver.programId);
  const config = address(receiver.configId);
  const admin = address(wallet(review.admin));
  const operator = address(wallet(review.operator));
  const [expectedConfig, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("config"), admin.toBuffer()], program,
  );
  if (state.length !== 106 || !expectedConfig.equals(config) || !state.subarray(0, 8).equals(configuration) ||
      !state.subarray(8, 40).equals(admin.toBuffer()) || !state.subarray(40, 72).equals(admin.toBuffer()) ||
      !state.subarray(72, 104).equals(operator.toBuffer()) || ![0, 1].includes(state[104]!) || state[105] !== bump)
    throw new Error("The receiving vault configuration differs from the reviewed admin, operator or PDA.");
  return state[104] === 1;
}

function verifyVault(
  accounts: Accounts, receiver: MigrationReceiver, review: LegacyReceivingCustodyBinding["vaultReview"],
) {
  const program = address(receiver.programId);
  const config = address(receiver.configId);
  const state = accountData(accounts, config, program, false, 106);
  if (!legacyReceiverDepositsPaused(state, receiver, review))
    throw new Error("The receiving vault deposits must be paused at the reviewed bank.");

  for (const { mint } of receiver.assets) {
    const mintKey = address(mint);
    const [policy, policyBump] = PublicKey.findProgramAddressSync(
      [Buffer.from("asset"), config.toBuffer(), mintKey.toBuffer()], program,
    );
    const state = accountData(accounts, policy, program, false, 74);
    if (!state.subarray(0, 8).equals(assetPolicy) || !state.subarray(8, 40).equals(config.toBuffer()) ||
        !state.subarray(40, 72).equals(mintKey.toBuffer()) || state[72] !== 1 || state[73] !== policyBump)
      throw new Error("The receiving vault asset policy is disabled or misbound.");
  }
}

function bankFingerprint(bank: Bank, accounts: Accounts) {
  const rows = [...accounts.values()].sort((a, b) => compare(a.address, b.address));
  const rowsHash = createHash("sha256");
  for (const { address, owner, lamports, executable, data } of rows) {
    const dataHash = createHash("sha256").update(data, "ascii").digest("hex");
    rowsHash.update(JSON.stringify([address, owner, lamports, executable, dataHash]));
  }
  return [bank.genesisHash, bank.tip.slot, bank.tip.blockhash, rowsHash.digest("hex")];
}

function collectCustody(binding: LegacyReceivingCustodyBinding, evidence: BankPair) {
  const { payment, receiver, through, custodyReview, liabilities, vaultReview, sourceProgramReview } = binding;
  validateReceiver(receiver);
  const { escrow, archive, mints: reviewedMints } = payment.deposit;
  const { escrowThrough: lower } = payment;
  if (receiver.genesisHash !== archive.genesisHash ||
      new Set([receiver.programId, receiver.configId, escrow.programId, escrow.instance]).size !== 4)
    throw new Error("Pin distinct source and receiving vaults on the reviewed network.");
  if (!validSlot(lower.slot) || !validSlot(through.slot) || through.slot <= lower.slot)
    throw new Error("Pin advancing finalized receiving custody checkpoints.");
  address(lower.blockhash);
  address(through.blockhash);
  const profiles = new Map(custodyReview.mints.map((entry) => [entry.mint, entry]));
  const amounts = new Map(liabilities.map((entry) => [entry.mint, entry.closingAtoms]));
  const assets = new Map(receiver.assets.map((entry) => [entry.mint, entry.decimals]));
  const count = reviewedMints.length;
  if (!count || new Set(reviewedMints.map(({ mint }) => mint)).size !== count ||
      profiles.size !== count || custodyReview.mints.length !== count ||
      amounts.size !== count || liabilities.length !== count || assets.size !== count)
    throw new Error("Receiving custody requires exact coverage of every reviewed escrow mint.");

  const opening = exactBankAccounts(evidence.opening, archive.genesisHash, lower, 4 * count + 5);
  const closing = exactBankAccounts(evidence.closing, archive.genesisHash, through, 4 * count + 5);
  const receiverProgram = address(receiver.programId);
  const immutableReceiver = { binaryByteLength: vaultReview.binaryByteLength, upgradeAuthority: null };
  if (verifyProgram(opening, lower.slot, receiverProgram, receiver.releaseSha256, immutableReceiver, "receiving vault") !==
      verifyProgram(closing, through.slot, receiverProgram, receiver.releaseSha256, immutableReceiver, "receiving vault"))
    throw new Error("Receiving vault ProgramData changed during the migration interval.");
  const sourceProgram = address(escrow.programId);
  if (verifyProgram(opening, lower.slot, sourceProgram, escrow.releaseSha256, sourceProgramReview, "source escrow") !==
      verifyProgram(closing, through.slot, sourceProgram, escrow.releaseSha256, sourceProgramReview, "source escrow"))
    throw new Error("Source escrow ProgramData changed during the migration interval.");
  verifyVault(opening, receiver, vaultReview);
  verifyVault(closing, receiver, vaultReview);

  const mints = [...reviewedMints].sort((a, b) => compare(a.mint, b.mint)).map((entry) => {
    const profile = profiles.get(entry.mint);
    const liabilityAtoms = amounts.get(entry.mint);
    if (!profile || liabilityAtoms === undefined || assets.get(entry.mint) !== entry.escrowDecimals)
      throw new Error("The receiving custody asset differs from the reviewed escrow mint.");
    const expected = liabilityAtoms === "0" ? 0n : amount(liabilityAtoms);
    const params = {
      mint: entry.mint, decimals: entry.escrowDecimals,
      tokenProgram: entry.escrowTokenProgram, freezeAuthority: profile.freezeAuthority,
    };
    const source = { ...params, instance: escrow.instance };
    const destination = { ...params, instance: receiver.configId };
    const openingSource = readLegacyEscrowCustody(source, opening);
    const openingReceiver = readLegacyEscrowCustody(destination, opening);
    const closingSource = readLegacyEscrowCustody(source, closing);
    const closingReceiver = readLegacyEscrowCustody(destination, closing);
    if (openingSource !== expected || openingReceiver !== 0n ||
        closingSource !== 0n || closingReceiver !== expected)
      throw new Error("The paired receiving banks do not show an exact transfer of the frozen escrow liabilities.");
    return {
      mint: entry.mint, liabilityAtoms, freezeAuthority: profile.freezeAuthority, decimals: entry.escrowDecimals,
      openingSourceAtoms: openingSource.toString(), openingReceiverAtoms: openingReceiver.toString(),
      closingSourceAtoms: closingSource.toString(), closingReceiverAtoms: closingReceiver.toString(),
    };
  });
  const observationsSha256 = digest({
    sourceEscrow: [escrow.programId, escrow.instance, escrow.instanceSeed, escrow.releaseSha256],
    sourceProgram: [sourceProgramReview.binaryByteLength, sourceProgramReview.upgradeAuthority],
    receiver: [receiver.ledgerId, receiver.genesisHash, receiver.programId, receiver.configId, receiver.releaseSha256],
    vault: [vaultReview.binaryByteLength, vaultReview.admin, vaultReview.operator],
    mints,
    opening: bankFingerprint(evidence.opening, opening),
    closing: bankFingerprint(evidence.closing, closing),
  });
  return { observationsSha256, mints };
}

function observationMessage(observationsSha256: string, observer: string) {
  if (typeof observer !== "string" || !observerName.test(observer)) throw new Error("Invalid custody observer name.");
  return "Solana Qubit finalized receiving vault custody observation v1\n" +
    JSON.stringify({ observer, observationsSha256 });
}

/** Sign after independently observing the exact finalized custody accounts at both banks. */
export function legacyReceivingCustodyObservationMessage(
  binding: LegacyReceivingCustodyBinding, evidence: BankPair, observer: string,
): string {
  return observationMessage(collectCustody(binding, evidence).observationsSha256, observer);
}

export function verifyLegacyReceivingCustody(
  binding: LegacyReceivingCustodyBinding, evidence: LegacyReceivingCustodyEvidence,
) {
  const { observers } = binding.custodyReview;
  if (!Array.isArray(observers) || observers.length !== 2 ||
      new Set(observers.map(({ name }) => name)).size !== 2 ||
      new Set(observers.map(({ signer }) => wallet(signer))).size !== 2 ||
      !Array.isArray(evidence.attestations) || evidence.attestations.length !== 2)
    throw new Error("Pin two distinct receiving custody observers and signing keys.");
  const { observationsSha256, mints } = collectCustody(binding, evidence);
  for (const { name, signer } of observers) {
    const signed = evidence.attestations.find((entry) => entry?.observer === name);
    if (!signed || !verifyWallet(signer, observationMessage(observationsSha256, name), signed.signature))
      throw new Error("The receiving custody evidence is missing a valid observer signature.");
  }
  return {
    mints,
    receivingCustodySha256: digest({ observationsSha256, observers: [...observers]
      .sort((a, b) => compare(a.name, b.name)).map(({ name, signer }) => [name, signer]) }),
  };
}
