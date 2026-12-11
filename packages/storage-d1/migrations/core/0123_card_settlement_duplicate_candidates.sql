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
-- - another candidate stands for it, of the same statement key, bank key and
--   policy release:
--   - a newer undecided candidate (a larger rowid) with the same facts except
--     the two observation refs and what ownership resolved at proposal time
--     (account ids, owner refs, ownership, ownership evidence, rationale and
--     rejection codes), which itself stays: no accepted or rejected candidate
--     stands for it. The newer capture resolved the owners as they stand now.
--     A newer decided candidate does not stand for it this way, directly or
--     through such a copy: a withdrawn one can never be accepted again, and a
--     rejected one may have been rejected for the owner the older one
--     resolved;
--   - or a candidate decided `accepted` or `rejected` by its newest decision
--     whose facts are equal but for the two observation refs, the comparison
--     the sweep makes before it proposes (CARD_SETTLEMENT_EQUIVALENT_SQL);
-- - each debit-account reading it carries evidence for (its newest row per
--   reading and policy, with the bank account that row names, or its reason
--   when it names none) is also carried by a candidate no other candidate
--   stands for, so `kogane.card-settlements.debit-accounts` reads the same
--   accounts and reasons for every reading;
-- - it is not the table's newest row, so no later insert can take its rowid
--   and change what an earlier lane audit range names (docs/audit-log.md).
-- Every decided or cited candidate stays, and so does the newest undecided
-- candidate of each set unless an equal accepted or rejected one stands for
-- it, so every pair keeps a candidate.
--
-- A deleted candidate's debit-account evidence rows go with it, because their
-- foreign key would refuse the candidate's deletion first. That table's id has
-- no AUTOINCREMENT, so a later row may take a deleted row's id; every reader
-- compares those ids only within one candidate. Both tables stay append-only:
-- each delete trigger is dropped for its one statement and recreated as it
-- was. The selection is written out twice, once per statement, because a
-- temporary table would be a table of the schema ledger; deleting the
-- evidence rows does not change it (a candidate whose evidence names a reading
-- nobody else carries keeps its rows and stays).
--
-- The deletions change what the card settlement sweep reads without moving
-- the CORE revision its pass gate watches (migration 0109), so the gate is
-- reopened and a pass under way is dropped (as abandonSweepPass does): that
-- pass marks nothing clean, and the next tick starts a full pass from the
-- first statement and proposes whatever the sweep still finds missing.
DROP TRIGGER card_settlement_debit_account_evidence_no_delete;
DELETE FROM card_settlement_debit_account_evidence WHERE candidate_id IN (
WITH facts AS MATERIALIZED (
 SELECT c.id,c.rowid AS position,c.statement_key,c.bank_key,c.policy_release,
  json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref') AS exact,
  json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref','$.statement.accountId','$.statement.ownerRef',
   '$.bankDebit.accountId','$.bankDebit.ownerRef','$.ownership','$.ownershipEvidenceRefs','$.rationaleCodes',
   '$.rejectionConditions') AS stated,
  (SELECT d.status FROM card_settlement_decisions d WHERE d.proposal_id=c.id ORDER BY d.revision DESC LIMIT 1) AS status
 FROM card_settlement_candidates c
), sets AS MATERIALIZED (
 SELECT f.*,max(coalesce(f.status IN ('accepted','rejected'),0)) OVER exact AS settled
 FROM facts f
 WINDOW exact AS (PARTITION BY f.statement_key,f.bank_key,f.policy_release,f.exact)
), standing AS MATERIALIZED (
 SELECT s.id,s.position,s.status,s.settled,
  max(CASE WHEN s.status IS NULL AND s.settled=0 THEN s.position END) OVER stated AS newest
 FROM sets s
 WINDOW stated AS (PARTITION BY s.statement_key,s.bank_key,s.policy_release,s.stated)
), cited AS MATERIALIZED (
 SELECT substr(e.value,17) AS id FROM decision_revisions d JOIN json_each(d.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(e.value,17) FROM entity_relations r JOIN json_each(r.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(a.target_ref,17) FROM audit_records a WHERE a.target_ref GLOB 'card-settlement:*'
), repeated AS MATERIALIZED (
 SELECT s.id FROM standing s
 WHERE s.status IS NULL AND (s.position<s.newest OR s.settled=1)
  AND s.position<(SELECT max(rowid) FROM card_settlement_candidates)
  AND s.id NOT IN (SELECT id FROM cited WHERE id IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM change_plans p WHERE instr(p.payload_json,s.id)>0)
), readings AS MATERIALIZED (
 SELECT e.candidate_id,json_array(e.statement_id,e.policy,CASE WHEN e.outcome='not_proposed' THEN 'reason:'||e.reason ELSE
  json_extract(e.proposal_json,'$.bankSourceId')||char(10)||json_extract(e.proposal_json,'$.bankSourceAccount') END) AS reading
 FROM card_settlement_debit_account_evidence e
 WHERE NOT EXISTS(SELECT 1 FROM card_settlement_debit_account_evidence n
  WHERE n.candidate_id=e.candidate_id AND n.statement_id=e.statement_id AND n.policy=e.policy AND n.id>e.id)
), kept AS MATERIALIZED (
 SELECT DISTINCT r.reading FROM readings r WHERE r.candidate_id NOT IN (SELECT id FROM repeated)
)
SELECT q.id FROM repeated q
WHERE NOT EXISTS(SELECT 1 FROM readings r WHERE r.candidate_id=q.id AND r.reading NOT IN (SELECT reading FROM kept))
);
CREATE TRIGGER card_settlement_debit_account_evidence_no_delete BEFORE DELETE ON card_settlement_debit_account_evidence
BEGIN SELECT RAISE(ABORT,'card settlement debit account evidence is append-only'); END;
DROP TRIGGER card_settlement_candidates_no_delete;
DELETE FROM card_settlement_candidates WHERE id IN (
WITH facts AS MATERIALIZED (
 SELECT c.id,c.rowid AS position,c.statement_key,c.bank_key,c.policy_release,
  json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref') AS exact,
  json_remove(c.facts_json,'$.statement.ref','$.bankDebit.ref','$.statement.accountId','$.statement.ownerRef',
   '$.bankDebit.accountId','$.bankDebit.ownerRef','$.ownership','$.ownershipEvidenceRefs','$.rationaleCodes',
   '$.rejectionConditions') AS stated,
  (SELECT d.status FROM card_settlement_decisions d WHERE d.proposal_id=c.id ORDER BY d.revision DESC LIMIT 1) AS status
 FROM card_settlement_candidates c
), sets AS MATERIALIZED (
 SELECT f.*,max(coalesce(f.status IN ('accepted','rejected'),0)) OVER exact AS settled
 FROM facts f
 WINDOW exact AS (PARTITION BY f.statement_key,f.bank_key,f.policy_release,f.exact)
), standing AS MATERIALIZED (
 SELECT s.id,s.position,s.status,s.settled,
  max(CASE WHEN s.status IS NULL AND s.settled=0 THEN s.position END) OVER stated AS newest
 FROM sets s
 WINDOW stated AS (PARTITION BY s.statement_key,s.bank_key,s.policy_release,s.stated)
), cited AS MATERIALIZED (
 SELECT substr(e.value,17) AS id FROM decision_revisions d JOIN json_each(d.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(e.value,17) FROM entity_relations r JOIN json_each(r.evidence_refs_json) e
 WHERE e.type='text' AND e.value GLOB 'card-settlement:*'
 UNION
 SELECT substr(a.target_ref,17) FROM audit_records a WHERE a.target_ref GLOB 'card-settlement:*'
), repeated AS MATERIALIZED (
 SELECT s.id FROM standing s
 WHERE s.status IS NULL AND (s.position<s.newest OR s.settled=1)
  AND s.position<(SELECT max(rowid) FROM card_settlement_candidates)
  AND s.id NOT IN (SELECT id FROM cited WHERE id IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM change_plans p WHERE instr(p.payload_json,s.id)>0)
), readings AS MATERIALIZED (
 SELECT e.candidate_id,json_array(e.statement_id,e.policy,CASE WHEN e.outcome='not_proposed' THEN 'reason:'||e.reason ELSE
  json_extract(e.proposal_json,'$.bankSourceId')||char(10)||json_extract(e.proposal_json,'$.bankSourceAccount') END) AS reading
 FROM card_settlement_debit_account_evidence e
 WHERE NOT EXISTS(SELECT 1 FROM card_settlement_debit_account_evidence n
  WHERE n.candidate_id=e.candidate_id AND n.statement_id=e.statement_id AND n.policy=e.policy AND n.id>e.id)
), kept AS MATERIALIZED (
 SELECT DISTINCT r.reading FROM readings r WHERE r.candidate_id NOT IN (SELECT id FROM repeated)
)
SELECT q.id FROM repeated q
WHERE NOT EXISTS(SELECT 1 FROM readings r WHERE r.candidate_id=q.id AND r.reading NOT IN (SELECT reading FROM kept))
);
CREATE TRIGGER card_settlement_candidates_no_delete BEFORE DELETE ON card_settlement_candidates BEGIN SELECT RAISE(ABORT,'card settlement candidates are append-only'); END;
UPDATE processor_sweep_passes SET clean_source_revision=NULL,clean_visibility_revision=NULL,clean_core_epoch=NULL,
 clean_policy=NULL,pass_source_revision=NULL,pass_visibility_revision=NULL,pass_core_epoch=NULL,pass_policy=NULL,
 pass_token=NULL WHERE sweep='card_settlement';
