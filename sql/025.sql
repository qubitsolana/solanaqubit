BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0
     OR (SELECT array_agg(version ORDER BY version) FROM schema_migrations)
        IS DISTINCT FROM ARRAY[1,2,6,7,8,9,10,11,12,14,19,22,24] THEN
    RAISE EXCEPTION 'Credit outcomes require the exact signing-admission source rehearsal schema';
  END IF;
  UPDATE deployment_state SET mode=mode WHERE singleton AND mode='isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Credit outcomes require an isolated source rehearsal ledger';
  END IF;
  LOCK TABLE source_migration_successor_credit_permits IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM source_migration_successor_credit_permits) THEN
    RAISE EXCEPTION 'Credit outcomes require a source rehearsal with no existing credit permits';
  END IF;
END;
$$;

ALTER TABLE source_migration_successor_credit_attempts
  ADD COLUMN receiver_plan_hash text NOT NULL CHECK (receiver_plan_hash ~ '^[a-f0-9]{64}$');

CREATE TABLE source_migration_successor_credit_outcomes (
  permit_id uuid NOT NULL,
  attempt_number bigint NOT NULL,
  outcome text NOT NULL,
  receiver_evidence_hash text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (permit_id,attempt_number),
  FOREIGN KEY (permit_id,attempt_number)
    REFERENCES source_migration_successor_credit_attempts(permit_id,attempt_number),
  CHECK ((outcome='rolled_back' AND receiver_evidence_hash IS NULL)
    OR (outcome='credited' AND receiver_evidence_hash IS NOT NULL AND receiver_evidence_hash ~ '^[a-f0-9]{64}$'))
);
CREATE UNIQUE INDEX one_credit_outcome_permit
ON source_migration_successor_credit_outcomes (permit_id) WHERE outcome='credited';
CREATE TRIGGER immutable_successor_credit_outcomes
BEFORE UPDATE OR DELETE ON source_migration_successor_credit_outcomes
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_successor_credit_outcomes_truncate
BEFORE TRUNCATE ON source_migration_successor_credit_outcomes
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
