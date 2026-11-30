BEGIN;
CREATE TABLE quantum_accounts (
  policy text PRIMARY KEY,
  wallet text NOT NULL,
  key_record text NOT NULL,
  public_key bytea NOT NULL CHECK(octet_length(public_key)=1312),
  epoch numeric(20,0) NOT NULL,
  observed_slot bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quantum_accounts_wallet ON quantum_accounts(wallet);
CREATE TABLE quantum_plans (
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK(kind IN ('enroll','recover')),
  policy text NOT NULL,
  public_key bytea NOT NULL CHECK(octet_length(public_key)=1312),
  allocation_secret bytea NOT NULL CHECK(octet_length(allocation_secret)=64),
  command jsonb NOT NULL,
  message bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE quantum_challenges (
  id uuid PRIMARY KEY,
  policy text NOT NULL REFERENCES quantum_accounts(policy),
  epoch numeric(20,0) NOT NULL,
  message bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);
CREATE TABLE quantum_plan_signers (
  plan_id uuid PRIMARY KEY REFERENCES quantum_plans(id),
  recovery_signer bytea NOT NULL CHECK(octet_length(recovery_signer)=1312)
);
CREATE TABLE quantum_sessions (
  token_hash text PRIMARY KEY,
  policy text NOT NULL REFERENCES quantum_accounts(policy),
  epoch numeric(20,0) NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE TABLE quantum_intents (
  id uuid PRIMARY KEY,
  policy text NOT NULL REFERENCES quantum_accounts(policy),
  epoch numeric(20,0) NOT NULL,
  action text NOT NULL CHECK(action IN ('send','withdraw')),
  payload jsonb NOT NULL,
  message bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  operation_id text REFERENCES operations(id)
);
CREATE TABLE quantum_payouts (
  id text PRIMARY KEY REFERENCES operations(id),
  command jsonb NOT NULL,
  owner_key_record text NOT NULL,
  owner_signature bytea NOT NULL CHECK(octet_length(owner_signature)=2420),
  public_signature text,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
