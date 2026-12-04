import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { digest } from "../domain.js";
import { assertSolanaGenesis } from "../network.js";
import { discriminator, tokenAddress, TOKEN_PROGRAM } from "../vault.js";
import { findFinalizedMigrationReceipt } from "./migration-receipt.js";
import { type MigrationTarget } from "./migration.js";
import { encodeCommand, SOL_ASSET, writeU64, type QuantumCommand } from "./messages.js";
import { type SuccessorReceiptRehearsal } from "./successor-receipt-credit.js";
import { outboundReceiptAddress } from "./vault.js";

type CustodyRpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
type PoolBalance = { address: string; atoms: string };

export type MigrationCustodySnapshot = {
  genesisHash: string;
  planHash: string;
  asset: string;
  finalizedSlot: number;
  receiptAddress: string;
  source: PoolBalance;
  successor: PoolBalance;
};

function address(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Noncanonical rehearsal address.");
  return key;
}

function slot(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid finalized custody slot.");
}

function solBalance(account: AccountInfo<Buffer>, program: PublicKey): bigint {
  if (account.executable || !account.owner.equals(program) ||
      !Number.isSafeInteger(account.lamports) || account.lamports < 0)
    throw new Error("Invalid or imprecise SOL custody account.");
  return BigInt(account.lamports);
}

function tokenBalance(account: AccountInfo<Buffer>, config: PublicKey, mint: PublicKey): bigint {
  const { data } = account;
  if (account.executable || !account.owner.equals(TOKEN_PROGRAM) ||
      data.length !== 165 || data[108] !== 1 ||
      !data.subarray(0, 32).equals(mint.toBuffer()) ||
      !data.subarray(32, 64).equals(config.toBuffer()))
    throw new Error("Invalid classic SPL custody account.");
  if (data.readUInt32LE(72) !== 0 || data.readBigUInt64LE(121) !== 0n ||
      data.readUInt32LE(129) !== 0)
    throw new Error("Classic SPL custody has a delegate or close authority.");
  return data.readBigUInt64LE(64);
}

export function migrationCustodyPlan(
  deployment: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
) {
  if (deployment.mode !== "rehearsal")
    throw new Error("Migration custody observation requires rehearsal mode.");
  const { genesisHash } = deployment;
  assertSolanaGenesis("localnet", genesisHash);
  const sourceProgram = address(deployment.sourceProgramId);
  const sourceConfig = address(deployment.sourceConfigId);
  const successorProgram = address(deployment.successorProgramId);
  const successorConfig = address(deployment.successorConfigId);
  const mint = address(command.asset);
  const native = command.asset === SOL_ASSET;
  const [sourceSol, sourceBump] = PublicKey.findProgramAddressSync(
    [Buffer.from("sol"), sourceConfig.toBuffer()], sourceProgram,
  );
  const sourceVault = native ? sourceSol : tokenAddress(sourceConfig, mint);
  const successorVault = address(target.vault);
  if (target.program !== deployment.successorProgramId ||
      target.config !== deployment.successorConfigId ||
      sourceVault.equals(successorVault))
    throw new Error("The reviewed vaults must match the pinned deployments and differ.");

  const planHash = digest([
    "qubit-migration-custody-v1",
    genesisHash,
    sourceProgram.toBase58(),
    sourceConfig.toBase58(),
    encodeCommand(command).toString("hex"),
  ]);
  const receiptKey = outboundReceiptAddress(sourceProgram, sourceConfig, command.nonce);
  return {
    genesisHash, planHash, sourceProgram, sourceConfig, successorProgram, successorConfig,
    mint, native, sourceVault, sourceBump, successorVault, receiptKey,
  };
}

