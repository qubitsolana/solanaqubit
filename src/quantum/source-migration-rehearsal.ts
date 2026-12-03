import { PublicKey, type Connection } from "@solana/web3.js";
import { type Database, type Tx } from "../database.js";
import { amount, digest, Fault } from "../domain.js";
import { assertSolanaGenesis } from "../network.js";
import { tokenAddress } from "../vault.js";
import { findFinalizedMigrationReceipt } from "./migration-receipt.js";
import { migrationTargetHash, type MigrationTarget } from "./migration.js";
import { encodeCommand, MIGRATE, SOL_ASSET, type QuantumCommand } from "./messages.js";
import { type SuccessorReceiptRehearsal } from "./successor-receipt-credit.js";
import { outboundReceiptAddress } from "./vault.js";

type ReceiptConnection = Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext">;
type Binding = [string, string, string, string, string];

export type SourceMigrationHold = {
  receiptAddress: string;
  policy: string;
  asset: string;
  amount: string;
  observedAbsentSlot: number;
  finalizedSlot: number | null;
};

function address(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Noncanonical rehearsal address.");
  return key;
}

function bindingFor(db: Database, config: SuccessorReceiptRehearsal): Binding {
  if (config.mode !== "rehearsal" || !/^qubit_source_rehearsal_[a-z0-9_]{1,31}$/.test(db.schema) ||
      db.migrationVersions.join(",") !== "1,2,6") {
    throw new Error("Source migration requires a dedicated rehearsal ledger.");
  }
  assertSolanaGenesis("localnet", config.genesisHash);
  if (config.sourceProgramId === config.successorProgramId)
    throw new Error("Successor program must differ from the source program.");
  return [
    config.genesisHash,
    address(config.sourceProgramId).toBase58(),
    address(config.sourceConfigId).toBase58(),
    address(config.successorProgramId).toBase58(),
    address(config.successorConfigId).toBase58(),
  ];
}

function migrationPlan(binding: Binding, input: QuantumCommand, reviewedTarget: MigrationTarget) {
  const [genesisHash, programId, configId, successorProgram, successorConfig] = binding;
  const command = structuredClone(input);
  const target = structuredClone(reviewedTarget);
  if (target.program !== successorProgram || target.config !== successorConfig)
    throw new Error("The reviewed target does not belong to the pinned successor.");
  address(command.policy);
  address(target.policy);
  amount(command.amount);
  const asset = address(command.asset);
  const expectedVault = command.asset === SOL_ASSET
    ? PublicKey.findProgramAddressSync([Buffer.from("sol"), address(target.config).toBuffer()], address(target.program))[0]
    : tokenAddress(address(target.config), asset);
  const targetHash = migrationTargetHash(target);
  if (command.kind !== MIGRATE || command.destination !== target.vault ||
      command.nextKey !== target.program || expectedVault.toBase58() !== target.vault ||
      !targetHash.equals(command.nextKeyHash)) {
    throw new Error("Invalid reviewed migration command.");
  }
  const commandBytes = encodeCommand(command);
  const receiptAddress = outboundReceiptAddress(address(programId), address(configId), command.nonce).toBase58();
  return {
    source: { genesisHash, programId, configId }, command, target, receiptAddress,
    hash: digest(["qubit-source-migration-v1", ...binding, commandBytes.toString("hex")]),
  };
}

type Plan = ReturnType<typeof migrationPlan>;

async function assertIsolated(tx: Tx): Promise<void> {
  const state = await tx.query("SELECT mode FROM deployment_state WHERE singleton FOR SHARE");
  if (state.rows[0]?.mode !== "isolated")
    throw new Error("Source migration requires an isolated ledger.");
}

async function assertPinned(tx: Tx, binding: Binding): Promise<void> {
  await assertIsolated(tx);
  const valid = await tx.query(
    `SELECT 1 FROM source_migration_binding WHERE singleton
     AND (genesis_hash, source_program_id, source_config_id, successor_program_id, successor_config_id)
       = ($1, $2, $3, $4, $5)`, binding,
  );
  if (!valid.rowCount) throw new Error("The rehearsal ledger is not pinned to this migration.");
}

async function storedHold(tx: Tx, plan: Plan): Promise<SourceMigrationHold | null> {
  const { rows: [row] } = await tx.query(
    `SELECT h.plan_hash, h.policy, h.asset, h.amount, h.observed_absent_slot, d.finalized_slot
     FROM source_migration_holds h LEFT JOIN source_migration_debits d USING (receipt_address)
     WHERE h.receipt_address=$1`, [plan.receiptAddress],
  );
  if (!row) return null;
  const { command } = plan;
  if (row.plan_hash !== plan.hash || row.policy !== command.policy ||
      row.asset !== command.asset || row.amount !== command.amount) {
    throw new Error("The source receipt address is already held for a different migration plan.");
  }
  return {
    receiptAddress: plan.receiptAddress, policy: row.policy, asset: row.asset,
    amount: row.amount, observedAbsentSlot: Number(row.observed_absent_slot),
    finalizedSlot: row.finalized_slot === null ? null : Number(row.finalized_slot),
  };
}

