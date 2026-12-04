BEGIN;
DO $$
DECLARE
  rehearsal_schema name := pg_catalog.current_schema();
BEGIN
  IF rehearsal_schema !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$'
     OR pg_catalog.current_schemas(false) IS DISTINCT FROM ARRAY[rehearsal_schema]
     OR pg_catalog.pg_my_temp_schema() <> 0
     OR (SELECT array_agg(version ORDER BY version) FROM schema_migrations)
        IS DISTINCT FROM ARRAY[1,2,6,7,8,9,10,11,12,14] THEN
    RAISE EXCEPTION 'A successor writer authority requires the exact pinned source rehearsal schema';
  END IF;

  -- Serialize with earlier source operations before checking for old holds.
  UPDATE deployment_state SET mode = mode WHERE singleton AND mode = 'isolated';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'A successor writer authority requires an isolated source rehearsal ledger';
  END IF;
  LOCK TABLE source_migration_holds, source_migration_outcomes IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM source_migration_holds) THEN
    RAISE EXCEPTION 'A successor writer authority requires a source rehearsal with no migration holds';
  END IF;
END;
$$;

CREATE TABLE source_migration_successor_writer (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ledger_id uuid NOT NULL UNIQUE REFERENCES source_migration_successor_ledger(ledger_id),
  cluster_id bigint NOT NULL CHECK (cluster_id <> 0),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$')
);

CREATE TRIGGER immutable_source_migration_successor_writer
BEFORE UPDATE OR DELETE ON source_migration_successor_writer
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_source_migration_successor_writer_truncate
BEFORE TRUNCATE ON source_migration_successor_writer
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();

ALTER TABLE source_migration_holds ADD CONSTRAINT source_writer_permit_hold
  UNIQUE (receipt_address, successor_ledger_id);
ALTER TABLE source_migration_outcomes ADD CONSTRAINT source_writer_permit_debit
  UNIQUE (receipt_address, outcome, corroborated_slot);

CREATE TABLE source_migration_successor_credit_permits (
  receipt_address text PRIMARY KEY,
  ledger_id uuid NOT NULL REFERENCES source_migration_successor_writer(ledger_id),
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  permit_id uuid NOT NULL UNIQUE DEFAULT pg_catalog.gen_random_uuid(),
  source_outcome text NOT NULL DEFAULT 'debited' CHECK (source_outcome = 'debited'),
  corroborated_slot bigint NOT NULL CHECK (corroborated_slot >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (receipt_address, ledger_id) REFERENCES source_migration_holds(receipt_address, successor_ledger_id),
  FOREIGN KEY (receipt_address, source_outcome, corroborated_slot)
    REFERENCES source_migration_outcomes(receipt_address, outcome, corroborated_slot)
);

CREATE TRIGGER immutable_source_migration_successor_credit_permits
BEFORE UPDATE OR DELETE ON source_migration_successor_credit_permits
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_source_migration_successor_credit_permits_truncate
BEFORE TRUNCATE ON source_migration_successor_credit_permits
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
