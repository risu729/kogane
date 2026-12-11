-- A re-capture that states a statement's or a debit's facts again keeps a
-- settlement candidate on an earlier capture current (ADR 0138, #1715). Before,
-- `statement_current` and `bank_current` held only while the candidate cited
-- the newest capture, so every daily Vpass or SMBC run made each candidate,
-- accepted ones included, `statement_changed` and `bank_debit_changed`.
--
-- `statement_current`: the candidate's own capture is a published statement
-- total, the newest capture under its statement key states the same unit,
-- decimal value and payment date, and no statement of the same source and
-- period that resolves to the candidate's card account, newer than that newest
-- capture, states other facts. A candidate on an equal earlier capture is
-- judged as one on the newest capture is.
-- `bank_current`: the candidate's own debit row is a published row of its
-- adapter, and the newest capture of its provider id, which the adapter still
-- admits, states the same unit, decimal value, status, `as_of` and recorded
-- identity origin (`_kogane.identityOrigin`, which an acceptance requires).
-- `ownership_current` and `allocation_available` are the 0044 text.
-- The keyed form the reads use is packages/read-model/src/card-settlement-readiness.ts.
DROP VIEW card_settlement_readiness;
CREATE VIEW card_settlement_readiness AS
SELECT c.id,
 EXISTS(SELECT 1 FROM balance_observations own
  JOIN published_parse_runs own_publication ON own_publication.parse_run_id=own.parse_run_id
  JOIN parse_runs own_run ON own_run.id=own.parse_run_id
  JOIN observation_fetch_artifacts own_artifact ON own_artifact.id=own_run.fetch_artifact_id
  JOIN financial_fetch_runs own_fetch ON own_fetch.id=own_artifact.fetch_run_id
  JOIN acquisition_sessions own_session ON own_session.id=own_fetch.acquisition_session_id
  LEFT JOIN observation_decimal_values own_value ON own_value.kind='balance' AND own_value.observation_id=own.id AND own_value.policy_version='decimal-v1'
  JOIN card_statement_facts s ON s.statement_key=json_array(own_artifact.source_id,own_fetch.producer_id,own_session.external_id_namespace,own.source_account,
   coalesce(json_extract(own.extra_json,'$._kogane.period'),
    substr(json_extract(own.extra_json,'$._kogane.statementMonth'),1,4)||'-'||substr(json_extract(own.extra_json,'$._kogane.statementMonth'),5,2)))
  WHERE own.id=c.statement_observation_id AND own.parse_run_id=c.statement_parse_run_id
  AND ((own_artifact.source_id='vpass' AND own_run.parser_name='vpass-statement-page') OR (own_artifact.source_id='myjcb' AND own_run.parser_name='myjcb-credit-statement-total'))
  AND own.metric='credit_statement_payment_amount' AND json_valid(own.extra_json)
  AND json_extract(own.extra_json,'$._kogane.snapshotSemantics')='provider-reported-monthly-payment-amount'
  AND (s.unit_ref,s.value_status,s.coefficient,s.scale,s.payment_date)
   IS (own.instrument,own_value.status,own_value.coefficient,own_value.scale,json_extract(own.extra_json,'$._kogane.paymentDate'))
  -- Explicit identity also governs freshness when a raw card ordinal changes.
  AND NOT EXISTS(SELECT 1 FROM card_statement_facts newer
   JOIN card_settlement_fact_ownership identity ON identity.kind='balance' AND identity.observation_id=newer.id
   WHERE newer.source_id=own_artifact.source_id
    AND newer.period=coalesce(json_extract(own.extra_json,'$._kogane.period'),
     substr(json_extract(own.extra_json,'$._kogane.statementMonth'),1,4)||'-'||substr(json_extract(own.extra_json,'$._kogane.statementMonth'),5,2))
    AND identity.account_id=json_extract(c.facts_json,'$.statement.accountId')
    AND (newer.fetched_at>s.fetched_at OR (newer.fetched_at=s.fetched_at AND newer.id>s.id))
    AND NOT (newer.unit_ref,newer.value_status,newer.coefficient,newer.scale,newer.payment_date)
     IS (own.instrument,own_value.status,own_value.coefficient,own_value.scale,json_extract(own.extra_json,'$._kogane.paymentDate')))
 ) AS statement_current,
 EXISTS(SELECT 1 FROM transaction_observations own
  JOIN published_parse_runs own_publication ON own_publication.parse_run_id=own.parse_run_id
  JOIN parse_runs own_run ON own_run.id=own.parse_run_id
  JOIN observation_fetch_artifacts own_artifact ON own_artifact.id=own_run.fetch_artifact_id
  JOIN financial_fetch_runs own_fetch ON own_fetch.id=own_artifact.fetch_run_id
  JOIN acquisition_sessions own_session ON own_session.id=own_fetch.acquisition_session_id
  LEFT JOIN observation_decimal_values own_value ON own_value.kind='transaction' AND own_value.observation_id=own.id AND own_value.policy_version='decimal-v1'
  JOIN card_bank_debit_facts b ON b.bank_key=json_array(own_artifact.source_id,own_fetch.producer_id,own_session.external_id_namespace,own.source_account,own.external_id)
  WHERE own.id=c.bank_observation_id AND own.parse_run_id=c.bank_parse_run_id
  AND own.external_id IS NOT NULL AND own.external_id<>''
  AND (own_artifact.source_id='smbc-bank' OR (own_artifact.source_id='sbi-shinsei-bank'
   AND own_run.parser_name IN ('sbi-shinsei-top-balances-and-activity','sbi-shinsei-savings-activity')))
  AND (b.unit_ref,b.value_status,b.coefficient,b.scale,b.status,b.as_of,
    CASE WHEN json_valid(b.extra_json) THEN json_extract(b.extra_json,'$._kogane.identityOrigin') END)
   IS (own.currency,own_value.status,own_value.coefficient,own_value.scale,own.status,own.as_of,
    CASE WHEN json_valid(own.extra_json) THEN json_extract(own.extra_json,'$._kogane.identityOrigin') END)
 ) AS bank_current,
 EXISTS(SELECT 1 FROM card_settlement_fact_ownership s JOIN card_settlement_fact_ownership b
  ON b.kind='transaction' AND b.observation_id=c.bank_observation_id
  WHERE s.kind='balance' AND s.observation_id=c.statement_observation_id
   AND s.owner_ref IS NOT NULL AND s.owner_ref=b.owner_ref
   AND s.account_id=json_extract(c.facts_json,'$.statement.accountId')
   AND b.account_id=json_extract(c.facts_json,'$.bankDebit.accountId')
   AND s.owner_ref=json_extract(c.facts_json,'$.statement.ownerRef')
   AND b.owner_ref=json_extract(c.facts_json,'$.bankDebit.ownerRef')
   AND NOT EXISTS(SELECT 1 FROM json_each(s.evidence_refs_json) e WHERE e.value NOT IN (SELECT value FROM json_each(c.facts_json,'$.ownershipEvidenceRefs')))
   AND NOT EXISTS(SELECT 1 FROM json_each(b.evidence_refs_json) e WHERE e.value NOT IN (SELECT value FROM json_each(c.facts_json,'$.ownershipEvidenceRefs')))
 ) AS ownership_current,
 NOT EXISTS(SELECT 1 FROM card_settlement_reviews used WHERE used.status='accepted' AND used.id<>c.id
  AND (used.statement_key=c.statement_key OR used.bank_key=c.bank_key
   -- A verified account survives raw card ordinals and producer namespaces.
   -- Reserve its provider/month once even when a refreshed artifact uses a
   -- different source_account. Unresolved candidates retain raw-key guards.
   OR (json_extract(used.facts_json,'$.statement.sourceId')=json_extract(c.facts_json,'$.statement.sourceId')
    AND json_extract(used.facts_json,'$.statement.accountId')=json_extract(c.facts_json,'$.statement.accountId')
    AND json_extract(used.facts_json,'$.statement.period')=json_extract(c.facts_json,'$.statement.period'))))
 AND NOT EXISTS(SELECT 1 FROM current_allocations a
  JOIN transaction_observations t ON a.source_component_ref='transaction:'||t.id
  JOIN parse_runs p ON p.id=t.parse_run_id
  JOIN observation_fetch_artifacts artifact ON artifact.id=p.fetch_artifact_id
  JOIN financial_fetch_runs fr ON fr.id=artifact.fetch_run_id
  JOIN acquisition_sessions ses ON ses.id=fr.acquisition_session_id
  WHERE json_array(artifact.source_id,fr.producer_id,ses.external_id_namespace,t.source_account,t.external_id)=c.bank_key
  AND a.id IS NOT (SELECT settlement_id FROM card_settlement_reviews self WHERE self.id=c.id)) AS allocation_available
FROM card_settlement_candidates c;
