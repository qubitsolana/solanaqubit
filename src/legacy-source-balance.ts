import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { verifyWallet } from "./auth.js";
import { amount, digest, wallet } from "./domain.js";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import { address, validSlot } from "./legacy-mint-gate.js";
import type { LegacyWithdrawalCutoverReview } from "./legacy-withdrawal-cutover.js";
import {
  type MigrationReceiver,
  type MigrationSource,
  type Snapshot,
  snapshotMessage,
  validateReceiver,
  validateSource,
} from "./migration.js";
import { TOKEN_PROGRAM, tokenAddress } from "./vault.js";

const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const tokenPrograms = new Set([TOKEN_PROGRAM.toBase58(), token2022]);
const hexDigest = /^[a-f0-9]{64}$/;
const deploymentId = /^[a-f0-9]{32}$/;
const observerName = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const maxAccountDataBase64Length = 4 * Math.ceil((10 * 1024 * 1024) / 3);
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

type MintProfile = {
  channelMint: string;
  freezeAuthority: string | null;
  permanentDelegate: string | null;
  treasuryOwner: string;
};

type Fence = {
  deploymentId: string;
  writerEpoch: string;
  sourceReleaseSha256: string;
};

export type LegacySourceBalanceReview = Fence & {
  source: MigrationSource;
  receiver: MigrationReceiver;
  observers: readonly [{ name: string; signer: string }, { name: string; signer: string }];
  mintProfiles: MintProfile[];
};

type AccountRow = {
  address: string;
  owner: string;
  lamports: string;
  executable: boolean;
  data: string;
};

type InventoryIdentity = Fence & {
  genesisHash: string;
  tip: LegacyBlockAnchor;
};

export type LegacySourceInventory = InventoryIdentity & {
  accounts: AccountRow[];
};

export type LegacySourceBalanceEvidence = {
  inventory: LegacySourceInventory;
  attestations: { observer: string; signature: string }[];
};

type Account = Omit<AccountRow, "data" | "lamports"> & { data: Buffer; lamports: bigint };

function header(inventory: InventoryIdentity) {
  if (typeof inventory.deploymentId !== "string" || !deploymentId.test(inventory.deploymentId) ||
      typeof inventory.sourceReleaseSha256 !== "string" || !hexDigest.test(inventory.sourceReleaseSha256) ||
      !validSlot(inventory.tip?.slot))
    throw new Error("Pin the source release, database deployment, and committed block tip.");
  amount(inventory.writerEpoch);
  address(inventory.genesisHash);
  address(inventory.tip.blockhash);
  return [
    inventory.sourceReleaseSha256, inventory.deploymentId, inventory.writerEpoch,
    inventory.genesisHash, inventory.tip.slot, inventory.tip.blockhash,
  ] as const;
}

function accountRows(inventory: LegacySourceInventory) {
  if (!Array.isArray(inventory.accounts))
    throw new Error("Supply the complete frozen token account inventory.");
  const accounts = new Map<string, Account>();
  const hash = createHash("sha256");
  const sorted = [...inventory.accounts].sort((a, b) => compare(a?.address, b?.address));
  for (const row of sorted) {
    if (!row || typeof row.address !== "string" || typeof row.owner !== "string" ||
        typeof row.lamports !== "string" || typeof row.executable !== "boolean" ||
        typeof row.data !== "string" || row.data.length > maxAccountDataBase64Length)
      throw new Error("Invalid frozen account row.");
    address(row.address);
    address(row.owner);
    if (accounts.has(row.address)) throw new Error("Duplicate frozen account address.");
    const lamports = row.lamports === "0" ? 0n : amount(row.lamports);
    const data = Buffer.from(row.data, "base64");
    if (data.toString("base64") !== row.data)
      throw new Error("Use canonical base64 for frozen account data.");
    hash.update(JSON.stringify([row.address, row.owner, row.lamports, row.executable, row.data])).update("\n");
    accounts.set(row.address, { ...row, lamports, data });
  }
  return { accounts, rowsSha256: hash.digest("hex") };
}

function inventoryMessage(identity: ReturnType<typeof header>, rowsSha256: string, observer: string): string {
  if (typeof observer !== "string" || !observerName.test(observer))
    throw new Error("Invalid inventory observer name.");
  return "Solana Qubit frozen source inventory v1\n" +
    JSON.stringify({ observer, identity, rowsSha256 });
}

/** Sign only after independently measuring the complete, fenced source inventory. */
export function legacySourceInventoryMessage(inventory: LegacySourceInventory, observer: string): string {
  return inventoryMessage(header(inventory), accountRows(inventory).rowsSha256, observer);
}

function reviewedInventoryIdentity(
  paymentReview: LegacyWithdrawalCutoverReview,
  review: LegacySourceBalanceReview,
  inventory: LegacySourceInventory,
) {
  const { genesisHash, upper: tip } = paymentReview.channelArchive;
  const identity = header(inventory);
  if (JSON.stringify(identity) !== JSON.stringify(header({ ...review, genesisHash, tip })))
    throw new Error("The inventory differs from the reviewed source fence or block tip.");
  return identity;
}

