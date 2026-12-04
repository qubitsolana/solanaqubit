BEGIN;
-- Historical rows start with a null seal. Enforce the constraint on changes without scanning the table.
ALTER TABLE quantum_intents
  ADD COLUMN closed_at timestamptz,
  ADD CONSTRAINT quantum_intents_closed_without_operation
    CHECK (closed_at IS NULL OR (consumed_at IS NULL AND operation_id IS NULL)) NOT VALID;
COMMIT;
