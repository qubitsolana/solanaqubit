import { createHash } from "node:crypto";
import { verifyWallet } from "./auth.js";
import type { Database, Tx } from "./database.js";
import { assertNoUnresolvedDeposits } from "./deposits.js";
import { Fault } from "./domain.js";
import { signatureBytes } from "./encoding.js";
import { type LegacyActivationImportInput, resolveLegacyActivationImport } from "./legacy-activation-import.js";
import {
  type LegacyActivationPublicEvidence,
  verifyLegacyActivationPublicBank,
} from "./legacy-activation-public-bank.js";
import {
  type LegacyActivationSourceFenceEvidence,
  verifyLegacyActivationSourceFence,
} from "./legacy-activation-source-fence.js";
import { legacyPaymentMigrationPolicy, type LegacyPaymentMigrationReview } from "./legacy-payment-migration.js";
import { LEGACY_PAYMENT_MIGRATION_VERSIONS, type Snapshot } from "./migration.js";

export const LEGACY_PAYMENT_ACTIVATION_VERSIONS = [...LEGACY_PAYMENT_MIGRATION_VERSIONS, 18] as const;
const maximumObservationAgeMs = 5 * 60 * 1000;
const sha256 = (message: string) => createHash("sha256").update(message).digest("hex");

export type LegacyPaymentActivationEvidence = {
  sourceFence: LegacyActivationSourceFenceEvidence;
  publicBank: LegacyActivationPublicEvidence;
};

type Result = { migrationId: string; mode: "serving" | "frozen"; activatedAt: string };
type ResolvedImport = ReturnType<typeof resolveLegacyActivationImport>;
type Imported = ResolvedImport["imported"];
type Policy = ReturnType<typeof legacyPaymentMigrationPolicy>;
type Target = {
  mode: "serving" | "frozen";
  activated_at: Date | null;
  installed: boolean;
  import_approval: string;
  import_signature: string;
  payment_sha256: string;
  inventory_sha256: string;
  custody_sha256: string;
  receiving_transfer_sha256: string;
  imported_ms: string;
  now_ms: string;
};

async function exactTarget(tx: Tx, policy: Policy, migrationId: string): Promise<Target> {
  if (!/^[a-f0-9]{64}$/.test(migrationId))
    throw new Fault("invalid_migration_id", "Provide the verified receiving migration ID.");
  const { rows: [target] } = await tx.query<Target>(
    `SELECT d.mode, d.activated_at, r.approval_sha256 AS import_approval, r.approval_signature AS import_signature,
            r.payment_sha256, r.inventory_sha256, r.custody_sha256, r.receiving_transfer_sha256,
            ceil(extract(epoch FROM i.imported_at)*1000)::bigint AS imported_ms,
            floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now_ms,
            EXISTS (SELECT 1 FROM schema_migrations WHERE version=18) AS installed
       FROM deployment_state d
       JOIN payment_migration_import i ON i.migration_id=d.migration_id
       JOIN payment_migration_ledger_identity l ON l.ledger_id=i.receiving_ledger_id
       JOIN payment_legacy_migration_receipt r
         ON r.migration_id=i.migration_id AND r.approval_signature=i.approval_signature
       JOIN payment_legacy_migration_policy p
         ON p.receiving_ledger_id=i.receiving_ledger_id AND p.source_ledger_id=i.source_ledger_id
         AND p.source_checkpoint=i.source_checkpoint AND p.approver=i.approver
      WHERE d.singleton AND l.singleton AND p.singleton AND l.schema_name=pg_catalog.current_schema()
        AND d.migration_id=$1 AND p.receiving_ledger_id=$2 AND p.source_ledger_id=$3 AND p.source_checkpoint=$4
        AND p.receiver_manifest_sha256=$5 AND p.source_review_sha256=$6 AND p.custody_review_sha256=$7
        AND p.approver=$8 AND d.mode IN ('frozen','serving') FOR UPDATE OF d`,
    [migrationId, policy.receivingLedgerId, policy.sourceLedgerId, policy.sourceCheckpoint,
      policy.receiverManifestSha256, policy.sourceReviewSha256, policy.custodyReviewSha256, policy.approver],
  );
  if (!target) throw new Fault("activation_target_mismatch", "Use the exact imported receiver and its pinned policy.", 409);
  return target;
}

function assertImport(target: Target, { imported, approvalSignature }: ResolvedImport) {
  if (target.import_approval !== sha256(imported.approvalMessage) ||
      (approvalSignature !== undefined && target.import_signature !== approvalSignature) ||
      target.payment_sha256 !== imported.paymentSha256 || target.inventory_sha256 !== imported.inventorySha256 ||
      target.custody_sha256 !== imported.custodySha256 ||
      target.receiving_transfer_sha256 !== imported.receivingTransferSha256)
    throw new Fault("activation_import_mismatch", "The verified input differs from the recorded custody import.", 409);
}

