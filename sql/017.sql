BEGIN;
LOCK TABLE deployment_state IN EXCLUSIVE MODE;
LOCK TABLE assets IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF pg_catalog.pg_my_temp_schema() <> 0 OR NOT EXISTS (
    SELECT 1 FROM payment_migration_ledger_identity
    WHERE singleton AND schema_name = pg_catalog.current_schema()
  ) THEN
    RAISE EXCEPTION 'A legacy migration receiver requires its own ledger schema';
  END IF;

  -- Version the admission row before checking for prior ledger activity.
  UPDATE deployment_state SET mode = mode
  WHERE singleton AND mode = 'isolated' AND migration_id IS NULL AND activated_at IS NULL;
  IF NOT FOUND OR
     EXISTS (SELECT 1 FROM payment_migration_export) OR
     EXISTS (SELECT 1 FROM payment_migration_import) OR
     EXISTS (SELECT 1 FROM operations) OR
     EXISTS (SELECT 1 FROM pending_deposits) OR
     EXISTS (SELECT 1 FROM balances WHERE available <> 0 OR reserved <> 0) OR
     EXISTS (SELECT 1 FROM assets WHERE backing <> 0)
  THEN
    RAISE EXCEPTION 'A legacy migration receiver must be isolated and unused';
  END IF;
END;
$$;

CREATE TABLE payment_legacy_migration_policy (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  receiving_ledger_id uuid NOT NULL REFERENCES payment_migration_ledger_identity(ledger_id),
  source_ledger_id uuid NOT NULL CHECK (source_ledger_id <> receiving_ledger_id),
  source_checkpoint uuid NOT NULL,
  receiver_manifest_sha256 text NOT NULL CHECK (receiver_manifest_sha256 ~ '^[a-f0-9]{64}$'),
  source_review_sha256 text NOT NULL CHECK (source_review_sha256 ~ '^[a-f0-9]{64}$'),
  custody_review_sha256 text NOT NULL CHECK (custody_review_sha256 ~ '^[a-f0-9]{64}$'),
  approver text NOT NULL CHECK (approver ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
);

CREATE TABLE payment_legacy_migration_receipt (
  migration_id text PRIMARY KEY REFERENCES payment_migration_import(migration_id),
  approval_sha256 text NOT NULL CHECK (approval_sha256 ~ '^[a-f0-9]{64}$'),
  approval_signature text NOT NULL CHECK (char_length(approval_signature) BETWEEN 1 AND 100),
  payment_sha256 text NOT NULL CHECK (payment_sha256 ~ '^[a-f0-9]{64}$'),
  inventory_sha256 text NOT NULL CHECK (inventory_sha256 ~ '^[a-f0-9]{64}$'),
  custody_sha256 text NOT NULL CHECK (custody_sha256 ~ '^[a-f0-9]{64}$'),
  receiving_transfer_sha256 text NOT NULL CHECK (receiving_transfer_sha256 ~ '^[a-f0-9]{64}$')
);

CREATE TRIGGER immutable_payment_legacy_migration_policy
  BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_legacy_migration_policy
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();
CREATE TRIGGER immutable_payment_legacy_migration_receipt
  BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_legacy_migration_receipt
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();
CREATE TRIGGER preserve_payment_legacy_receiver_state
  BEFORE INSERT OR DELETE OR TRUNCATE ON deployment_state
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();

CREATE FUNCTION guard_payment_legacy_migration_state() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode NOT IN ('isolated', 'frozen') OR NEW.activated_at IS NOT NULL THEN
    RAISE EXCEPTION 'A legacy migration receiver cannot activate in this schema version';
  END IF;
  IF NEW.migration_id IS NOT NULL AND NEW.mode <> 'frozen' THEN
    RAISE EXCEPTION 'An imported legacy migration receiver must remain frozen';
  END IF;
  IF NEW.migration_id IS DISTINCT FROM OLD.migration_id THEN
    IF TG_TABLE_SCHEMA IS DISTINCT FROM pg_catalog.current_schema() OR
       pg_catalog.pg_my_temp_schema() <> 0 OR
       OLD.mode <> 'isolated' OR OLD.migration_id IS NOT NULL OR NEW.mode <> 'frozen' OR
       NOT EXISTS (
         SELECT 1 FROM payment_legacy_migration_policy p
         JOIN payment_migration_ledger_identity l ON l.ledger_id = p.receiving_ledger_id
         JOIN payment_migration_import i
           ON i.receiving_ledger_id = p.receiving_ledger_id
           AND i.source_ledger_id = p.source_ledger_id
           AND i.source_checkpoint = p.source_checkpoint
           AND i.approver = p.approver
         JOIN payment_legacy_migration_receipt r
           ON r.migration_id = i.migration_id AND r.approval_signature = i.approval_signature
         WHERE p.singleton AND i.migration_id = NEW.migration_id
           AND l.schema_name = pg_catalog.current_schema()
       ) THEN
      RAISE EXCEPTION 'A policy-bound legacy migration custody approval is required';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER enforce_payment_legacy_migration_state
  BEFORE UPDATE OF mode, migration_id, activated_at ON deployment_state
  FOR EACH ROW EXECUTE FUNCTION guard_payment_legacy_migration_state();
COMMIT;
