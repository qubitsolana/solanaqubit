BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_source_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Source migration requires a dedicated rehearsal schema';
  END IF;
END;
$$;

CREATE TABLE source_migration_binding (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  genesis_hash text NOT NULL,
  source_program_id text NOT NULL,
  source_config_id text NOT NULL,
  successor_program_id text NOT NULL,
  successor_config_id text NOT NULL,
  CHECK (source_program_id <> successor_program_id)
);

CREATE TABLE source_migration_holds (
  receipt_address text PRIMARY KEY,
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[a-f0-9]{64}$'),
  policy text NOT NULL,
  asset text NOT NULL REFERENCES assets(mint),
  amount numeric(20,0) NOT NULL CHECK (amount BETWEEN 1 AND 18446744073709551615),
  observed_absent_slot bigint NOT NULL CHECK (observed_absent_slot >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (asset, policy) REFERENCES balances(mint, owner)
);

CREATE TABLE source_migration_debits (
  receipt_address text PRIMARY KEY REFERENCES source_migration_holds(receipt_address),
  finalized_slot bigint NOT NULL CHECK (finalized_slot >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER immutable_source_migration_binding BEFORE UPDATE OR DELETE ON source_migration_binding
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_source_migration_holds BEFORE UPDATE OR DELETE ON source_migration_holds
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_source_migration_debits BEFORE UPDATE OR DELETE ON source_migration_debits
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