/** Bind a local test schema after applying migrations [1, 2, 6]. */
export async function pinSourceMigrationRehearsal(
  db: Database,
  config: SuccessorReceiptRehearsal,
): Promise<void> {
  const binding = bindingFor(db, config);
  await db.atomic(async (tx) => {
    await assertIsolated(tx);
    await tx.query(
      `INSERT INTO source_migration_binding
        (genesis_hash, source_program_id, source_config_id, successor_program_id, successor_config_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (singleton) DO NOTHING`, binding,
    );
    await assertPinned(tx, binding);
  });
}

/** Reserve a reviewed plan before submitting a migration in an isolated rehearsal. */
export async function reserveSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: ReceiptConnection,
  command: QuantumCommand,
  target: MigrationTarget,
): Promise<SourceMigrationHold> {
  const binding = bindingFor(db, config);
  const plan = migrationPlan(binding, command, target);
  const previous = await db.atomic(async (tx) => {
    await assertPinned(tx, binding);
    return storedHold(tx, plan);
  });
  if (previous) return previous;

  let absentSlot = -1;
  const receipt = await findFinalizedMigrationReceipt({
    getGenesisHash: () => connection.getGenesisHash(),
    async getAccountInfoAndContext(key, options) {
      const result = await connection.getAccountInfoAndContext(key, options);
      absentSlot = result.context.slot;
      return result;
    },
  }, plan.source, plan.command, plan.target);

  return db.atomic(async (tx) => {
    await assertPinned(tx, binding);
    const existing = await storedHold(tx, plan);
    if (existing) return existing;
    if (receipt) throw new Error("A finalized migration already exists without a source hold.");
    if (absentSlot < 0 || absentSlot === Number.MAX_SAFE_INTEGER)
      throw new Error("Invalid finalized absence slot.");
    if (BigInt(plan.command.expiresAt) <= BigInt(Math.floor(Date.now() / 1000)))
      throw new Error("The reviewed migration has expired.");

    const { policy, asset, amount } = plan.command;
    // Use the same lock order as ordinary sends and withdrawals.
    await tx.query("SELECT mint FROM assets WHERE mint=$1 FOR UPDATE", [asset]);
    const reserve = await tx.query(
      `UPDATE balances SET available=available-$3, reserved=reserved+$3
       WHERE mint=$1 AND owner=$2 AND available >= $3`, [asset, policy, amount],
    );
    if (!reserve.rowCount) throw new Fault("insufficient_funds", "Insufficient private balance.");
    await tx.query(
      `INSERT INTO source_migration_holds (receipt_address, plan_hash, policy, asset, amount, observed_absent_slot)
       VALUES ($1, $2, $3, $4, $5, $6)`, [plan.receiptAddress, plan.hash, policy, asset, amount, absentSlot],
    );
    return { receiptAddress: plan.receiptAddress, policy, asset, amount, observedAbsentSlot: absentSlot, finalizedSlot: null };
  });
}

/** Debit a held amount only after independently reading the matching finalized receipt. */
export async function settleSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: ReceiptConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot = 0,
): Promise<SourceMigrationHold | null> {
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");
  const binding = bindingFor(db, config);
  const plan = migrationPlan(binding, command, target);
  const checkHold = async (tx: Tx) => {
    await assertPinned(tx, binding);
    const hold = await storedHold(tx, plan);
    if (!hold) throw new Error("A source hold is required before migration settlement.");
    return hold;
  };
  const previous = await db.atomic(checkHold);
  const receipt = await findFinalizedMigrationReceipt(
    connection, plan.source, plan.command, plan.target,
    Math.max(previous.observedAbsentSlot + 1, previous.finalizedSlot ?? 0, minContextSlot),
  );
  if (!receipt) {
    if (previous.finalizedSlot !== null)
      throw new Error("A previously observed finalized migration receipt is missing.");
    return null;
  }

  return db.atomic(async (tx) => {
    const hold = await checkHold(tx);
    if (hold.finalizedSlot !== null) return hold;
    const { asset, policy, amount } = hold;
    const backing = await tx.query(
      "UPDATE assets SET backing=backing-$2 WHERE mint=$1 AND backing >= $2", [asset, amount],
    );
    if (!backing.rowCount) throw new Error("Source migration backing invariant violated.");
    const reserved = await tx.query(
      "UPDATE balances SET reserved=reserved-$3 WHERE mint=$1 AND owner=$2 AND reserved >= $3",
      [asset, policy, amount],
    );
    if (!reserved.rowCount) throw new Error("Source migration reservation invariant violated.");
    await tx.query(
      "INSERT INTO source_migration_debits (receipt_address, finalized_slot) VALUES ($1, $2)",
      [hold.receiptAddress, receipt.finalizedSlot],
    );
    return { ...hold, finalizedSlot: receipt.finalizedSlot };
  });
}
