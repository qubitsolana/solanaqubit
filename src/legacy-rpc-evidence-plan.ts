import { PublicKey } from "@solana/web3.js";
import type { LegacyBlockAnchor } from "./legacy-cutover-archive.js";
import { address, validSlot } from "./legacy-mint-gate.js";
import type { LegacyPaymentMigrationReview } from "./legacy-payment-migration.js";
import type { LegacyArchiveScope } from "./legacy-rpc-archive.js";
import type { LegacyRpcBankScope } from "./legacy-rpc-bank.js";
import { TOKEN_PROGRAM, tokenAddress } from "./vault.js";

export const legacyArchiveCaptureStages = [
  "public-cutoff", "private-cutoff", "custody-transfer", "activation-window",
] as const;
export const legacyBankCaptureStages = [
  "escrow-open", "escrow-cutoff", "receiving-open", "receiving-close", "activation-close",
] as const;
export type LegacyArchiveCaptureStage = typeof legacyArchiveCaptureStages[number];
export type LegacyBankCaptureStage = typeof legacyBankCaptureStages[number];

const upgradeableLoader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

function anchor(value: LegacyBlockAnchor | undefined): LegacyBlockAnchor {
  if (!value || !validSlot(value.slot) || typeof value.blockhash !== "string")
    throw new Error("Pin a valid finalized capture checkpoint.");
  address(value.blockhash);
  return { slot: value.slot, blockhash: value.blockhash };
}

function advancing(lower: LegacyBlockAnchor, upper: LegacyBlockAnchor): void {
  if (upper.slot <= lower.slot || upper.blockhash === lower.blockhash)
    throw new Error("The upper capture checkpoint must extend the lower checkpoint.");
}

function activationTip(review: LegacyPaymentMigrationReview, fresh: LegacyBlockAnchor | undefined) {
  const transfer = anchor(review.transfer.through);
  advancing(anchor(review.payment.escrowThrough), transfer);
  const tip = anchor(fresh);
  advancing(transfer, tip);
  return tip;
}

/** Match the archive interval that the corresponding migration verifier consumes. */
export function deriveLegacyArchiveCaptureScope(
  review: LegacyPaymentMigrationReview,
  stage: LegacyArchiveCaptureStage,
  fresh?: LegacyBlockAnchor,
): LegacyArchiveScope {
  const { payment, source, transfer } = review;
  const archive = stage === "private-cutoff" ? payment.channelArchive : payment.deposit.archive;
  if (!legacyArchiveCaptureStages.includes(stage) || (stage !== "activation-window" && fresh !== undefined))
    throw new Error("Use a reviewed archive capture stage. Only activation takes a fresh checkpoint.");
  const { providers, genesisHash } = archive;
  if (!Array.isArray(providers) || providers.length !== 2 ||
      [...providers].some((provider) => typeof provider !== "string" || !provider || provider.trim() !== provider) ||
      providers[0].toLowerCase() === providers[1].toLowerCase())
    throw new Error("Pin two distinct capture providers.");
  address(genesisHash);

  let lower: LegacyBlockAnchor;
  let upper: LegacyBlockAnchor;
  switch (stage) {
    case "public-cutoff":
      lower = anchor(archive.lower);
      upper = anchor(payment.escrowThrough);
      break;
    case "private-cutoff":
      lower = anchor(archive.lower);
      upper = anchor(archive.upper);
      break;
    case "custody-transfer":
      lower = anchor(payment.escrowThrough);
      upper = anchor(transfer.through);
      break;
    case "activation-window":
      lower = anchor(transfer.through);
      upper = activationTip(review, fresh);
      break;
  }
  if ((stage === "custody-transfer" || stage === "activation-window") && source.receiver.genesisHash !== genesisHash)
    throw new Error("Receiving custody must use the reviewed public network.");
  advancing(lower, upper);
  return { providers: [providers[0], providers[1]], genesisHash, lower, upper };
}

/** Derive only the exact custody accounts consumed by the reviewed bank verifier. */
export function deriveLegacyBankCaptureScope(
  review: LegacyPaymentMigrationReview,
  stage: LegacyBankCaptureStage,
  fresh?: LegacyBlockAnchor,
): LegacyRpcBankScope {
  if (!legacyBankCaptureStages.includes(stage) || (stage !== "activation-close" && fresh !== undefined))
    throw new Error("Use a reviewed custody capture stage. Only activation takes a fresh checkpoint.");
  const { payment, source: { receiver }, transfer, receivingVault } = review;
  const { archive, escrow, mints } = payment.deposit;
  const { genesisHash } = archive;
  const lower = anchor(archive.lower);
  const cutoff = anchor(payment.escrowThrough);
  address(genesisHash);
  advancing(lower, cutoff);

  const sourceProgram = address(escrow.programId);
  const [instance] = PublicKey.findProgramAddressSync(
    [Buffer.from("instance"), address(escrow.instanceSeed).toBuffer()], sourceProgram,
  );
  if (instance.toBase58() !== escrow.instance || !mints.length ||
      mints.some(({ escrowTokenProgram }) => escrowTokenProgram !== TOKEN_PROGRAM.toBase58()))
    throw new Error("Pin the legacy escrow instance and its reviewed classic SPL mints.");
  const mintKeys = mints.map(({ mint }) => address(mint));
  const addresses = mintKeys.flatMap((mint) => [mint.toBase58(), tokenAddress(instance, mint).toBase58()]);
  const escrowOnly = stage === "escrow-open" || stage === "escrow-cutoff";
  let tip = stage === "escrow-open" ? lower : cutoff;
  if (!escrowOnly) {
    const receivingProgram = address(receiver.programId);
    const [config] = PublicKey.findProgramAddressSync(
      [Buffer.from("config"), address(receivingVault.admin).toBuffer()], receivingProgram,
    );
    const roles = [escrow.instance, escrow.programId, receiver.programId, receiver.configId];
    const assets = new Map(receiver.assets.map(({ mint, decimals }) => [mint, decimals]));
    if (receiver.genesisHash !== genesisHash || config.toBase58() !== receiver.configId ||
        new Set(roles).size !== roles.length || assets.size !== mints.length || receiver.assets.length !== mints.length ||
        mints.some(({ mint, escrowDecimals }) => assets.get(mint) !== escrowDecimals))
      throw new Error("Pin the distinct reviewed receiving vault and the complete reviewed asset set.");
    addresses.push(config.toBase58());
    for (const program of [sourceProgram, receivingProgram]) {
      const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], upgradeableLoader);
      addresses.push(program.toBase58(), programData.toBase58());
    }
    for (const mint of mintKeys) {
      const [policy] = PublicKey.findProgramAddressSync(
        [Buffer.from("asset"), config.toBuffer(), mint.toBuffer()], receivingProgram,
      );
      addresses.push(tokenAddress(config, mint).toBase58(), policy.toBase58());
    }
    if (stage === "receiving-close") {
      tip = anchor(transfer.through);
      advancing(cutoff, tip);
    }
    if (stage === "activation-close") tip = activationTip(review, fresh);
  }
  if (new Set(addresses).size !== addresses.length)
    throw new Error("The reviewed custody capture accounts must be distinct.");
  return { genesisHash, tip, addresses: addresses.sort() };
}
