BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0
     OR (SELECT array_agg(version ORDER BY version) FROM schema_migrations)
        IS DISTINCT FROM ARRAY[1,2,6,7,8,9,10,11,12,14,19,22] THEN
    RAISE EXCEPTION 'Signing admissions require the exact fenced source rehearsal schema';
  END IF;
  UPDATE deployment_state SET mode=mode WHERE singleton AND mode='isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Signing admissions require an isolated source rehearsal ledger';
  END IF;
  LOCK TABLE source_migration_holds, source_migration_outcomes IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM source_migration_holds h
    WHERE NOT EXISTS (SELECT 1 FROM source_migration_outcomes o WHERE o.receipt_address=h.receipt_address)
  ) THEN
    RAISE EXCEPTION 'Resolve open source migration holds before enabling signing admissions';
  END IF;
END;
$$;

CREATE TABLE source_migration_signing_admissions (
  receipt_address text NOT NULL REFERENCES source_migration_holds(receipt_address),
  signature text NOT NULL CHECK (signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  wire_hash text NOT NULL CHECK (wire_hash ~ '^[a-f0-9]{64}$'),
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[a-f0-9]{64}$'),
  writer_fingerprint text NOT NULL CHECK (writer_fingerprint ~ '^[a-f0-9]{64}$'),
  message_hash text NOT NULL CHECK (message_hash ~ '^[a-f0-9]{64}$'),
  instruction_hash text NOT NULL CHECK (instruction_hash ~ '^[a-f0-9]{64}$'),
  owner_proof text NOT NULL,
  operator_proof text NOT NULL,
  operator_epoch numeric(20,0) NOT NULL CHECK (operator_epoch >= 0),
  reference text NOT NULL CHECK (reference ~ '^[a-f0-9]{64}$'),
  finalized_slot bigint NOT NULL CHECK (finalized_slot >= 0),
  PRIMARY KEY (receipt_address, signature)
);

CREATE TRIGGER immutable_source_migration_signing_admissions
BEFORE UPDATE OR DELETE ON source_migration_signing_admissions
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_source_migration_signing_admissions_truncate
BEFORE TRUNCATE ON source_migration_signing_admissions
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();

ALTER TABLE source_migration_submission_attempts
  ADD CONSTRAINT admitted_migration_submission FOREIGN KEY(receipt_address, signature)
    REFERENCES source_migration_signing_admissions(receipt_address, signature) NOT VALID;
COMMIT;
