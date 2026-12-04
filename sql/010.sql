BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Migration submissions require a dedicated rehearsal schema';
  END IF;
  LOCK TABLE source_migration_holds, source_migration_outcomes IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (
    SELECT 1 FROM source_migration_holds h
    LEFT JOIN source_migration_outcomes o USING (receipt_address)
    WHERE o.receipt_address IS NULL
  ) THEN
    RAISE EXCEPTION 'Resolve open source migration holds before enabling submission records';
  END IF;
END;
$$;

CREATE TABLE source_migration_submission_attempts (
  receipt_address text NOT NULL REFERENCES source_migration_holds(receipt_address),
  signature text NOT NULL UNIQUE CHECK (signature ~ '^[1-9A-HJ-NP-Za-km-z]{64,88}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (receipt_address, signature)
);

CREATE TRIGGER immutable_source_migration_submission_attempts
BEFORE UPDATE OR DELETE ON source_migration_submission_attempts
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();

ALTER TABLE source_migration_outcomes
  ADD COLUMN submission_signature text GENERATED ALWAYS AS (transaction_custody->>'signature') STORED,
  ADD CONSTRAINT source_migration_submission_required CHECK (
    outcome = 'expired' OR submission_signature IS NOT NULL
  ) NOT VALID,
  ADD CONSTRAINT source_migration_submission_recorded FOREIGN KEY (receipt_address, submission_signature)
    REFERENCES source_migration_submission_attempts(receipt_address, signature) NOT VALID;
COMMIT;