async function inspect(
  connection: CustodyRpc,
  deployment: SuccessorReceiptRehearsal,
  input: QuantumCommand,
  reviewedTarget: MigrationTarget,
  minContextSlot: number,
) {
  slot(minContextSlot);
  const command = structuredClone(input);
  const target = structuredClone(reviewedTarget);
  const {
    genesisHash, planHash, sourceProgram, sourceConfig, successorProgram, successorConfig,
    mint, native, sourceVault, sourceBump, successorVault, receiptKey,
  } = migrationCustodyPlan(deployment, command, target);
  const read: { snapshot?: MigrationCustodySnapshot } = {};
  const receipt = await findFinalizedMigrationReceipt({
    getGenesisHash: () => connection.getGenesisHash(),
    async getAccountInfoAndContext(key, options) {
      if (!key.equals(receiptKey)) throw new Error("Unexpected migration receipt address.");
      const { context, value } = await connection.getMultipleAccountsInfoAndContext(
        [sourceVault, successorVault, receiptKey], options,
      );
      slot(context.slot);
      if (context.slot < minContextSlot)
        throw new Error("Custody RPC returned a stale finalized context.");
      const [source, successor, rawReceipt] = value;
      if (value.length !== 3 || !source || !successor || rawReceipt === undefined)
        throw new Error("Missing custody or receipt observation.");
      let sourceAtoms: bigint;
      let successorAtoms: bigint;
      if (native) {
        sourceAtoms = solBalance(source, sourceProgram);
        successorAtoms = solBalance(successor, successorProgram);
        if (source.data.length !== 41 ||
            !source.data.subarray(0, 8).equals(discriminator("account", "SolPool")) ||
            !source.data.subarray(8, 40).equals(sourceConfig.toBuffer()) ||
            source.data[40] !== sourceBump)
          throw new Error("Invalid source SOL pool state.");
      } else {
        sourceAtoms = tokenBalance(source, sourceConfig, mint);
        successorAtoms = tokenBalance(successor, successorConfig, mint);
      }
      read.snapshot = {
        genesisHash, planHash, asset: command.asset, finalizedSlot: context.slot,
        receiptAddress: receiptKey.toBase58(),
        source: { address: sourceVault.toBase58(), atoms: sourceAtoms.toString() },
        successor: { address: successorVault.toBase58(), atoms: successorAtoms.toString() },
      };
      return { context, value: rawReceipt };
    },
  }, {
    genesisHash, programId: sourceProgram.toBase58(), configId: sourceConfig.toBase58(),
  }, command, target, minContextSlot);
  if (!read.snapshot) throw new Error("Missing finalized custody snapshot.");
  return { snapshot: read.snapshot, receipt };
}

/** Record both pools and finalized receipt absence in a single rehearsal bank. */
export async function captureMigrationCustodyBefore(
  connection: CustodyRpc,
  deployment: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot = 0,
): Promise<MigrationCustodySnapshot> {
  const { snapshot, receipt } = await inspect(connection, deployment, command, target, minContextSlot);
  if (receipt) throw new Error("A migration receipt already exists at the baseline.");
  return snapshot;
}

/** Observe the receipt and both pools at one later finalized context. */
export async function verifyMigrationCustodyTransfer(
  connection: CustodyRpc,
  deployment: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
  baseline: MigrationCustodySnapshot,
  minContextSlot = 0,
) {
  const before = structuredClone(baseline);
  slot(before.finalizedSlot);
  slot(minContextSlot);
  const { snapshot: after, receipt } = await inspect(
    connection, deployment, command, target, Math.max(before.finalizedSlot + 1, minContextSlot),
  );
  if (before.genesisHash !== after.genesisHash || before.planHash !== after.planHash ||
      before.asset !== after.asset || before.receiptAddress !== after.receiptAddress ||
      before.source.address !== after.source.address || before.successor.address !== after.successor.address)
    throw new Error("Custody baseline belongs to a different migration plan.");
  if (!receipt) return null;
  const sourceDebit = writeU64(before.source.atoms).readBigUInt64LE() - BigInt(after.source.atoms);
  const successorCredit = BigInt(after.successor.atoms) - writeU64(before.successor.atoms).readBigUInt64LE();
  if (sourceDebit !== BigInt(receipt.amount) || successorCredit !== sourceDebit)
    throw new Error("Finalized custody deltas differ from the approved migration amount.");
  return { before, after, receipt };
}
