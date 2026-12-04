import { createHash } from "node:crypto";
import { PublicKey, SystemProgram, type AccountInfo, type Connection } from "@solana/web3.js";
import { discriminator, tokenAddress } from "../vault.js";
import { MIGRATE, SOL_ASSET, writeU64, type QuantumCommand } from "./messages.js";
import { encodeMigrationTarget, type MigrationTarget } from "./migration.js";
import { outboundReceiptAddress } from "./vault.js";

type MigrationReceiptSource = {
  genesisHash: string;
  programId: string;
  configId: string;
};

export type VerifiedMigrationReceipt = {
  address: string;
  finalizedSlot: number;
  genesisHash: string;
  sourceProgramId: string;
  sourceConfigId: string;
  policy: string;
  asset: string;
  amount: string;
  targetHash: string;
};

/** A prefunded PDA can still be an uninitialized system account. */
export function isMigrationReceiptAbsent(value: AccountInfo<Buffer> | null): boolean {
  return value === null || (
    value.executable === false && value.owner.equals(SystemProgram.programId) &&
    Buffer.isBuffer(value.data) && value.data.length === 0
  );
}

/**
 * Compare a finalized source receipt with a migration plan approved separately
 * from the RPC result. This is evidence of the source transfer. The returned
 * slot is the observation context and does not say when the receipt was made.
 */
export async function findFinalizedMigrationReceipt(
  connection: Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">,
  source: MigrationReceiptSource,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot?: number,
): Promise<VerifiedMigrationReceipt | null> {
  const { genesisHash } = source;
  if (!genesisHash) throw new Error("A source network is required.");
  if (
    minContextSlot !== undefined &&
    (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
  )
    throw new Error("Invalid minimum finalized slot.");

  const nonce = Buffer.from(command.nonce);
  const amount = writeU64(command.amount);
  const encodedTarget = encodeMigrationTarget(target);
  const targetHash = createHash("sha256").update(encodedTarget).digest();
  if (
    command.kind !== MIGRATE ||
    nonce.length !== 32 ||
    amount.readBigUInt64LE() === 0n ||
    command.nextKey !== target.program ||
    command.destination !== target.vault ||
    !targetHash.equals(command.nextKeyHash)
  )
    throw new Error("Invalid reviewed migration command.");

  const sourceProgram = new PublicKey(source.programId);
  const sourceConfig = new PublicKey(source.configId);
  const policy = new PublicKey(command.policy);
  const asset = new PublicKey(command.asset);
  const targetProgram = new PublicKey(target.program);
  const targetConfig = new PublicKey(target.config);
  const expectedVault =
    asset.toBase58() === SOL_ASSET
      ? PublicKey.findProgramAddressSync(
          [Buffer.from("sol"), targetConfig.toBuffer()],
          targetProgram,
        )[0]
      : tokenAddress(targetConfig, asset);
  if (
    sourceProgram.equals(targetProgram) ||
    expectedVault.toBase58() !== target.vault
  )
    throw new Error("Invalid successor vault for the reviewed migration.");

  const receipt = outboundReceiptAddress(sourceProgram, sourceConfig, nonce);
  // Comparing all 376 bytes pins the source fields and the entire successor
  // commitment. This also excludes ordinary payouts, which share the out PDA.
  const expected = Buffer.concat([
    discriminator("account", "MigrationReceipt"),
    sourceConfig.toBuffer(),
    policy.toBuffer(),
    nonce,
    asset.toBuffer(),
    amount,
    encodedTarget,
  ]);

  if ((await connection.getGenesisHash()) !== genesisHash)
    throw new Error("Migration receipt RPC is on the wrong network.");
  const { context, value } = await connection.getAccountInfoAndContext(receipt, {
    commitment: "finalized",
    minContextSlot,
  });
  if (
    !Number.isSafeInteger(context.slot) ||
    context.slot < (minContextSlot ?? 0)
  )
    throw new Error("Migration receipt RPC returned a stale finalized context.");
  if (value === null || isMigrationReceiptAbsent(value)) return null;
  if (
    value.executable ||
    !value.owner.equals(sourceProgram) ||
    !expected.equals(value.data)
  )
    throw new Error("Migration receipt does not match the reviewed transfer.");

  return {
    address: receipt.toBase58(),
    finalizedSlot: context.slot,
    genesisHash,
    sourceProgramId: sourceProgram.toBase58(),
    sourceConfigId: sourceConfig.toBase58(),
    policy: policy.toBase58(),
    asset: asset.toBase58(),
    amount: amount.readBigUInt64LE().toString(),
    targetHash: targetHash.toString("hex"),
  };
}
