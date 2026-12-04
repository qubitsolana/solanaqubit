import { createHash, randomUUID } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { Database, type Tx } from "./database.js";
import { Ledger } from "./ledger.js";
import { Fault, MAX_AMOUNT, amount, digest, wallet } from "./domain.js";
import { verifyWallet } from "./auth.js";
import { assertNoUnresolvedDeposits } from "./deposits.js";
import { signatureBytes } from "./encoding.js";
import type {
  LegacyPaymentMigrationEvidence,
  LegacyPaymentMigrationReview,
  legacyPaymentMigrationPolicy,
  verifyLegacyPaymentMigration,
} from "./legacy-payment-migration.js";

export const PAYMENT_MIGRATION_VERSIONS = [1, 2, 16] as const;
export const LEGACY_PAYMENT_MIGRATION_VERSIONS = [...PAYMENT_MIGRATION_VERSIONS, 17] as const;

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

export function validateMigrationSnapshot(snapshot: Snapshot | LegacySnapshot): asserts snapshot is Snapshot {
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
}

export function summarizeMigrationSnapshotBalances(snapshot: Snapshot) {
  const balances = canonicalBalances(snapshot.balances);
  const totals = new Map(canonicalReceiver(snapshot.receiver).assets.map(({ mint }) => [mint, 0n]));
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
  return { balances, totals };
}

