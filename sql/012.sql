BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Migration corroboration requires a dedicated rehearsal schema';
  END IF;
END;
$$;

ALTER TABLE source_migration_outcomes
  ADD COLUMN corroborated_slot bigint,
  ADD COLUMN corroborated_clock_unix_timestamp bigint,
  ADD CONSTRAINT source_migration_corroboration_required CHECK (
    corroborated_slot IS NOT NULL AND corroborated_slot >= finalized_slot AND (
      (outcome = 'debited' AND transaction_custody IS NOT NULL AND corroborated_clock_unix_timestamp IS NULL) OR
      (outcome = 'expired' AND corroborated_clock_unix_timestamp IS NOT NULL AND
       corroborated_clock_unix_timestamp >= clock_unix_timestamp AND
       (corroborated_slot > finalized_slot OR corroborated_clock_unix_timestamp = clock_unix_timestamp))
    )
  ) NOT VALID;
COMMIT;