function activationProof(snapshot: Snapshot, review: LegacyPaymentMigrationReview,
  activation: LegacyPaymentActivationEvidence, resolved: ResolvedImport, target: Target) {
  assertImport(target, resolved);
  const { imported, opening } = resolved;
  const sourceTime = activation.sourceFence.observation.observedAtMs;
  const publicTime = activation.publicBank.observedAtMs;
  const validFromMs = Math.max(sourceTime, publicTime);
  const validUntilMs = Math.min(sourceTime, publicTime) + maximumObservationAgeMs;
  if (![sourceTime, publicTime, validFromMs, validUntilMs].every(Number.isSafeInteger) || validFromMs >= validUntilMs ||
      validUntilMs > 8_640_000_000_000_000)
    throw new Fault("activation_window", "The activation observations need a shared valid interval.");
  // Validate the signed interval independent of wall time. This permits historical exact receipt retries.
  const freshness = { notBeforeMs: Number(target.imported_ms), nowMs: validFromMs, maxAgeMs: maximumObservationAgeMs };
  const source = verifyLegacyActivationSourceFence({ review, imported }, activation.sourceFence, freshness);
  const bank = verifyLegacyActivationPublicBank(
    { review, imported, opening }, activation.publicBank, freshness,
  );
  const statement = {
    migrationId: imported.snapshotSha256,
    receiverLedgerId: imported.policy.receivingLedgerId,
    receiverManifestSha256: imported.policy.receiverManifestSha256,
    sourceLedgerId: snapshot.source.ledgerId,
    sourceCheckpoint: snapshot.source.checkpoint,
    importApprovalSha256: target.import_approval,
    approver: imported.policy.approver,
    sourceFenceSha256: source.sourceFenceSha256,
    publicBankSha256: bank.publicBankSha256,
    validFrom: new Date(validFromMs).toISOString(),
    validUntil: new Date(validUntilMs).toISOString(),
  };
  const approvalMessage = "Solana Qubit legacy receiver activation v1\n" + JSON.stringify(statement);
  return { ...statement, approvalMessage, activationProofSha256: sha256(approvalMessage), validFromMs, validUntilMs };
}

type Proof = ReturnType<typeof activationProof>;

function requireFresh(target: Target, proof: Proof) {
  const now = Number(target.now_ms);
  if (!Number.isSafeInteger(now) || now < proof.validFromMs || now >= proof.validUntilMs)
    throw new Fault("activation_window", "The activation observations are outside the valid interval at this database.", 409);
}

async function assertFrozenInventory(tx: Tx, snapshot: Snapshot, imported: Imported) {
  await assertNoUnresolvedDeposits(tx);
  if ((await tx.query("SELECT 1 FROM payout_jobs WHERE phase NOT IN ('released','refunded') LIMIT 1")).rowCount)
    throw new Fault("activation_pending_payouts", "Resolve every in-flight payout before legacy activation.", 409);
  const assets = await tx.query<{ mint: string; decimals: number; backing: string }>(
    "SELECT mint,decimals,backing::text FROM assets",
  );
  const backing = new Map(imported.mints.map(({ mint, atoms }) => [mint, atoms]));
  const decimals = new Map(snapshot.receiver.assets.map((asset) => [asset.mint, asset.decimals]));
  const balances = await tx.query<{ mint: string; owner: string; available: string; reserved: string }>(
    "SELECT mint,owner,available::text,reserved::text FROM balances WHERE available<>0 OR reserved<>0",
  );
  const available = new Map(snapshot.balances.map((row) => [row.mint + ":" + row.owner, row.available]));
  if (assets.rows.length !== decimals.size ||
      assets.rows.some((row) => row.decimals !== decimals.get(row.mint) || row.backing !== backing.get(row.mint)) ||
      balances.rows.length !== available.size ||
      balances.rows.some((row) => row.reserved !== "0" || row.available !== available.get(row.mint + ":" + row.owner)))
    throw new Fault("activation_inventory_drift", "The frozen receiver no longer matches the exact imported balances.", 409);
}

async function lockActivation(tx: Tx) {
  await tx.query("LOCK TABLE deployment_state IN EXCLUSIVE MODE");
  await tx.query("LOCK TABLE assets, operations, balances, pending_deposits, payout_jobs IN SHARE ROW EXCLUSIVE MODE");
}

export async function prepareLegacyPaymentActivation(
  db: Database, snapshot: Snapshot, review: LegacyPaymentMigrationReview,
  importEvidence: LegacyActivationImportInput, activation: LegacyPaymentActivationEvidence,
) {
  const resolved = resolveLegacyActivationImport(snapshot, review, importEvidence);
  const { imported } = resolved;
  const initial = await db.atomic((tx) => exactTarget(tx, imported.policy, imported.snapshotSha256));
  const proof = activationProof(snapshot, review, activation, resolved, initial);
  return db.atomic(async (tx) => {
    await lockActivation(tx);
    const target = await exactTarget(tx, imported.policy, imported.snapshotSha256);
    if (target.mode !== "frozen" || target.activated_at)
      throw new Fault("activation_already_used", "This receiver already has an activation receipt.", 409);
    assertImport(target, resolved);
    requireFresh(target, proof);
    await assertFrozenInventory(tx, snapshot, imported);
    return proof;
  });
}