function pinnedInventoryObservers(review: LegacySourceBalanceReview) {
  const { observers } = review;
  if (!Array.isArray(observers) || observers.length !== 2 ||
      new Set(observers.map(({ name }) => name)).size !== 2 ||
      new Set(observers.map(({ signer }) => wallet(signer))).size !== 2)
    throw new Error("Pin two distinct inventory observers and their signing keys.");
  return observers;
}

/** Prepare the source witness message for a reviewed observer and frozen checkpoint. */
export function legacySourceInventoryMessageForReview(
  paymentReview: LegacyWithdrawalCutoverReview,
  sourceReview: LegacySourceBalanceReview,
  inventory: LegacySourceInventory,
  observer: string,
): string {
  const identity = reviewedInventoryIdentity(paymentReview, sourceReview, inventory);
  if (!pinnedInventoryObservers(sourceReview).some(({ name }) => name === observer))
    throw new Error("Use a pinned source inventory observer.");
  return inventoryMessage(identity, accountRows(inventory).rowsSha256, observer);
}

function optionalKey(data: Buffer, offset: number): string | null {
  const tag = data.readUInt32LE(offset);
  if (tag === 0) return null;
  if (tag === 1) return new PublicKey(data.subarray(offset + 4, offset + 36)).toBase58();
  throw new Error("Invalid source token authority option.");
}

function mintSupply(account: Account | undefined, mint: LegacyWithdrawalCutoverReview["deposit"]["mints"][number], profile: MintProfile) {
  const is2022 = mint.tokenProgram === token2022;
  if (!account || account.lamports === 0n || account.executable || account.owner !== mint.tokenProgram ||
      account.data.length !== (is2022 ? 202 : 82))
    throw new Error("Missing or unsupported frozen mint account.");
  const { data } = account;
  if (data[45] !== 1 || data[44] !== mint.escrowDecimals ||
      optionalKey(data, 0) !== mint.mintAuthority || optionalKey(data, 46) !== profile.freezeAuthority)
    throw new Error("Frozen mint authority, decimals or initialization differs from review.");
  if (is2022 ? (
    data.subarray(82, 165).some((byte) => byte !== 0) ||
    data[165] !== 1 || data.readUInt16LE(166) !== 12 || data.readUInt16LE(168) !== 32 ||
    new PublicKey(data.subarray(170)).toBase58() !== profile.permanentDelegate
  ) : profile.permanentDelegate !== null)
    throw new Error("Unsupported permanent delegate or frozen mint extension profile.");
  return data.readBigUInt64LE(36);
}

function checkedHolding(row: Account, tokenProgram: string, channelMint: string) {
  const { data } = row;
  const is2022 = tokenProgram === token2022;
  if (row.executable || row.owner !== tokenProgram || data.length !== (is2022 ? 170 : 165) ||
      (is2022 && (data[165] !== 2 || data.readUInt16LE(166) !== 7 || data.readUInt16LE(168) !== 0)))
    throw new Error("Unsupported frozen token account extension or owner.");
  if (data[108] !== 1 && data[108] !== 2)
    throw new Error("Invalid frozen token account state.");
  const atoms = data.readBigUInt64LE(64);
  if (!atoms) return null;
  const owner = new PublicKey(data.subarray(32, 64));
  if (data[108] !== 1 || optionalKey(data, 72) !== null || data.readUInt32LE(109) !== 0 ||
      data.readBigUInt64LE(121) !== 0n || optionalKey(data, 129) !== null ||
      tokenAddress(owner, address(channelMint), address(tokenProgram)).toBase58() !== row.address)
    throw new Error("Positive frozen, delegated, native or non-associated holdings require separate reconciliation.");
  return { owner: wallet(owner.toBase58()), atoms };
}

function treasuryAddress(
  accounts: ReadonlyMap<string, Account>,
  profile: MintProfile,
  tokenProgram: string,
  withdrawalProgram: string,
  publicCutoff: number,
): string {
  const mint = address(profile.channelMint);
  const treasury = tokenAddress(address(profile.treasuryOwner), mint, address(tokenProgram));
  const [config, bump] = PublicKey.findProgramAddressSync(
    [Buffer.from("withdraw_config"), mint.toBuffer()], address(withdrawalProgram),
  );
  const row = accounts.get(config.toBase58());
  if (!row || row.lamports === 0n || row.executable || row.owner !== withdrawalProgram ||
      row.data.length !== 90 || row.data[0] !== bump || row.data[89] !== 0 ||
      row.data.readBigUInt64LE(9) > BigInt(publicCutoff) ||
      !row.data.subarray(17, 49).equals(address(profile.treasuryOwner).toBuffer()) ||
      !row.data.subarray(49, 81).equals(treasury.toBuffer()))
    throw new Error("Frozen withdrawal config or treasury differs from review.");
  return treasury.toBase58();
}

