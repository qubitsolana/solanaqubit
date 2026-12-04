import { PublicKey, SYSVAR_CLOCK_PUBKEY, type Connection } from "@solana/web3.js";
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
type ExpiryConnection = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
type Binding = [string, string, string, string, string];
const SYSVAR_OWNER = new PublicKey("Sysvar1111111111111111111111111111111111111");

export type SourceMigrationHold = {
  receiptAddress: string;
  policy: string;
  asset: string;
  amount: string;
  observedAbsentSlot: number;
  finalizedSlot: number | null;
};

type SettledSourceMigration = SourceMigrationHold & { finalizedSlot: number };

export type SourceMigrationExpiry = {
  receiptAddress: string;
  finalizedSlot: number;
  clockUnixTimestamp: string;
};

type StoredHold = SourceMigrationHold & { expiry?: SourceMigrationExpiry };

function address(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("Noncanonical rehearsal address.");
  return key;
}

function bindingFor(db: Database, config: SuccessorReceiptRehearsal): Binding {
  const versions = db.migrationVersions.join(",");
  if (config.mode !== "rehearsal" || !/^qubit_source_rehearsal_[a-z0-9_]{1,31}$/.test(db.schema) ||
      (versions !== "1,2,6" && versions !== "1,2,6,7")) {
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

function supportsExpiry(db: Database): boolean {
  return db.migrationVersions.join(",") === "1,2,6,7";
}

async function assertIsolated(tx: Tx, db: Database): Promise<void> {
  const state = await tx.query(
    `SELECT mode, (SELECT string_agg(version::text, ',' ORDER BY version) FROM schema_migrations) AS versions
     FROM deployment_state WHERE singleton FOR SHARE`,
  );
  if (state.rows[0]?.mode !== "isolated")
    throw new Error("Source migration requires an isolated ledger.");
  if (state.rows[0].versions !== db.migrationVersions.join(","))
    throw new Error("Source migration rehearsal schema versions do not match the database.");
}

async function assertPinned(tx: Tx, db: Database, binding: Binding): Promise<void> {
  await assertIsolated(tx, db);
  const valid = await tx.query(
    `SELECT 1 FROM source_migration_binding WHERE singleton
     AND (genesis_hash, source_program_id, source_config_id, successor_program_id, successor_config_id)
       = ($1, $2, $3, $4, $5)`, binding,
  );
  if (!valid.rowCount) throw new Error("The rehearsal ledger is not pinned to this migration.");
}

async function storedHold(tx: Tx, db: Database, plan: Plan): Promise<StoredHold | null> {
  const outcomes = supportsExpiry(db)
    ? "SELECT receipt_address, finalized_slot, outcome, clock_unix_timestamp FROM source_migration_outcomes"
    : "SELECT receipt_address, finalized_slot, 'debited' AS outcome, NULL::bigint AS clock_unix_timestamp FROM source_migration_debits";
  const { rows: [row] } = await tx.query(
    `SELECT h.plan_hash, h.policy, h.asset, h.amount, h.observed_absent_slot,
            o.finalized_slot, o.outcome, o.clock_unix_timestamp
     FROM source_migration_holds h LEFT JOIN (${outcomes}) o USING (receipt_address)
     WHERE h.receipt_address=$1`, [plan.receiptAddress],
  );
  if (!row) return null;
  const { command } = plan;
  if (row.plan_hash !== plan.hash || row.policy !== command.policy ||
      row.asset !== command.asset || row.amount !== command.amount) {
    throw new Error("The source receipt address is already held for a different migration plan.");
  }
  const hold: StoredHold = {
    receiptAddress: plan.receiptAddress, policy: row.policy, asset: row.asset,
    amount: row.amount, observedAbsentSlot: Number(row.observed_absent_slot),
    finalizedSlot: row.outcome === "debited" ? Number(row.finalized_slot) : null,
  };
  if (row.outcome === "expired") {
    hold.expiry = {
      receiptAddress: hold.receiptAddress,
      finalizedSlot: Number(row.finalized_slot),
      clockUnixTimestamp: row.clock_unix_timestamp,
    };
  }
  return hold;
}

function unexpiredHold(hold: StoredHold): SourceMigrationHold {
  if (hold.expiry) throw new Error("The source migration expired and its nonce cannot be reused.");
  return hold;
}

async function requireHold(tx: Tx, db: Database, binding: Binding, plan: Plan): Promise<StoredHold> {
  await assertPinned(tx, db, binding);
  const hold = await storedHold(tx, db, plan);
  if (!hold) throw new Error("A source hold is required before migration resolution.");
  return hold;
}

async function lockAsset(tx: Tx, asset: string): Promise<void> {
  // Use the same lock order as ordinary sends and withdrawals.
  await tx.query("SELECT mint FROM assets WHERE mint=$1 FOR UPDATE", [asset]);
}

function assertExpiryObservation(prior: SourceMigrationExpiry, slot: number, timestamp: bigint): void {
  const priorTime = BigInt(prior.clockUnixTimestamp);
  if (slot < prior.finalizedSlot || timestamp < priorTime ||
      (slot === prior.finalizedSlot && timestamp !== priorTime)) {
    throw new Error("Finalized Clock contradicts a prior migration expiry.");
  }
}

/** Bind a local test schema with migrations [1, 2, 6], optionally including 7 for expiry. */
export async function pinSourceMigrationRehearsal(
  db: Database,
  config: SuccessorReceiptRehearsal,
): Promise<void> {
  const binding = bindingFor(db, config);
  await db.atomic(async (tx) => {
    await assertIsolated(tx, db);
    await tx.query(
      `INSERT INTO source_migration_binding
        (genesis_hash, source_program_id, source_config_id, successor_program_id, successor_config_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (singleton) DO NOTHING`, binding,
    );
    await assertPinned(tx, db, binding);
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
    await assertPinned(tx, db, binding);
    return storedHold(tx, db, plan);
  });
  if (previous) return unexpiredHold(previous);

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
    await assertPinned(tx, db, binding);
    const existing = await storedHold(tx, db, plan);
    if (existing) return unexpiredHold(existing);
    if (receipt) throw new Error("A finalized migration already exists without a source hold.");
    if (absentSlot < 0 || absentSlot === Number.MAX_SAFE_INTEGER)
      throw new Error("Invalid finalized absence slot.");
    if (BigInt(plan.command.expiresAt) <= BigInt(Math.floor(Date.now() / 1000)))
      throw new Error("The reviewed migration has expired.");

    const { policy, asset, amount } = plan.command;
    await lockAsset(tx, asset);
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
  const previous = unexpiredHold(await db.atomic((tx) => requireHold(tx, db, binding, plan)));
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
    await lockAsset(tx, plan.command.asset);
    const hold = unexpiredHold(await requireHold(tx, db, binding, plan));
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
      supportsExpiry(db)
        ? `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome) VALUES ($1, $2, 'debited')`
        : "INSERT INTO source_migration_debits (receipt_address, finalized_slot) VALUES ($1, $2)",
      [hold.receiptAddress, receipt.finalizedSlot],
    );
    return { ...hold, finalizedSlot: receipt.finalizedSlot };
  });
}

