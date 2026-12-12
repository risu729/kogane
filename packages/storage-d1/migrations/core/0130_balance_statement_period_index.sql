-- The card statement totals of one month, found by the month their extra
-- states (ADR 0139 rule amendment, docs/card-settlements.md, Cost). The
-- settlement readiness (`cardSettlementReadinessCtes`, `statement_partitions`
-- → `ready_statement_captures`) ranks every statement total of a candidate's
-- (source, period); without this index it walked every balance observation of
-- the history to find them, on each readiness read, and the acceptance rule
-- reads readiness on a schedule. Partial (statement totals only) and guarded
-- by `json_valid`, so no row's extra can make the index fail to build; the
-- expression must match the readiness query's text. Additive: no row, view or
-- trigger changes.
CREATE INDEX balance_observations_statement_period ON balance_observations(
 (CASE WHEN json_valid(extra_json) THEN coalesce(json_extract(extra_json,'$._kogane.period'),
  substr(json_extract(extra_json,'$._kogane.statementMonth'),1,4)||'-'||substr(json_extract(extra_json,'$._kogane.statementMonth'),5,2)) END))
 WHERE metric='credit_statement_payment_amount';
