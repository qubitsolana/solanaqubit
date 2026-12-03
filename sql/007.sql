BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Source migration expiry requires a dedicated rehearsal schema';
  END IF;
END;
$$;

ALTER TABLE source_migration_debits RENAME TO source_migration_outcomes;
ALTER TABLE source_migration_outcomes
  ADD COLUMN outcome text NOT NULL DEFAULT 'debited' CHECK (outcome IN ('debited', 'expired')),
  ADD COLUMN clock_unix_timestamp bigint,
  ADD CONSTRAINT source_migration_outcome_evidence CHECK (
    (outcome = 'debited' AND clock_unix_timestamp IS NULL) OR
    (outcome = 'expired' AND clock_unix_timestamp IS NOT NULL AND clock_unix_timestamp >= 0)
  );
ALTER TABLE source_migration_outcomes ALTER COLUMN outcome DROP DEFAULT;
ALTER TRIGGER immutable_source_migration_debits ON source_migration_outcomes
  RENAME TO immutable_source_migration_outcomes;
COMMIT;
