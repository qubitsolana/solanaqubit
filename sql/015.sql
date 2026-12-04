BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_successor_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0 THEN
    RAISE EXCEPTION 'A ledger identity requires a dedicated successor rehearsal schema';
  END IF;

  -- Version the row older credit operations lock before checking for credits.
  UPDATE deployment_state SET mode = mode WHERE singleton AND mode = 'isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A ledger identity requires an isolated successor rehearsal ledger';
  END IF;
  LOCK TABLE successor_receipt_credits IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM successor_receipt_credits) THEN
    RAISE EXCEPTION 'A ledger identity requires a successor rehearsal with no receipt credits';
  END IF;
END;
$$;

CREATE TABLE successor_migration_ledger_identity (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ledger_id uuid NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
  schema_name name NOT NULL DEFAULT pg_catalog.current_schema()
);
INSERT INTO successor_migration_ledger_identity DEFAULT VALUES;

CREATE TRIGGER immutable_successor_migration_ledger_identity
BEFORE UPDATE OR DELETE ON successor_migration_ledger_identity
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_successor_migration_ledger_identity_truncate
BEFORE TRUNCATE ON successor_migration_ledger_identity
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();

ALTER TABLE successor_receipt_credits
  ADD COLUMN successor_ledger_id uuid NOT NULL
  REFERENCES successor_migration_ledger_identity(ledger_id);
COMMIT;