/** Read the immutable debit for the exact approved plan in a pinned rehearsal ledger. */
export async function readSettledSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  command: QuantumCommand,
  target: MigrationTarget,
): Promise<SettledSourceMigration | null> {
  const binding = bindingFor(db, config);
  const plan = migrationPlan(binding, command, target);
  return db.atomic(async (tx) => {
    await assertPinned(tx, db, binding);
    const record = await storedHold(tx, db, plan);
    if (!record) return null;
    const hold = unexpiredHold(record);
    if (hold.finalizedSlot === null) return null;
    if (!Number.isSafeInteger(hold.finalizedSlot) ||
        hold.finalizedSlot <= hold.observedAbsentSlot)
      throw new Error("The stored migration debit has an invalid finalized slot.");
    return { ...hold, finalizedSlot: hold.finalizedSlot };
  });
}

/** Release an expired rehearsal hold only when the same finalized bank has no receipt. */
export async function releaseExpiredSourceMigration(
  db: Database,
  config: SuccessorReceiptRehearsal,
  connection: ExpiryConnection,
  command: QuantumCommand,
  target: MigrationTarget,
  minContextSlot = 0,
): Promise<SourceMigrationExpiry | null> {
  if (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0)
    throw new Error("Invalid minimum finalized slot.");
  const binding = bindingFor(db, config);
  if (!supportsExpiry(db)) throw new Error("Source migration expiry requires rehearsal schema version 7.");
  const plan = migrationPlan(binding, command, target);
  const previous = await db.atomic((tx) => requireHold(tx, db, binding, plan));
  if (previous.finalizedSlot !== null) throw new Error("The source migration has already been debited.");
  if ((await connection.getGenesisHash()) !== plan.source.genesisHash)
    throw new Error("Migration expiry RPC is on the wrong network.");
  const floor = Math.max(minContextSlot, previous.observedAbsentSlot + 1, previous.expiry?.finalizedSlot ?? 0);
  const { context, value } = await connection.getMultipleAccountsInfoAndContext(
    [SYSVAR_CLOCK_PUBKEY, address(plan.receiptAddress)],
    { commitment: "finalized", minContextSlot: floor },
  );
  const slot = context.slot;
  if (!Number.isSafeInteger(slot) || slot < floor)
    throw new Error("Migration expiry RPC returned a stale finalized context.");
  if (!Array.isArray(value) || value.length !== 2 || value[1] === undefined)
    throw new Error("Migration expiry RPC returned incomplete evidence.");
  const [clock, receipt] = value;
  if (!clock || clock.executable || !clock.owner.equals(SYSVAR_OWNER) ||
      !Buffer.isBuffer(clock.data) || clock.data.length !== 40 ||
      clock.data.readBigUInt64LE(0) !== BigInt(slot)) {
    throw new Error("Migration expiry RPC returned an invalid Clock sysvar.");
  }
  // Both migration instructions require expires_at > Clock::get()?.unix_timestamp.
  const timestamp = clock.data.readBigInt64LE(32);
  if (receipt !== null)
    throw new Error("An outbound account exists for this migration. Reconcile the receipt before releasing funds.");
  if (previous.expiry) assertExpiryObservation(previous.expiry, slot, timestamp);
  if (timestamp < BigInt(plan.command.expiresAt)) return null;

  return db.atomic(async (tx) => {
    await lockAsset(tx, plan.command.asset);
    const hold = await requireHold(tx, db, binding, plan);
    if (hold.finalizedSlot !== null) throw new Error("The source migration has already been debited.");
    if (hold.expiry) {
      assertExpiryObservation(hold.expiry, slot, timestamp);
      return hold.expiry;
    }
    const { asset, policy, amount } = hold;
    const restored = await tx.query(
      `UPDATE balances SET reserved=reserved-$3, available=available+$3
       WHERE mint=$1 AND owner=$2 AND reserved >= $3`, [asset, policy, amount],
    );
    if (!restored.rowCount) throw new Error("Source migration reservation invariant violated.");
    const expiry = { receiptAddress: hold.receiptAddress, finalizedSlot: slot, clockUnixTimestamp: timestamp.toString() };
    await tx.query(
      `INSERT INTO source_migration_outcomes (receipt_address, finalized_slot, outcome, clock_unix_timestamp)
       VALUES ($1, $2, 'expired', $3)`,
      [expiry.receiptAddress, expiry.finalizedSlot, expiry.clockUnixTimestamp],
    );
    return expiry;
  });
}
