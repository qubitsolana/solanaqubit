import { createHash, randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { Database, type Tx } from "./database.js";
import { Ledger } from "./ledger.js";
import { Fault, MAX_AMOUNT, amount, wallet } from "./domain.js";
import { verifyWallet } from "./auth.js";
import { assertNoUnresolvedDeposits } from "./deposits.js";

export const PAYMENT_MIGRATION_VERSIONS = [1, 2, 16] as const;

type Balance = { owner: string; mint: string; available: string };

export type LegacySnapshot = {
  format: "zer0-snapshot-v1";
  source: string;
  createdAt: string;
  pendingWithdrawals: 0;
  balances: Balance[];
};

export type MigrationDeployment = {
  genesisHash: string;
  programId: string;
  configId: string;
  releaseSha256: string;
  assets: { mint: string; decimals: number }[];
};

export type MigrationReceiver = MigrationDeployment & { ledgerId: string };
export type MigrationSource = { ledgerId: string; checkpoint: string };

export type Snapshot = {
  format: "qubit-balance-snapshot-v2";
  source: MigrationSource;
  receiver: MigrationReceiver;
  createdAt: string;
  balances: Balance[];
};

export type MigrationApproval = {
  approver: string;
  source: MigrationSource;
  receiver: MigrationReceiver;
};

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function canonicalBalances(balances: Balance[]): Balance[] {
  return balances
    .map(({ owner, mint, available }) => ({ owner, mint, available }))
    .sort((a, b) => compare(`${a.mint}:${a.owner}`, `${b.mint}:${b.owner}`));
}

function canonicalDeployment(deployment: MigrationDeployment): MigrationDeployment {
  return {
    genesisHash: deployment.genesisHash,
    programId: deployment.programId,
    configId: deployment.configId,
    releaseSha256: deployment.releaseSha256,
    assets: deployment.assets
      .map(({ mint, decimals }) => ({ mint, decimals }))
      .sort((a, b) => compare(a.mint, b.mint)),
  };
}

function canonicalReceiver(receiver: MigrationReceiver): MigrationReceiver {
  return { ledgerId: receiver.ledgerId, ...canonicalDeployment(receiver) };
}

function canonicalSource(source: MigrationSource): MigrationSource {
  return { ledgerId: source.ledgerId, checkpoint: source.checkpoint };
}

export function snapshotMessage(snapshot: Snapshot | LegacySnapshot): string {
  const balances = canonicalBalances(snapshot.balances);
  if (snapshot.format === "zer0-snapshot-v1")
    return "Solana zer0 migration approval\n" + JSON.stringify({
      format: snapshot.format,
      source: snapshot.source,
      createdAt: snapshot.createdAt,
      pendingWithdrawals: snapshot.pendingWithdrawals,
      balances,
    });
  return "Solana Qubit balance migration approval v2\n" + JSON.stringify({
    format: snapshot.format,
    source: canonicalSource(snapshot.source),
    receiver: canonicalReceiver(snapshot.receiver),
    createdAt: snapshot.createdAt,
    balances,
  });
}

function publicAddress(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    return new PublicKey(value).toBase58() === value;
  } catch {
    return false;
  }
}

function validateDeployment(deployment: MigrationDeployment): void {
  if (
    !deployment ||
    typeof deployment.genesisHash !== "string" ||
    !/^[1-9A-HJ-NP-Za-km-z]{20,64}$/.test(deployment.genesisHash) ||
    !publicAddress(deployment.programId) ||
    !publicAddress(deployment.configId) ||
    typeof deployment.releaseSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(deployment.releaseSha256) ||
    !Array.isArray(deployment.assets) ||
    !deployment.assets.length ||
    deployment.assets.some((asset) =>
      !asset || !publicAddress(asset.mint) ||
      !Number.isInteger(asset.decimals) || asset.decimals < 0 || asset.decimals > 18
    ) ||
    new Set(deployment.assets.map((asset) => asset.mint)).size !== deployment.assets.length
  )
    throw new Fault("invalid_migration_deployment", "Provide a reviewed deployment and its complete asset list.");
}

export function validateReceiver(receiver: MigrationReceiver): void {
  validateDeployment(receiver);
  if (typeof receiver.ledgerId !== "string" || !uuid.test(receiver.ledgerId))
    throw new Fault("invalid_migration_receiver", "Provide a receiving ledger identity.");
}

export function validateSource(source: MigrationSource): void {
  if (
    !source ||
    typeof source.ledgerId !== "string" ||
    !uuid.test(source.ledgerId) ||
    typeof source.checkpoint !== "string" ||
    !uuid.test(source.checkpoint)
  )
    throw new Fault("invalid_migration_source", "Provide a frozen ledger checkpoint.");
}

function requireMigrationSchema(db: Database): void {
  if (!db.migrationVersions.includes(16))
    throw new Fault("migration_not_prepared", "Set up the payment migration schema first.");
}

