BEGIN;
CREATE TABLE quantum_deposit_attempts (
  signature text PRIMARY KEY CHECK (length(signature) BETWEEN 64 AND 88),
  policy text NOT NULL REFERENCES quantum_accounts(policy),
  recorded_epoch numeric(20,0) NOT NULL CHECK (recorded_epoch BETWEEN 0 AND 18446744073709551615),
  receipt text NOT NULL,
  payer text NOT NULL,
  mint text NOT NULL REFERENCES assets(mint),
  amount numeric(20,0) NOT NULL CHECK (amount BETWEEN 1 AND 18446744073709551615),
  nonce_hash bytea NOT NULL CHECK (octet_length(nonce_hash) = 32),
  message_hash bytea NOT NULL CHECK (octet_length(message_hash) = 32),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX quantum_deposit_attempts_recent
  ON quantum_deposit_attempts(policy, recorded_at DESC, signature DESC);

-- Receipt credit is unique in the ledger. Several signatures can name the same receipt.
CREATE TRIGGER immutable_quantum_deposit_attempts
BEFORE UPDATE OR DELETE ON quantum_deposit_attempts
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_quantum_deposit_attempts_truncate
BEFORE TRUNCATE ON quantum_deposit_attempts
FOR EACH STATEMENT EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
