-- A stored result stays in use until the newer parser version has read the same
-- capture (docs/parser-coverage.md, "When a release pins its parser version").
-- An exact pin hid every older result from the moment of a release until the
-- repair lane reached the capture, up to two days later.
--
-- Only `sbi-foreign-cash-positions` keeps its pin: before 0.3.0 it did not
-- check whether the list had a further page, and its legacy policy has no
-- claim that would show it. A row that no longer holds the shipped version was
-- set by an operator and keeps it. The trigger records 2026-12-25T00:00:00Z.
UPDATE dataset_snapshot_policies
SET required_parser_version=NULL, updated_at_ms=1798156800000
WHERE policy_id='coverage-v1'
  AND (parser_name, dataset, required_parser_version) IN (VALUES
    ('d-point-balance', 'balance', '1.0.0'),
    ('epos-monthly-usage', 'monthly-usage', '1.0.0'),
    ('epos-payments', 'payments', '1.0.0'),
    ('epos-points', 'points', '1.0.0'),
    ('epos-prepaid-balance', 'prepaid-balance', '1.0.0'),
    ('jal-mileage-bank-miles-balance', 'miles-balance', '2.1.0'),
    ('merpay-points-balance', 'points-balance', '1.0.0'),
    ('moneyforward-detail-balances', 'account-detail', '1.0.3'),
    ('moppy-balance', 'balance', '1.0.0'),
    ('mufg-card-billing-overview', 'billing-overview', '1.0.1'),
    ('mufg-card-confirmed-usage', 'confirmed-usage', '1.0.1'),
    ('myjcb-jpoint-history', 'jpoint-history', '1.0.3'),
    ('myjcb-statement-document-metadata', 'credit-csv', '1.0.2'),
    ('myjcb-statement-document-metadata', 'credit-ofx', '1.0.2'),
    ('myjcb-statement-document-metadata', 'credit-pdf', '1.0.2'),
    ('ponta-balance', 'balance', '1.0.0'),
    ('prestia-bank-balances', 'prestia-bank-balance-html', '1.0.2'),
    ('recruit-point-balances', 'balances', '1.0.0'),
    ('sbi-delivered-document-metadata', 'delivered-document-pdf', '1.0.0'),
    ('sbi-income-payments', 'income-payments', '0.1.4'),
    ('sbi-realised-gains', 'realised-gains', '0.1.4'),
    ('sbi-shinsei-exchange-rate', 'exchange-rate', '1.0.3'),
    ('sbi-shinsei-monthly-report-metadata', 'monthly-report-pdf', '1.0.0'),
    ('sbi-vc-document-metadata', 'monthly-report-pdf', '1.0.0'),
    ('sbi-vc-document-metadata', 'pnl-data-zip', '1.0.0'),
    ('smart-ex-points-balance', 'points-balance', '1.0.0'),
    ('smbc-foreign-ordinary-balance', 'foreign-ordinary-aud-balance', '0.2.0'),
    ('sony-bank-document-metadata', 'delivered-document-pdf', '1.0.0'),
    ('sony-bank-realised-gains', 'realised-gains', '1.0.0'),
    ('st-george-balances', 'account-snapshot', '1.1.0'),
    ('sumishin-sbi-bank-balance', 'balance', '1.0.0'),
    ('vpass-credit-snapshot', 'credit-snapshot', '1.1.0'),
    ('wester-points-balance', 'points-balance', '1.0.0'),
    ('yodobashi-balance', 'balance', '1.0.0')
  );