async function ledgerId(tx: Tx): Promise<string> {
  const { rows: [identity] } = await tx.query<{ ledger_id: string }>(
    "SELECT ledger_id FROM payment_migration_ledger_identity WHERE singleton AND schema_name = pg_catalog.current_schema()",
  );
  if (!identity)
    throw new Fault("migration_not_prepared", "This schema has no payment migration identity.");
  return identity.ledger_id;
}

async function lockState(tx: Tx) {
  const { rows: [state] } = await tx.query<{ mode: string; migration_id: string | null }>(
    "SELECT mode,migration_id FROM deployment_state WHERE singleton FOR UPDATE",
  );
  if (!state)
    throw new Fault("migration_not_prepared", "This ledger has no deployment state.");
  return state;
}

async function assertAssets(tx: Tx, deployment: MigrationDeployment): Promise<void> {
  const assets = await tx.query<{ mint: string; decimals: number }>("SELECT mint,decimals FROM assets");
  const actual = assets.rows.sort((a, b) => compare(a.mint, b.mint));
  if (JSON.stringify(actual) !== JSON.stringify(canonicalDeployment(deployment).assets))
    throw new Fault("migration_asset_mismatch", "The receiving ledger assets differ from the approved list.");
}

export async function readMigrationReceiver(
  db: Database,
  deployment: MigrationDeployment,
): Promise<MigrationReceiver> {
  requireMigrationSchema(db);
  validateDeployment(deployment);
  const reviewed = canonicalDeployment(deployment);
  return db.atomic(async (tx) => {
    await assertAssets(tx, reviewed);
    return { ledgerId: await ledgerId(tx), ...reviewed };
  });
}

export async function exportFrozen(
  db: Database,
  receiver: MigrationReceiver,
): Promise<Snapshot> {
  requireMigrationSchema(db);
  validateReceiver(receiver);
  const target = canonicalReceiver(receiver);
  return db.atomic(async (tx) => {
    if ((await lockState(tx)).mode !== "frozen")
      throw new Fault("migration_not_frozen", "Freeze writes before exporting.", 409);
    const sourceId = await ledgerId(tx);
    if (sourceId === target.ledgerId)
      throw new Fault("migration_export_target", "Use a separate receiving ledger.");
    await assertNoUnresolvedDeposits(tx);
    const { rows: [existing] } = await tx.query<{ snapshot: Snapshot }>(
      "SELECT snapshot FROM payment_migration_export WHERE singleton",
    );
    if (existing) {
      if (JSON.stringify(canonicalReceiver(existing.snapshot.receiver)) !== JSON.stringify(target))
        throw new Fault("migration_export_target", "This frozen checkpoint already has a receiving ledger.", 409);
      return existing.snapshot;
    }
    const pending = await tx.query(
      "SELECT 1 FROM payout_jobs WHERE phase NOT IN ('released','refunded') LIMIT 1",
    );
    const rows = await tx.query<Balance & { reserved: string }>(
      "SELECT owner,mint,available,reserved FROM balances ORDER BY mint,owner",
    );
    if (pending.rowCount || rows.rows.some(({ reserved }) => reserved !== "0"))
      throw new Fault("pending_payouts", "Resolve every outstanding payout before migration.", 409);
    const balances = canonicalBalances(rows.rows.filter(({ available }) => available !== "0"));
    const mints = new Map(target.assets.map(({ mint, decimals }) => [mint, decimals]));
    const sourceAssets = await tx.query<{ mint: string; decimals: number }>(
      "SELECT mint,decimals FROM assets WHERE mint IN (SELECT mint FROM balances WHERE available<>0)",
    );
    if (sourceAssets.rows.some(({ mint, decimals }) => mints.get(mint) !== decimals))
      throw new Fault("migration_asset_mismatch", "A source balance asset differs from the receiving asset list.");
    const snapshot: Snapshot = {
      format: "qubit-balance-snapshot-v2",
      source: { ledgerId: sourceId, checkpoint: randomUUID() },
      receiver: target,
      createdAt: new Date().toISOString(),
      balances,
    };
    await tx.query("INSERT INTO payment_migration_export(snapshot) VALUES($1)", [snapshot]);
    // Version the locked state row so snapshots taken before the seal cannot thaw it.
    await tx.query("UPDATE deployment_state SET mode='frozen' WHERE singleton");
    return snapshot;
  });
}