export function migrationReceiverSha256(receiver: MigrationReceiver): string {
  validateReceiver(receiver);
  return digest(canonicalReceiver(receiver));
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

type LegacyPolicy = ReturnType<typeof legacyPaymentMigrationPolicy>;
type LegacyProof = ReturnType<typeof verifyLegacyPaymentMigration>;
type ImportAuthorization =
  | { kind: "native"; backing: (mint: string) => Promise<string> }
  | { kind: "legacy"; proof: LegacyProof; approvalSha256: string };

async function usesLegacyPolicy(tx: Tx): Promise<boolean> {
  const { rows: [result] } = await tx.query<{ enabled: boolean }>(
    "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version=17) AS enabled",
  );
  return result?.enabled === true;
}

export async function assertNativePaymentRuntime(db: Database): Promise<void> {
  await db.atomic(async (tx) => {
    const { rows: [schema] } = await tx.query<{ exists: boolean }>(
      "SELECT to_regclass('schema_migrations') IS NOT NULL AS exists",
    );
    if (schema?.exists && await usesLegacyPolicy(tx))
      throw new Fault("legacy_runtime_mismatch", "Start this legacy payment schema with its pinned runtime review.", 409);
  });
}

function policyValues(policy: LegacyPolicy) {
  return [
    policy.receivingLedgerId, policy.sourceLedgerId, policy.sourceCheckpoint,
    policy.receiverManifestSha256, policy.sourceReviewSha256, policy.custodyReviewSha256, policy.approver,
  ];
}

async function assertLegacyPolicy(tx: Tx, policy: LegacyPolicy): Promise<void> {
  const match = await tx.query(
    `SELECT 1 FROM payment_legacy_migration_policy WHERE singleton
       AND receiving_ledger_id=$1 AND source_ledger_id=$2 AND source_checkpoint=$3
       AND receiver_manifest_sha256=$4 AND source_review_sha256=$5 AND custody_review_sha256=$6
       AND approver=$7`,
    policyValues(policy),
  );
  if (!match.rowCount)
    throw new Fault("legacy_policy_mismatch", "The evidence differs from this receiver's pinned legacy migration policy.", 409);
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
    if (await usesLegacyPolicy(tx))
      throw new Fault("legacy_custody_approval_required", "The legacy receiving ledger requires a separate custody approval.");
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
  return importPaymentSnapshot(ledger, snapshot, signature, approval, { kind: "native", backing });
}

export async function pinLegacyPaymentMigration(db: Database, review: LegacyPaymentMigrationReview): Promise<void> {
  requireMigrationSchema(db);
  const { legacyPaymentMigrationPolicy } = await import("./legacy-payment-migration.js");
  const policy = legacyPaymentMigrationPolicy(review);
  await db.atomic(async (tx) => {
    const state = await lockState(tx);
    if (!(await usesLegacyPolicy(tx)))
      throw new Fault("migration_not_prepared", "Apply the isolated legacy receiving schema before pinning a policy.");
    if ((await ledgerId(tx)) !== policy.receivingLedgerId || state.mode !== "isolated" || state.migration_id)
      throw new Fault("migration_receiver_mismatch", "Pin a policy on the exact unused isolated legacy receiving ledger.", 409);
    await assertAssets(tx, review.source.receiver);
    await tx.query(
      `INSERT INTO payment_legacy_migration_policy
       (receiving_ledger_id,source_ledger_id,source_checkpoint,receiver_manifest_sha256,
        source_review_sha256,custody_review_sha256,approver)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (singleton) DO NOTHING`,
      policyValues(policy),
    );
    await assertLegacyPolicy(tx, policy);
  });
}

export async function assertLegacyPaymentRuntimeBinding(
  db: Database,
  review: LegacyPaymentMigrationReview,
  runtime: { genesisHash: string; programId: string; configId: string; mint: string; decimals: number; operator?: string },
): Promise<string> {
  requireMigrationSchema(db);
  const { legacyPaymentMigrationPolicy } = await import("./legacy-payment-migration.js");
  const policy = legacyPaymentMigrationPolicy(review);
  const { receiver } = review.source;
  if (runtime.genesisHash !== receiver.genesisHash || runtime.programId !== receiver.programId ||
      runtime.configId !== receiver.configId ||
      !receiver.assets.some(({ mint, decimals }) => mint === runtime.mint && decimals === runtime.decimals) ||
      (runtime.operator !== undefined && runtime.operator !== review.receivingVault.operator))
    throw new Fault("legacy_runtime_mismatch", "This runtime configuration differs from the reviewed legacy receiver.", 409);
  return db.atomic(async (tx) => {
    const { rows: [state] } = await tx.query<{ mode: string; migration_id: string | null }>(
      "SELECT mode,migration_id FROM deployment_state WHERE singleton",
    );
    if (!state)
      throw new Fault("migration_not_prepared", "This ledger has no deployment state.");
    if (!(await usesLegacyPolicy(tx)) || (await ledgerId(tx)) !== policy.receivingLedgerId)
      throw new Fault("legacy_runtime_mismatch", "Use the exact legacy receiving ledger for this runtime.", 409);
    await assertLegacyPolicy(tx, policy);
    await assertAssets(tx, receiver);
    if (state.mode === "serving") {
      const activation = await tx.query(
        "SELECT 1 FROM schema_migrations WHERE version=18",
      );
      if (!state.migration_id || !activation.rowCount)
        throw new Fault("legacy_runtime_mismatch", "The legacy receiver has no guarded service activation.", 409);
      const receipt = await tx.query(
        `SELECT 1 FROM payment_legacy_activation_receipt a
           JOIN deployment_state d ON d.singleton AND d.migration_id=a.migration_id AND d.activated_at=a.activated_at
           JOIN payment_legacy_migration_receipt i ON i.migration_id=a.migration_id AND i.approval_sha256=a.import_approval_sha256
          WHERE a.receiving_ledger_id=$1 AND a.receiver_manifest_sha256=$2 AND a.approver=$3`,
        [policy.receivingLedgerId, policy.receiverManifestSha256, policy.approver],
      );
      if (!receipt.rowCount)
        throw new Fault("legacy_runtime_mismatch", "The service state differs from the reviewed activation receipt.", 409);
    }
    return state.mode;
  });
}

export async function importLegacyCustodyApproved(
  ledger: Ledger,
  snapshot: Snapshot,
  review: LegacyPaymentMigrationReview,
  evidence: LegacyPaymentMigrationEvidence,
  signature: string,
): Promise<string> {
  const { verifyLegacyPaymentMigration } = await import("./legacy-payment-migration.js");
  const proof = verifyLegacyPaymentMigration(snapshot, review, evidence);
  if (!verifyWallet(proof.policy.approver, proof.approvalMessage, signature))
    throw new Fault("invalid_approval", "The legacy custody approval signature is invalid.", 401);
  const approvalSha256 = createHash("sha256").update(proof.approvalMessage).digest("hex");
  return importPaymentSnapshot(ledger, snapshot, signatureBytes(signature).toString("base64"), {
    approver: proof.policy.approver, source: review.source.source, receiver: review.source.receiver,
  }, { kind: "legacy", proof, approvalSha256 });
}

async function importPaymentSnapshot(
  ledger: Ledger,
  snapshot: Snapshot | LegacySnapshot,
  signature: string,
  approval: MigrationApproval,
  authorization: ImportAuthorization,
): Promise<string> {
  validateMigrationSnapshot(snapshot);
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
  if (authorization.kind === "native" && !verifyWallet(approver, message, signature))
    throw new Fault("invalid_approval", "The migration approval signature is invalid.", 401);
  const id = createHash("sha256").update(message).digest("hex");
  if (authorization.kind === "legacy" && authorization.proof.snapshotSha256 !== id)
    throw new Fault("invalid_approval", "The approved legacy snapshot changed during verification.", 409);
  const { balances, totals } = summarizeMigrationSnapshotBalances(snapshot);

  async function checkReceiver(tx: Tx): Promise<boolean> {
    const state = await lockState(tx);
    if ((await ledgerId(tx)) !== receiver.ledgerId)
      throw new Fault("migration_receiver_mismatch", "This ledger is not the approved receiver.", 409);
    const legacy = await usesLegacyPolicy(tx);
    if (authorization.kind === "legacy") {
      if (!legacy) throw new Fault("migration_not_prepared", "Apply the isolated legacy receiving schema before importing.");
      await assertLegacyPolicy(tx, authorization.proof.policy);
    } else if (legacy) {
      throw new Fault("legacy_custody_approval_required", "A signed legacy custody approval is required on this ledger.", 409);
    }
    await assertAssets(tx, receiver);
    if (state.migration_id === id) {
      const receipt = await tx.query(
        "SELECT 1 FROM payment_migration_import WHERE migration_id=$1 AND receiving_ledger_id=$2",
        [id, receiver.ledgerId],
      );
      if (receipt.rowCount) {
        if (authorization.kind === "legacy") {
          const match = await tx.query(
            `SELECT 1 FROM payment_legacy_migration_receipt WHERE migration_id=$1 AND approval_sha256=$2
               AND approval_signature=$3 AND payment_sha256=$4 AND inventory_sha256=$5
               AND custody_sha256=$6 AND receiving_transfer_sha256=$7`,
            receiptValues(authorization),
          );
          if (!match.rowCount)
            throw new Fault("legacy_receipt_conflict", "This snapshot was imported with different custody evidence.", 409);
        }
        return true;
      }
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

  function receiptValues(legacy: Extract<ImportAuthorization, { kind: "legacy" }>) {
    return [
      id, legacy.approvalSha256, signature, legacy.proof.paymentSha256,
      legacy.proof.inventorySha256, legacy.proof.custodySha256, legacy.proof.receivingTransferSha256,
    ];
  }

  if (await ledger.db.atomic(checkReceiver)) return id;
  // The operator reads finalized custody from the reviewed receiving vault.
  // Check every approved asset, including those with zero liabilities.
  const provenAmounts = authorization.kind === "legacy"
    ? new Map(authorization.proof.mints.map(({ mint, atoms }) => [mint, atoms]))
    : undefined;
  for (const [mint, total] of totals) {
    const observed = authorization.kind === "native" ? await authorization.backing(mint) : provenAmounts?.get(mint);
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
    if (authorization.kind === "legacy") {
      await tx.query(
        `INSERT INTO payment_legacy_migration_receipt
         (migration_id,approval_sha256,approval_signature,payment_sha256,inventory_sha256,custody_sha256,receiving_transfer_sha256)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        receiptValues(authorization),
      );
    }
    await tx.query(
      "UPDATE deployment_state SET mode='frozen',migration_id=$1 WHERE singleton",
      [id],
    );
  });
  return id;
}
