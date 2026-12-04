BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_successor_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Successor receipt credits require a dedicated rehearsal schema';
  END IF;
END;
$$;

CREATE TABLE successor_rehearsal_binding (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  genesis_hash text NOT NULL,
  source_program_id text NOT NULL,
  source_config_id text NOT NULL,
  successor_program_id text NOT NULL,
  successor_config_id text NOT NULL,
  CHECK (source_program_id <> successor_program_id)
);

CREATE TABLE successor_receipt_credits (
  genesis_hash text NOT NULL,
  source_program_id text NOT NULL,
  receipt_address text NOT NULL,
  evidence_hash text NOT NULL CHECK (evidence_hash ~ '^[a-f0-9]{64}$'),
  target_hash text NOT NULL CHECK (target_hash ~ '^[a-f0-9]{64}$'),
  finalized_slot bigint NOT NULL CHECK (finalized_slot >= 0),
  operation_id text NOT NULL UNIQUE REFERENCES operations(id) DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY (genesis_hash, source_program_id, receipt_address)
);
COMMIT;
