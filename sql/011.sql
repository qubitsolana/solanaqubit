BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Resumable migration plans require a dedicated rehearsal schema';
  END IF;
END;
$$;

ALTER TABLE source_migration_holds
  ADD COLUMN reviewed_command bytea,
  ADD COLUMN reviewed_target bytea,
  ADD CONSTRAINT source_migration_reviewed_plan_required CHECK (
    reviewed_command IS NOT NULL AND octet_length(reviewed_command) = 217 AND
    reviewed_target IS NOT NULL AND octet_length(reviewed_target) = 232
  ) NOT VALID;
COMMIT;