export async function importApproved(
  ledger: Ledger,
  snapshot: Snapshot | LegacySnapshot,
  signature: string,
  approval: MigrationApproval,
  backing: (mint: string) => Promise<string>,
): Promise<string> {
  if (snapshot?.format === "zer0-snapshot-v1")
    throw new Fault("legacy_snapshot_approval", "Export and approve a new snapshot for the intended receiving ledger.");
  if (
    snapshot?.format !== "qubit-balance-snapshot-v2" ||
    typeof snapshot.createdAt !== "string" ||
    !Number.isFinite(Date.parse(snapshot.createdAt)) ||
    !Array.isArray(snapshot.balances) ||
    snapshot.balances.length > 100000 ||
    snapshot.balances.some((row) => !row || typeof row !== "object")
  )
    throw new Fault("invalid_snapshot", "Invalid migration snapshot.");
  requireMigrationSchema(ledger.db);
  validateSource(snapshot.source);
  validateSource(approval.source);
  validateReceiver(snapshot.receiver);
  validateReceiver(approval.receiver);
  const approver = wallet(approval.approver);
  const source = canonicalSource(approval.source);
  const receiver = canonicalReceiver(approval.receiver);
  if (JSON.stringify(canonicalSource(snapshot.source)) !== JSON.stringify(source))
    throw new Fault("migration_source_mismatch", "The snapshot differs from the approved source checkpoint.");
  if (JSON.stringify(canonicalReceiver(snapshot.receiver)) !== JSON.stringify(receiver))
    throw new Fault("migration_receiver_mismatch", "The snapshot targets a different receiving deployment.");
  if (source.ledgerId === receiver.ledgerId)
    throw new Fault("migration_receiver_mismatch", "Use a separate receiving ledger.");

  const message = snapshotMessage(snapshot);
  if (!verifyWallet(approver, message, signature))
    throw new Fault("invalid_approval", "The migration approval signature is invalid.", 401);
  const id = createHash("sha256").update(message).digest("hex");
  const balances = canonicalBalances(snapshot.balances);
  const totals = new Map(receiver.assets.map(({ mint }) => [mint, 0n]));
  const seen = new Set<string>();
  for (const row of balances) {
    wallet(row.owner);
    const total = totals.get(row.mint);
    if (total === undefined)
      throw new Fault("migration_asset_mismatch", "A snapshot asset is outside the approved list.");
    const key = `${row.mint}:${row.owner}`;
    if (seen.has(key))
      throw new Fault("duplicate_balance", "Duplicate wallet/asset in snapshot.");
    seen.add(key);
    const updated = total + amount(row.available);
    if (updated > MAX_AMOUNT)
      throw new Fault("invalid_amount", "Snapshot liabilities exceed the supported range.");
    totals.set(row.mint, updated);
  }

  async function checkReceiver(tx: Tx): Promise<boolean> {
    const state = await lockState(tx);
    if ((await ledgerId(tx)) !== receiver.ledgerId)
      throw new Fault("migration_receiver_mismatch", "This ledger is not the approved receiver.", 409);
    await assertAssets(tx, receiver);
    if (state.migration_id === id) {
      const receipt = await tx.query(
        "SELECT 1 FROM payment_migration_import WHERE migration_id=$1 AND receiving_ledger_id=$2",
        [id, receiver.ledgerId],
      );
      if (receipt.rowCount) return true;
    }
    const exported = await tx.query("SELECT 1 FROM payment_migration_export WHERE singleton");
    if (state.mode !== "isolated" || state.migration_id || exported.rowCount)
      throw new Fault("migration_state", "Import requires an unused isolated ledger.", 409);
    const busy = await tx.query(
      "SELECT EXISTS(SELECT 1 FROM operations) OR EXISTS(SELECT 1 FROM pending_deposits) OR EXISTS(SELECT 1 FROM balances WHERE available<>0 OR reserved<>0) OR EXISTS(SELECT 1 FROM assets WHERE backing<>0) AS busy",
    );
    if (busy.rows[0].busy)
      throw new Fault("ledger_not_empty", "Import requires an empty ledger.", 409);
    return false;
  }

  if (await ledger.db.atomic(checkReceiver)) return id;
  // The operator reads finalized custody from the reviewed receiving vault.
  // Check every approved asset, including those with zero liabilities.
  for (const [mint, total] of totals) {
    const observed = await backing(mint);
    if (typeof observed !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(observed) || BigInt(observed) !== total)
      throw new Fault("backing_mismatch", "Receiving vault custody does not match the snapshot.", 409);
  }

  await ledger.db.atomic(async (tx) => {
    // Lock before the first read so concurrent asset registration is either
    // included in the inventory check or held until the import commits.
    await tx.query("LOCK TABLE deployment_state IN EXCLUSIVE MODE");
    await tx.query("LOCK TABLE assets IN SHARE ROW EXCLUSIVE MODE");
    if (await checkReceiver(tx)) return;
    for (const [i, row] of balances.entries()) {
      const receipt = `migration:${id}:${i}`;
      await ledger.deposit(
        { id: receipt, owner: row.owner, recipient: row.owner, mint: row.mint, amount: row.available },
        receipt,
        tx,
      );
    }
    await tx.query(
      "INSERT INTO payment_migration_import(migration_id,receiving_ledger_id,source_ledger_id,source_checkpoint,approver,approval_signature) VALUES($1,$2,$3,$4,$5,$6)",
      [id, receiver.ledgerId, source.ledgerId, source.checkpoint, approver, signature],
    );
    await tx.query(
      "UPDATE deployment_state SET mode='frozen',migration_id=$1 WHERE singleton",
      [id],
    );
  });
  return id;
}
