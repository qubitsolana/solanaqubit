BEGIN;
DO $$
BEGIN
  IF current_schema() !~ '^qubit_successor_rehearsal_[a-z0-9_]{1,31}$' THEN
    RAISE EXCEPTION 'Successor corroboration requires a dedicated rehearsal schema';
  END IF;
END;
$$;

ALTER TABLE successor_receipt_credits
  ADD COLUMN source_debit_slot bigint,
  ADD COLUMN corroborated_slot bigint,
  ADD COLUMN binding_evidence_hash text,
  ADD CONSTRAINT successor_credit_corroboration_required CHECK (
    source_debit_slot IS NOT NULL AND source_debit_slot >= 0 AND source_debit_slot <= finalized_slot AND
    corroborated_slot IS NOT NULL AND corroborated_slot >= finalized_slot AND
    binding_evidence_hash IS NOT NULL AND binding_evidence_hash ~ '^[a-f0-9]{64}$'
  ) NOT VALID;

CREATE TRIGGER immutable_successor_receipt_credits
BEFORE UPDATE OR DELETE ON successor_receipt_credits FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
CREATE TRIGGER immutable_successor_rehearsal_binding
BEFORE UPDATE OR DELETE ON successor_rehearsal_binding FOR EACH ROW EXECUTE FUNCTION reject_journal_mutation();
COMMIT;
