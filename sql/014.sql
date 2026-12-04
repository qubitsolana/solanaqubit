BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0 THEN
    RAISE EXCEPTION 'A successor ledger pin requires a dedicated source rehearsal schema';
  END IF;

  -- Version the row older rehearsal operations lock so their writes cannot
  -- straddle the empty-ledger check in a repeatable snapshot.
  UPDATE deployment_state SET mode = mode WHERE singleton AND mode = 'isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A successor ledger pin requires an isolated source rehearsal ledger';
  END IF;
  LOCK TABLE source_migration_holds IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM source_migration_holds) THEN
    RAISE EXCEPTION 'A successor ledger pin requires a source rehearsal with no migration holds';
  END IF;
END;
$$;

CREATE TABLE source_migration_successor_ledger (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ledger_id uuid NOT NULL UNIQUE
);

CREATE TRIGGER immutable_source_migration_successor_ledger
BEFORE UPDATE OR DELETE ON source_migration_successor_ledger
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_source_migration_successor_ledger_truncate
BEFORE TRUNCATE ON source_migration_successor_ledger
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();

ALTER TABLE source_migration_holds
  ADD COLUMN successor_ledger_id uuid NOT NULL
  REFERENCES source_migration_successor_ledger(ledger_id);
COMMIT;
