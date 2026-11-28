BEGIN;
CREATE TABLE IF NOT EXISTS assets (
  mint text PRIMARY KEY,
  symbol text NOT NULL,
  decimals integer NOT NULL CHECK (decimals BETWEEN 0 AND 18),
  backing numeric(20,0) NOT NULL DEFAULT 0 CHECK (backing BETWEEN 0 AND 18446744073709551615)
);
CREATE TABLE IF NOT EXISTS balances (
  mint text NOT NULL REFERENCES assets(mint),
  owner text NOT NULL,
  available numeric(20,0) NOT NULL DEFAULT 0 CHECK (available BETWEEN 0 AND 18446744073709551615),
  reserved numeric(20,0) NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND 18446744073709551615),
  PRIMARY KEY (mint, owner)
);
CREATE TABLE IF NOT EXISTS operations (
  id text PRIMARY KEY,
  fingerprint text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('deposit','send','withdraw')),
  mint text NOT NULL REFERENCES assets(mint),
  owner text NOT NULL,
  recipient text NOT NULL,
  amount numeric(20,0) NOT NULL CHECK (amount > 0 AND amount <= 18446744073709551615),
  fee numeric(20,0) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  state text NOT NULL,
  source_receipt text UNIQUE,
  settlement_signature text,
  wire_signature text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS operations_owner ON operations(owner, created_at DESC);
CREATE INDEX IF NOT EXISTS operations_recipient ON operations(recipient, created_at DESC);
CREATE TABLE IF NOT EXISTS journal (
  sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE,
  operation_id text NOT NULL REFERENCES operations(id),
  event_type text NOT NULL,
  entries jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION reject_journal_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Journal entries are immutable'; END;
$$;
CREATE OR REPLACE TRIGGER immutable_journal BEFORE UPDATE OR DELETE ON journal
FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TABLE IF NOT EXISTS payout_jobs (
  id text PRIMARY KEY REFERENCES operations(id),
  payout_id bytea NOT NULL UNIQUE CHECK (octet_length(payout_id)=32),
  phase text NOT NULL DEFAULT 'reserved' CHECK (phase IN ('reserved','prepared','submitted','released','refunded','manual_review')),
  signed_transaction text,
  signature text,
  last_valid_height bigint,
  lease_owner text,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payout_attempts (
  signature text PRIMARY KEY,
  operation_id text NOT NULL REFERENCES operations(id),
  signed_transaction text NOT NULL,
  last_valid_height bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS wallet_challenges (
  nonce text PRIMARY KEY,
  owner text NOT NULL,
  message text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS wallet_challenges_expiry ON wallet_challenges(expires_at);
CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS intents (
  id uuid PRIMARY KEY,
  owner text NOT NULL,
  payload jsonb NOT NULL,
  message text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  operation_id text UNIQUE REFERENCES operations(id)
);
CREATE TABLE IF NOT EXISTS blockhashes (
  hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  height bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_health (
  component text PRIMARY KEY,
  healthy boolean NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pending_deposits (
  receipt text PRIMARY KEY,
  owner text NOT NULL,
  mint text NOT NULL,
  amount numeric(20,0) NOT NULL CHECK(amount>0),
  signature text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS deployment_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  mode text NOT NULL CHECK (mode IN ('isolated','shadow','serving','frozen')),
  migration_id text UNIQUE,
  activated_at timestamptz
);
INSERT INTO deployment_state(singleton,mode) VALUES(true,'isolated') ON CONFLICT DO NOTHING;
COMMIT;
