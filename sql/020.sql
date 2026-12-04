BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_successor_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0
     OR (SELECT array_agg(version ORDER BY version) FROM schema_migrations)
        IS DISTINCT FROM ARRAY[1,2,5,13,15] THEN
    RAISE EXCEPTION 'A source writer permit requires the exact pinned receiving rehearsal schema';
  END IF;

  -- Serialize with earlier receiving operations before checking for old credits.
  UPDATE deployment_state SET mode = mode WHERE singleton AND mode = 'isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A source writer permit requires an isolated receiving rehearsal ledger';
  END IF;
  LOCK TABLE successor_receipt_credits IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM successor_receipt_credits) THEN
    RAISE EXCEPTION 'A source writer permit requires a receiving rehearsal with no receipt credits';
  END IF;
END;
$$;

ALTER TABLE successor_receipt_credits
  ADD COLUMN source_writer_claim_id uuid NOT NULL UNIQUE;
CREATE TRIGGER immutable_successor_receipt_credits_truncate
BEFORE TRUNCATE ON successor_receipt_credits
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
