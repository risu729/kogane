-- Removes the undecided card settlement candidates that only repeat a later or
-- decided candidate of the same pair (ADR 0138, amendment 2026-12-11: the
-- owner retires the duplicates). Before ADR 0138 the sweep proposed a new
-- candidate for every re-capture of a statement or a debit, so one month held
-- up to 302 candidates for one pair; since ADR 0138 the sweep proposes none for
-- an equal re-capture, so this runs once over the stored history.
--
-- A candidate is deleted when all of these hold:
-- - nobody decided it: it has no card_settlement_decisions row;
-- - nothing cites it: no decision revision or relation lists
--   `card-settlement:<id>` among its evidence refs (an ownership declaration
--   cites the candidate it reviewed), no change plan's payload names it and no
--   audit record targets it;
-- - another candidate stands for it: same statement key, bank key and policy
--   release, and the same facts except the two observation refs and what
--   ownership resolved at proposal time (account ids, owner refs, ownership,
--   ownership evidence, rationale and rejection codes); that candidate is
--   either newer (a larger rowid) or decided `accepted` or `rejected` by its
--   newest decision. The newest candidate of each such set, and every decided
--   or cited one, is never deleted, so every pair keeps a candidate;
-- - it is not the table's newest row, so no later insert can take its rowid
--   and change what an earlier lane audit range names (docs/audit-log.md).
--
-- A deleted candidate's debit-account evidence rows go with it: they describe
-- that candidate only (migration 0060), and their foreign key would refuse the
-- candidate's deletion first. Both tables stay append-only: each delete trigger
-- is dropped for its one statement and recreated as it was. The selection is
-- written out twice, once per statement, because a temporary table would be a
-- table of the schema ledger; deleting the evidence rows does not change it.
DROP TRIGGER card_settlement_debit_account_evidence_no_delete;
DELETE FROM card_settlement_debit_account_evidence WHERE candidate_id IN (
WITH facts AS MATERIALIZED (
 SELECT c.id,c.rowid AS position,c.statement_key,c.bank_key,c.policy_release,
  json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref','$.statement.accountId','$.statement.ownerRef',
   '$.bankDebit.accountId','$.bankDebit.ownerRef','$.ownership','$.ownershipEvidenceRefs','$.rationaleCodes',
   '$.rejectionConditions') AS stated,
  (SELECT d.status FROM card_settlement_decisions d WHERE d.proposal_id=c.id ORDER BY d.revision DESC LIMIT 1) AS status
 FROM card_settlement_candidates c
), sets AS MATERIALIZED (
 SELECT f.id,f.position,f.status,
  max(f.position) OVER same AS newest,
  max(coalesce(f.status IN ('accepted','rejected'),0)) OVER same AS settled
 FROM facts f
 WINDOW same AS (PARTITION BY f.statement_key,f.bank_key,f.policy_release,f.stated)
), cited AS MATERIALIZED (
 SELECT substr(e.value,17) AS id FROM decision_revisions d JOIN json_each(d.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(e.value,17) FROM entity_relations r JOIN json_each(r.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(a.target_ref,17) FROM audit_records a WHERE a.target_ref GLOB 'card-settlement:*'
 UNION
 SELECT a.target_ref FROM audit_records a WHERE a.target_ref IS NOT NULL
)
SELECT s.id FROM sets s
WHERE s.status IS NULL AND (s.position<s.newest OR s.settled=1)
 AND s.position<(SELECT max(rowid) FROM card_settlement_candidates)
 AND s.id NOT IN (SELECT id FROM cited WHERE id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM change_plans p WHERE instr(p.payload_json,s.id)>0)
);
CREATE TRIGGER card_settlement_debit_account_evidence_no_delete BEFORE DELETE ON card_settlement_debit_account_evidence
BEGIN SELECT RAISE(ABORT,'card settlement debit account evidence is append-only'); END;
DROP TRIGGER card_settlement_candidates_no_delete;
DELETE FROM card_settlement_candidates WHERE id IN (
WITH facts AS MATERIALIZED (
 SELECT c.id,c.rowid AS position,c.statement_key,c.bank_key,c.policy_release,
  json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref','$.statement.accountId','$.statement.ownerRef',
   '$.bankDebit.accountId','$.bankDebit.ownerRef','$.ownership','$.ownershipEvidenceRefs','$.rationaleCodes',
   '$.rejectionConditions') AS stated,
  (SELECT d.status FROM card_settlement_decisions d WHERE d.proposal_id=c.id ORDER BY d.revision DESC LIMIT 1) AS status
 FROM card_settlement_candidates c
), sets AS MATERIALIZED (
 SELECT f.id,f.position,f.status,
  max(f.position) OVER same AS newest,
  max(coalesce(f.status IN ('accepted','rejected'),0)) OVER same AS settled
 FROM facts f
 WINDOW same AS (PARTITION BY f.statement_key,f.bank_key,f.policy_release,f.stated)
), cited AS MATERIALIZED (
 SELECT substr(e.value,17) AS id FROM decision_revisions d JOIN json_each(d.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(e.value,17) FROM entity_relations r JOIN json_each(r.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(a.target_ref,17) FROM audit_records a WHERE a.target_ref GLOB 'card-settlement:*'
 UNION
 SELECT a.target_ref FROM audit_records a WHERE a.target_ref IS NOT NULL
)
SELECT s.id FROM sets s
WHERE s.status IS NULL AND (s.position<s.newest OR s.settled=1)
 AND s.position<(SELECT max(rowid) FROM card_settlement_candidates)
 AND s.id NOT IN (SELECT id FROM cited WHERE id IS NOT NULL)
 AND NOT EXISTS(SELECT 1 FROM change_plans p WHERE instr(p.payload_json,s.id)>0)
);
CREATE TRIGGER card_settlement_candidates_no_delete BEFORE DELETE ON card_settlement_candidates BEGIN SELECT RAISE(ABORT,'card settlement candidates are append-only'); END;
