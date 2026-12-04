BEGIN;
LOCK TABLE deployment_state IN EXCLUSIVE MODE;
LOCK TABLE assets, operations, balances, pending_deposits, payout_jobs IN SHARE ROW EXCLUSIVE MODE;

CREATE FUNCTION payment_legacy_activation_target(receipt_id text)
RETURNS TABLE (
  receiving_ledger_id uuid, receiver_manifest_sha256 text, import_approval_sha256 text,
  approver text, import_signature text
)
LANGUAGE sql STABLE AS $$
  SELECT p.receiving_ledger_id, p.receiver_manifest_sha256, r.approval_sha256, p.approver, r.approval_signature
  FROM payment_legacy_migration_policy p
  JOIN payment_migration_ledger_identity l ON l.ledger_id = p.receiving_ledger_id
  JOIN payment_migration_import i
    ON i.receiving_ledger_id = p.receiving_ledger_id
    AND i.source_ledger_id = p.source_ledger_id
    AND i.source_checkpoint = p.source_checkpoint
    AND i.approver = p.approver
  JOIN payment_legacy_migration_receipt r
    ON r.migration_id = i.migration_id AND r.approval_signature = i.approval_signature
  WHERE p.singleton AND l.singleton AND l.schema_name = pg_catalog.current_schema()
    AND r.migration_id = receipt_id
$$;

CREATE FUNCTION assert_payment_legacy_activation_drained() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
       SELECT 1 FROM pending_deposits p
       WHERE p.state = 'submitted' AND NOT EXISTS (
         SELECT 1 FROM operations o
         WHERE o.source_receipt = p.receipt AND o.kind = 'deposit' AND o.state = 'credited'
       )
     ) OR EXISTS (SELECT 1 FROM payout_jobs WHERE phase NOT IN ('released', 'refunded')) OR
     EXISTS (SELECT 1 FROM balances WHERE reserved <> 0)
  THEN
    RAISE EXCEPTION 'Resolve every in-flight deposit and payout before legacy activation';
  END IF;
END;
$$;

DO $$
BEGIN
  -- Version the locked admission row so transactions holding an earlier snapshot must retry.
  UPDATE deployment_state SET mode = mode
  WHERE singleton AND mode = 'frozen' AND activated_at IS NULL AND migration_id IS NOT NULL
    AND EXISTS (SELECT 1 FROM payment_legacy_activation_target(migration_id));
  IF NOT FOUND OR pg_catalog.pg_my_temp_schema() <> 0 OR EXISTS (SELECT 1 FROM payment_migration_export) THEN
    RAISE EXCEPTION 'Prepare the exact frozen imported legacy receiver before installing activation';
  END IF;
  PERFORM assert_payment_legacy_activation_drained();
END;
$$;

