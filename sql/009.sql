BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Transaction-scoped migration custody requires a dedicated rehearsal schema';
  END IF;
END;
$$;

ALTER TABLE source_migration_outcomes
  ADD COLUMN transaction_custody jsonb,
  DROP CONSTRAINT source_migration_custody_result_required,
  ADD CONSTRAINT source_migration_transaction_custody_required CHECK (
    custody_result IS NULL AND (
      (outcome = 'expired' AND transaction_custody IS NULL) OR
      (outcome = 'debited' AND transaction_custody IS NOT NULL AND jsonb_typeof(transaction_custody) = 'object')
    )
  ) NOT VALID;
COMMIT;