export function reconcileLegacySourceBalances(
  paymentReview: LegacyWithdrawalCutoverReview,
  review: LegacySourceBalanceReview,
  evidence: LegacySourceBalanceEvidence,
  snapshot: Snapshot,
) {
  const { inventory, attestations } = evidence;
  const identity = reviewedInventoryIdentity(paymentReview, review, inventory);
  const observers = pinnedInventoryObservers(review);
  if (!Array.isArray(attestations) || attestations.length !== observers.length)
    throw new Error("Pin two distinct inventory observers and their signing keys.");
  const { accounts, rowsSha256 } = accountRows(inventory);
  for (const observer of observers) {
    const signed = attestations.find((entry) => entry?.observer === observer.name);
    if (!signed || !verifyWallet(observer.signer, inventoryMessage(identity, rowsSha256, observer.name), signed.signature))
      throw new Error("The frozen source inventory is missing a valid observer signature.");
  }

  validateSource(review.source);
  validateReceiver(review.receiver);
  validateSource(snapshot?.source);
  validateReceiver(snapshot?.receiver);
  if (snapshot.format !== "qubit-balance-snapshot-v2" || !Array.isArray(snapshot.balances) ||
      snapshot.balances.length > 100000 || typeof snapshot.createdAt !== "string" ||
      !Number.isFinite(Date.parse(snapshot.createdAt)) || review.source.ledgerId === review.receiver.ledgerId)
    throw new Error("Supply a valid v2 snapshot for a separate receiving ledger.");
  const { mints: reviewedMints } = paymentReview.deposit;
  const profiles = new Map(review.mintProfiles.map((profile) => [profile.channelMint, profile]));
  if (!reviewedMints.length || profiles.size !== review.mintProfiles.length ||
      profiles.size !== reviewedMints.length || review.receiver.assets.length !== reviewedMints.length ||
      new Set(reviewedMints.map(({ channelMint }) => channelMint)).size !== reviewedMints.length ||
      new Set(reviewedMints.map(({ mint }) => mint)).size !== reviewedMints.length)
    throw new Error("The frozen mint profiles and receiving assets must cover the complete payment review.");
  const mintStates = new Map(reviewedMints.map((mint) => {
    const profile = profiles.get(mint.channelMint);
    if (!profile || !tokenPrograms.has(mint.tokenProgram) ||
        !review.receiver.assets.some((asset) => asset.mint === mint.mint && asset.decimals === mint.escrowDecimals))
      throw new Error("The frozen mint profile or receiving mint differs from review.");
    if (profile.permanentDelegate !== null) address(profile.permanentDelegate);
    if (profile.freezeAuthority !== null) address(profile.freezeAuthority);
    const supply = mintSupply(accounts.get(mint.channelMint), mint, profile);
    const treasury = treasuryAddress(accounts, profile, mint.tokenProgram, paymentReview.withdrawalProgram.programId,
      paymentReview.escrowThrough.slot);
    const state = { mint, supply, treasury, treasuryAtoms: 0n, total: 0n, owners: 0 };
    return [mint.channelMint, state] as const;
  }));
  const expectedBalances: Snapshot["balances"] = [];
  for (const row of accounts.values()) {
    if (row.lamports === 0n || !tokenPrograms.has(row.owner) || mintStates.has(row.address) ||
        row.data.length < 32) continue;
    const state = mintStates.get(new PublicKey(row.data.subarray(0, 32)).toBase58());
    if (!state) continue;
    const holding = checkedHolding(row, state.mint.tokenProgram, state.mint.channelMint);
    if (!holding) continue;
    state.total += holding.atoms;
    if (row.address === state.treasury) state.treasuryAtoms = holding.atoms;
    else state.owners++;
    expectedBalances.push({ owner: holding.owner, mint: state.mint.mint, available: holding.atoms.toString() });
  }
  for (const state of mintStates.values()) {
    if (state.total !== state.supply)
      throw new Error("Frozen token holdings do not reconcile to the mint supply.");
  }
  if (snapshotMessage(snapshot) !== snapshotMessage({
    ...snapshot, source: review.source, receiver: review.receiver, balances: expectedBalances,
  }))
    throw new Error("The v2 snapshot differs from the reviewed receiver, source or exact frozen balances.");

  return {
    inventorySha256: digest({ identity, rowsSha256, observers: [...observers]
      .sort((a, b) => compare(a.name, b.name)).map(({ name, signer }) => [name, signer]) }),
    mints: [...mintStates.values()].map(({ mint, supply, treasuryAtoms, owners }) =>
      ({ mint: mint.mint, supply: supply.toString(), treasury: treasuryAtoms.toString(), owners }))
      .sort((a, b) => compare(a.mint, b.mint)),
  };
}

export function legacySourceBalanceApprovalMessage(
  evidenceSha256: string,
  inventorySha256: string,
  snapshot: Snapshot,
): string {
  if (!hexDigest.test(evidenceSha256) || !hexDigest.test(inventorySha256) ||
      snapshot.format !== "qubit-balance-snapshot-v2")
    throw new Error("Supply verified cutoff and inventory digests and a v2 migration snapshot.");
  return "Solana Qubit reconciled legacy balance cutover v1\n" + JSON.stringify({
    evidenceSha256,
    inventorySha256,
    snapshotSha256: createHash("sha256").update(snapshotMessage(snapshot)).digest("hex"),
  });
}