CREATE TABLE payment_legacy_activation_receipt (
  migration_id text PRIMARY KEY REFERENCES payment_legacy_migration_receipt(migration_id),
  receiving_ledger_id uuid NOT NULL REFERENCES payment_migration_ledger_identity(ledger_id),
  receiver_manifest_sha256 text NOT NULL CHECK (receiver_manifest_sha256 ~ '^[a-f0-9]{64}$'),
  import_approval_sha256 text NOT NULL CHECK (import_approval_sha256 ~ '^[a-f0-9]{64}$'),
  activation_proof_sha256 text NOT NULL CHECK (
    activation_proof_sha256 ~ '^[a-f0-9]{64}$' AND activation_proof_sha256 <> import_approval_sha256
  ),
  approval_signature text NOT NULL CHECK (char_length(approval_signature) BETWEEN 1 AND 100),
  source_fence_sha256 text NOT NULL CHECK (source_fence_sha256 ~ '^[a-f0-9]{64}$'),
  public_bank_sha256 text NOT NULL CHECK (public_bank_sha256 ~ '^[a-f0-9]{64}$'),
  approver text NOT NULL CHECK (approver ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'),
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  activated_at timestamptz NOT NULL,
  CHECK (pg_catalog.isfinite(valid_from) AND pg_catalog.isfinite(valid_until) AND valid_from < valid_until)
);

CREATE TRIGGER immutable_payment_legacy_activation_receipt
  BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_legacy_activation_receipt
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();

-- Migration 018 applies only after a 017 import. The original 016 export seal still guards this row.
CREATE OR REPLACE FUNCTION guard_payment_legacy_migration_state() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  checked_at timestamptz;
BEGIN
  IF NEW.migration_id IS DISTINCT FROM OLD.migration_id OR NEW.mode NOT IN ('frozen', 'serving') THEN
    RAISE EXCEPTION 'An imported legacy receiver cannot change its migration or enter another mode';
  END IF;
  IF OLD.activated_at IS NOT NULL THEN
    IF NEW.activated_at IS DISTINCT FROM OLD.activated_at OR (OLD.mode = 'frozen' AND NEW.mode = 'serving') THEN
      RAISE EXCEPTION 'A legacy activation receipt cannot be replayed after freezing';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.mode = 'frozen' AND NEW.activated_at IS NULL THEN
    RETURN NEW;
  END IF;

  checked_at := pg_catalog.clock_timestamp();
  IF TG_TABLE_SCHEMA IS DISTINCT FROM pg_catalog.current_schema() OR pg_catalog.pg_my_temp_schema() <> 0 OR
     OLD.mode <> 'frozen' OR NEW.mode <> 'serving' OR NOT EXISTS (
       SELECT 1 FROM payment_legacy_activation_receipt r
       JOIN payment_legacy_activation_target(OLD.migration_id) t
         ON t.receiving_ledger_id = r.receiving_ledger_id
         AND t.approver = r.approver
         AND t.receiver_manifest_sha256 = r.receiver_manifest_sha256
         AND t.import_approval_sha256 = r.import_approval_sha256
         AND t.import_signature <> r.approval_signature
       WHERE r.migration_id = OLD.migration_id AND r.activated_at = NEW.activated_at
         AND r.valid_from <= r.activated_at AND checked_at < r.valid_until
     )
  THEN
    RAISE EXCEPTION 'A fresh policy-bound legacy activation receipt is required';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION prepare_payment_legacy_activation_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  LOCK TABLE deployment_state IN EXCLUSIVE MODE;
  LOCK TABLE assets, operations, balances, pending_deposits, payout_jobs IN SHARE ROW EXCLUSIVE MODE;
  IF TG_TABLE_SCHEMA IS DISTINCT FROM pg_catalog.current_schema() OR pg_catalog.pg_my_temp_schema() <> 0 OR
     NOT EXISTS (
       SELECT 1 FROM deployment_state d
       JOIN payment_legacy_activation_target(NEW.migration_id) t
         ON t.receiving_ledger_id = NEW.receiving_ledger_id
         AND t.approver = NEW.approver
         AND t.receiver_manifest_sha256 = NEW.receiver_manifest_sha256
         AND t.import_approval_sha256 = NEW.import_approval_sha256
         AND t.import_signature <> NEW.approval_signature
       WHERE d.singleton AND d.migration_id = NEW.migration_id
         AND d.mode = 'frozen' AND d.activated_at IS NULL
     )
  THEN
    RAISE EXCEPTION 'Activate only the exact frozen imported legacy receiver with its pinned approval';
  END IF;
  PERFORM assert_payment_legacy_activation_drained();
  NEW.activated_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION apply_payment_legacy_activation_receipt() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE deployment_state SET mode = 'serving', activated_at = NEW.activated_at
  WHERE singleton AND migration_id = NEW.migration_id AND mode = 'frozen' AND activated_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The legacy activation receiver is no longer eligible';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER prepare_payment_legacy_activation_receipt
  BEFORE INSERT ON payment_legacy_activation_receipt
  FOR EACH ROW EXECUTE FUNCTION prepare_payment_legacy_activation_receipt();
CREATE TRIGGER apply_payment_legacy_activation_receipt
  AFTER INSERT ON payment_legacy_activation_receipt
  FOR EACH ROW EXECUTE FUNCTION apply_payment_legacy_activation_receipt();
COMMIT;
