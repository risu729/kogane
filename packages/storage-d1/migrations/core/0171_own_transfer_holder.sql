-- ADR 0154, amendment on transfers between two banks (issue #549): rule
-- rule:own-transfer-auto-v1 also adopts a pair of SMBC and SBI Shinsei rows that
-- name the same account holder.
--
-- own_transfer_proposals_guard (0168) again, with one more closed code:
-- counterpart_holder_equal. Nothing else in it changes. The rows already stored
-- are read once by the release that knows this evidence
-- (OWN_TRANSFER_AUTO_READS), so nothing resets the cursor here.
DROP TRIGGER own_transfer_proposals_guard;
CREATE TRIGGER own_transfer_proposals_guard BEFORE INSERT ON own_transfer_proposals
WHEN EXISTS(SELECT 1 FROM json_each(NEW.codes_json) c WHERE c.type<>'text' OR c.value NOT IN
  ('both_accounts_self','same_currency','date_within_window','amount_equal','difference_within_policy','counterpart_stated','counterpart_holder_equal','candidate_not_unique'))
 OR (SELECT count(DISTINCT c.value) FROM json_each(NEW.codes_json) c)<>json_array_length(NEW.codes_json)
 OR (NEW.status='needs_review')<>EXISTS(SELECT 1 FROM json_each(NEW.codes_json) c WHERE c.value='candidate_not_unique')
 OR NEW.identity_epoch IS NOT (SELECT e.identity_epoch FROM economic_identity_epochs e ORDER BY e.ordinal DESC LIMIT 1)
BEGIN SELECT RAISE(ABORT,'own_transfer_proposal_invalid'); END;
