BEGIN;
ALTER TABLE pending_deposits ADD COLUMN blockhash text;
ALTER TABLE pending_deposits ADD COLUMN state text NOT NULL DEFAULT 'submitted' CHECK(state IN ('submitted','failed','expired'));
ALTER TABLE pending_deposits ADD COLUMN reason text;
ALTER TABLE pending_deposits ADD COLUMN checked_at timestamptz NOT NULL DEFAULT now();
COMMIT;
