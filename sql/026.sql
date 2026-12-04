BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_successor_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0
     OR (SELECT array_agg(version ORDER BY version) FROM schema_migrations)
        IS DISTINCT FROM ARRAY[1,2,5,13,15,20] THEN
    RAISE EXCEPTION 'Source attempt binding requires the exact fenced receiving rehearsal schema';
  END IF;
  UPDATE deployment_state SET mode=mode WHERE singleton AND mode='isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source attempt binding requires an isolated receiving rehearsal ledger';
  END IF;
  LOCK TABLE successor_receipt_credits IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM successor_receipt_credits) THEN
    RAISE EXCEPTION 'Source attempt binding requires a receiving rehearsal with no existing receipt credits';
  END IF;
END;
$$;

ALTER TABLE successor_receipt_credits ADD COLUMN source_writer_attempt_id uuid NOT NULL UNIQUE;
COMMIT;
