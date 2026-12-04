BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0
     OR NOT EXISTS (SELECT 1 FROM deployment_state WHERE singleton AND mode='isolated')
     OR (SELECT array_agg(version ORDER BY version) FROM schema_migrations)
        IS DISTINCT FROM ARRAY[1,2,6,7,8,9,10,11,12,14,19] THEN
    RAISE EXCEPTION 'Successor credit attempts require the exact fenced source rehearsal schema';
  END IF;
END;
$$;

CREATE TABLE source_migration_successor_credit_attempts (
  permit_id uuid NOT NULL REFERENCES source_migration_successor_credit_permits(permit_id),
  attempt_number bigint NOT NULL CHECK (attempt_number >= 1),
  attempt_id uuid NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (permit_id, attempt_number)
);

CREATE TABLE source_migration_successor_credit_rollbacks (
  attempt_id uuid PRIMARY KEY REFERENCES source_migration_successor_credit_attempts(attempt_id),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER immutable_successor_credit_attempts
BEFORE UPDATE OR DELETE ON source_migration_successor_credit_attempts
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_successor_credit_attempts_truncate
BEFORE TRUNCATE ON source_migration_successor_credit_attempts
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();

CREATE TRIGGER immutable_successor_credit_rollbacks
BEFORE UPDATE OR DELETE ON source_migration_successor_credit_rollbacks
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_successor_credit_rollbacks_truncate
BEFORE TRUNCATE ON source_migration_successor_credit_rollbacks
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