async function recordedActivation(tx: Tx, migrationId: string) {
  const { rows: [receipt] } = await tx.query<{
    approval_signature: string; activation_proof_sha256: string; activated_at: Date;
  }>(
    `SELECT r.approval_signature,r.activation_proof_sha256,r.activated_at
       FROM payment_legacy_activation_receipt r JOIN deployment_state d
         ON d.singleton AND d.migration_id=r.migration_id AND d.activated_at=r.activated_at
      WHERE r.migration_id=$1`,
    [migrationId],
  );
  return receipt;
}

export async function activateLegacyReceiver(
  db: Database, snapshot: Snapshot, review: LegacyPaymentMigrationReview,
  importEvidence: LegacyActivationImportInput, activation: LegacyPaymentActivationEvidence, signature: string,
): Promise<Result> {
  const resolved = resolveLegacyActivationImport(snapshot, review, importEvidence);
  const { imported } = resolved;
  const id = imported.snapshotSha256;
  const initial = await db.atomic((tx) => exactTarget(tx, imported.policy, id));
  const proof = activationProof(snapshot, review, activation, resolved, initial);
  if (!verifyWallet(proof.approver, proof.approvalMessage, signature))
    throw new Fault("invalid_activation_approval", "The legacy activation approval signature is invalid.", 401);
  const canonicalSignature = signatureBytes(signature).toString("base64");
  if (!initial.installed) {
    requireFresh(initial, proof);
    if (!db.migrationVersions.includes(18))
      throw new Fault("activation_schema_required", "Use the guarded legacy receiving activation schema.");
    try {
      await db.migrate();
    } catch (error) {
      // A concurrent activation may install 018 after this operation took its first snapshot.
      const current = await db.atomic((tx) => exactTarget(tx, imported.policy, id));
      if (!current.installed) throw error;
      await db.migrate();
    }
  }
  return db.atomic(async (tx) => {
    await lockActivation(tx);
    const target = await exactTarget(tx, imported.policy, id);
    assertImport(target, resolved);
    if (!target.installed)
      throw new Fault("activation_schema_required", "Use the guarded legacy receiving activation schema.");
    if (target.activated_at) {
      const receipt = await recordedActivation(tx, id);
      if (!receipt || receipt.activation_proof_sha256 !== proof.activationProofSha256 ||
          receipt.approval_signature !== canonicalSignature)
        throw new Fault("activation_receipt_conflict", "This migration already has a different activation receipt.", 409);
      return { migrationId: id, mode: target.mode, activatedAt: receipt.activated_at.toISOString() };
    }
    if (target.mode !== "frozen")
      throw new Fault("activation_state_invalid", "Activate only the frozen receiving ledger.", 409);
    requireFresh(target, proof);
    await assertFrozenInventory(tx, snapshot, imported);
    const { rows: [receipt] } = await tx.query<{ activated_at: Date }>(
      `INSERT INTO payment_legacy_activation_receipt(
        migration_id,receiving_ledger_id,receiver_manifest_sha256,import_approval_sha256,
        activation_proof_sha256,approval_signature,source_fence_sha256,public_bank_sha256,approver,valid_from,valid_until
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING activated_at`,
      [id, proof.receiverLedgerId, proof.receiverManifestSha256, proof.importApprovalSha256,
        proof.activationProofSha256, canonicalSignature, proof.sourceFenceSha256, proof.publicBankSha256,
        proof.approver, proof.validFrom, proof.validUntil],
    );
    return { migrationId: id, mode: "serving", activatedAt: receipt!.activated_at.toISOString() };
  });
}

export async function freezeLegacyReceiver(db: Database, review: LegacyPaymentMigrationReview, migrationId: string): Promise<Result> {
  const policy = legacyPaymentMigrationPolicy(review);
  return db.atomic(async (tx) => {
    await tx.query("LOCK TABLE deployment_state IN EXCLUSIVE MODE");
    const target = await exactTarget(tx, policy, migrationId);
    if (!target.installed || !target.activated_at)
      throw new Fault("activation_state_invalid", "Freeze the exact activated legacy receiving ledger.", 409);
    const receipt = await recordedActivation(tx, migrationId);
    if (!receipt)
      throw new Fault("activation_state_invalid", "The receiver's activation receipt is missing or inconsistent.", 409);
    await tx.query("UPDATE deployment_state SET mode='frozen' WHERE singleton AND mode='serving'");
    return { migrationId, mode: "frozen", activatedAt: receipt.activated_at.toISOString() };
  });
}
