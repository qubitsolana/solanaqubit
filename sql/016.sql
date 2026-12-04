BEGIN;
CREATE TABLE payment_migration_ledger_identity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ledger_id uuid NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
  schema_name name NOT NULL DEFAULT pg_catalog.current_schema()
);
INSERT INTO payment_migration_ledger_identity DEFAULT VALUES;

CREATE TABLE payment_migration_export (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  snapshot jsonb NOT NULL
);
CREATE TABLE payment_migration_import (
  migration_id text PRIMARY KEY CHECK (migration_id ~ '^[a-f0-9]{64}$'),
  receiving_ledger_id uuid NOT NULL REFERENCES payment_migration_ledger_identity(ledger_id),
  source_ledger_id uuid NOT NULL,
  source_checkpoint uuid NOT NULL,
  approver text NOT NULL,
  approval_signature text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION reject_payment_migration_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payment migration records are immutable';
END;
$$;

CREATE TRIGGER immutable_payment_migration_identity
  BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_migration_ledger_identity
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();
CREATE TRIGGER immutable_payment_migration_export
  BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_migration_export
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();
CREATE TRIGGER immutable_payment_migration_import
  BEFORE UPDATE OR DELETE OR TRUNCATE ON payment_migration_import
  FOR EACH STATEMENT EXECUTE FUNCTION reject_payment_migration_history_mutation();

CREATE FUNCTION guard_payment_migration_state() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode <> 'frozen' AND EXISTS (SELECT 1 FROM payment_migration_export) THEN
    RAISE EXCEPTION 'A payment migration export has sealed this source ledger';
  END IF;
  IF NEW.migration_id IS DISTINCT FROM OLD.migration_id THEN
    IF OLD.migration_id IS NOT NULL OR NEW.mode <> 'frozen' OR NOT EXISTS (
      SELECT 1 FROM payment_migration_import i
      JOIN payment_migration_ledger_identity l ON l.ledger_id = i.receiving_ledger_id
      WHERE i.migration_id = NEW.migration_id AND l.schema_name = pg_catalog.current_schema()
    ) THEN
      RAISE EXCEPTION 'A receiver-bound payment migration approval is required';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER enforce_payment_migration_state
  BEFORE UPDATE OF mode, migration_id ON deployment_state
  FOR EACH ROW EXECUTE FUNCTION guard_payment_migration_state();
COMMIT;
