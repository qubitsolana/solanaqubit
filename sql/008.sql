BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Durable migration custody requires a dedicated rehearsal schema';
  END IF;
END;
$$;

ALTER TABLE source_migration_holds
  ADD COLUMN custody_baseline jsonb,
  ADD CONSTRAINT source_migration_custody_baseline_required CHECK (
    custody_baseline IS NOT NULL AND jsonb_typeof(custody_baseline) = 'object'
  ) NOT VALID;

ALTER TABLE source_migration_outcomes
  ADD COLUMN custody_result jsonb,
  ADD CONSTRAINT source_migration_custody_result_required CHECK (
    (outcome = 'expired' AND custody_result IS NULL) OR
    (outcome = 'debited' AND custody_result IS NOT NULL AND jsonb_typeof(custody_result) = 'object')
  ) NOT VALID;
COMMIT;
