import { SBI_VC_UNIT_POLICIES } from "./sbi-vc-policy-fixture.ts";

interface Policy {
  source_id: string;
  dataset: string;
  parser_name: string;
  policy_id: string;
  policy_version: number;
  required_parser_version: string | null;
  replaces_previous_on_complete_empty: number;
  unit_scope: string;
  snapshot_selection: number;
  updated_at_ms: number;
}

const policy = (
  source: string,
  dataset: string,
  parser: string,
  extra: Partial<Policy> = {},
): Policy => ({
  source_id: source,
  dataset,
  parser_name: parser,
  policy_id: "legacy-warning-compat-v1",
  policy_version: 1,
  required_parser_version: null,
  replaces_previous_on_complete_empty: 1,
  unit_scope: "unit",
  snapshot_selection: 1,
  updated_at_ms: 0,
  ...extra,
});

/** The time migration 0187 records on the rows it frees from their exact parser version. */
const UNPINNED_AT = 1798156800000;

// The closed default opt-ins of migrations 0080, 0088, 0090, 0092, 0094, 0095, 0096,
// 0097, 0098, 0099, 0100, 0101, 0102, 0121, 0133, 0146, 0163, 0166, 0175, 0179, 0184, 0190, 0193 and 0196, plus Sony 0089 and the SBI income
// parser pin moved by 0104; 0187 removed every pin but that of the foreign positions.
// This expected catalogue is independent of the SQL read under test: an extra
// source, page, parser, scope, snapshot membership or policy still fails.
export const EXPECTED_UNIT_POLICIES: readonly Policy[] = [
  policy("mercari-family", "sales-history", "mercari-sales-history", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: 1797811200000,
  }),
  ...["billing-overview", "confirmed-usage"].map((dataset) =>
    policy("mufg-card", dataset, "mufg-card-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: 1,
      updated_at_ms: UNPINNED_AT,
    }),
  ),
  policy("mufg-card", "unconfirmed-usage", "mufg-card-unconfirmed-usage", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: 1798502400000,
  }),
  ...["balance", "history"].map((dataset) =>
    policy("d-point", dataset, "d-point-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: dataset === "history" ? 0 : 1,
      updated_at_ms: dataset === "history" ? 1797811200000 : UNPINNED_AT,
    }),
  ),
  ...["miles-activity", "miles-balance"].map((dataset) =>
    policy("jal", dataset, "jal-mileage-bank-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: dataset === "miles-balance" ? 1 : 0,
      updated_at_ms: 1798156800000,
    }),
  ),
  ...["points-balance", "points-history"].map((dataset) =>
    policy("wester", dataset, "wester-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: dataset === "points-balance" ? 1 : 0,
      updated_at_ms: 1798243200000,
    }),
  ),
  ...["activity", "balance"].map((dataset) =>
    policy("sumishin-sbi-bank", dataset, "sumishin-sbi-bank-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: dataset === "balance" ? 1 : 0,
      updated_at_ms: 1798156800000,
    }),
  ),
  ...["points-balance", "points-history", "usage-history"].map((dataset) =>
    policy("smart-ex", dataset, "smart-ex-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: dataset === "points-balance" ? 1 : 0,
      updated_at_ms: dataset === "points-balance" ? UNPINNED_AT : 1798070400000,
    }),
  ),
  ...["monthly-usage", "payments", "payment-history", "points", "prepaid-balance"].map((dataset) =>
    policy("epos", dataset, "epos-" + dataset, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: dataset === "payment-history" ? 0 : 1,
      updated_at_ms: dataset === "payment-history" ? 1797811200000 : UNPINNED_AT,
    }),
  ),
  ...(["domestic-cash-positions", "account-assets-current", "foreign-cash-balances"] as const).map(
    (dataset) => policy("sbi-securities", dataset, `sbi-${dataset}`),
  ),
  policy("sbi-securities", "foreign-cash-positions", "sbi-foreign-cash-positions", {
    required_parser_version: "0.3.1",
    updated_at_ms: 1794096000000,
  }),
  ...(["income-payments", "realised-gains"] as const).map((dataset) =>
    policy("sbi-securities", dataset, `sbi-${dataset}`, {
      policy_id: "coverage-v1",
      updated_at_ms: UNPINNED_AT,
    }),
  ),
  ...(
    [
      "domestic-trade-records",
      "foreign-trade-records",
      "yen-detail-history",
      "foreign-cash-history",
      "account-assets-history",
    ] as const
  ).map((dataset) =>
    policy("sbi-securities", dataset, `sbi-${dataset}`, {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: 0,
    }),
  ),
  policy("sbi-securities", "delivered-document-pdf", "sbi-delivered-document-metadata", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  ...(
    [
      ["credit-ledger", "myjcb-credit-ledger"],
      ["credit-detail", "myjcb-credit-statement-total"],
      ["credit-past-months", "myjcb-credit-past-month-balances"],
      ["credit-schedule", "myjcb-skip-payment-schedule"],
    ] as const
  ).map(([dataset, parser]) =>
    policy("myjcb", dataset, parser, { snapshot_selection: 0, updated_at_ms: 1794268800000 }),
  ),
  ...(["credit-csv", "credit-ofx", "credit-pdf"] as const).map((dataset) =>
    policy("myjcb", dataset, "myjcb-statement-document-metadata", {
      policy_id: "coverage-v1",
      replaces_previous_on_complete_empty: 0,
      snapshot_selection: 0,
      updated_at_ms: UNPINNED_AT,
    }),
  ),
  policy("myjcb", "jpoint-history", "myjcb-jpoint-history", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  policy("vpass", "credit-snapshot", "vpass-credit-snapshot", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  policy("vpass", "benefit-progress", "vpass-benefit-progress", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 1,
    updated_at_ms: 1798070400000,
  }),
  policy("myjcb", "debit-detail", "myjcb-debit-ledger", {
    snapshot_selection: 0,
    updated_at_ms: 1794268800000,
  }),
  policy("myjcb", "debit-other-detail", "myjcb-debit-other-statement", {
    snapshot_selection: 0,
    updated_at_ms: 1794268800000,
  }),
  policy("myjcb", "jpoint-balance", "myjcb-jpoint-balance", {
    snapshot_selection: 0,
    updated_at_ms: 1791590400000,
  }),
  policy("sbi-shinsei-bank", "monthly-report-pdf", "sbi-shinsei-monthly-report-metadata", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  policy("sbi-shinsei-bank", "savings-activity", "sbi-shinsei-savings-activity", {
    policy_id: "coverage-v1",
    snapshot_selection: 0,
  }),
  policy("sony-bank", "delivered-document-pdf", "sony-bank-document-metadata", {
    policy_id: "coverage-v1",
    snapshot_selection: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  ...SBI_VC_UNIT_POLICIES.map((row) =>
    policy(row.source_id, row.dataset, row.parser_name, {
      policy_id:
        row.parser_name === "sbi-vc-document-metadata" ? "coverage-v1" : "legacy-warning-compat-v1",
      updated_at_ms: row.parser_name === "sbi-vc-document-metadata" ? UNPINNED_AT : 0,
      snapshot_selection: row.snapshot_selection,
      replaces_previous_on_complete_empty: row.snapshot_selection === 1 ? 1 : 0,
    }),
  ),
  policy("smbc-bank", "balance-normalized", "smbc-direct-balance", {
    updated_at_ms: 1794268800000,
  }),
  policy("smbc-bank", "transactions-normalized", "smbc-direct-transactions", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: 1794268800000,
  }),
  policy("smbc-bank", "foreign-ordinary-aud-balance", "smbc-foreign-ordinary-balance", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  policy("smbc-bank", "foreign-ordinary-aud-history", "smbc-foreign-ordinary-history", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: 1794268800000,
  }),
  // 0121: the PRESTIA balance unit stays publishable when an activity unit fails.
  policy("prestia", "prestia-bank-balance-html", "prestia-bank-balances", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    updated_at_ms: UNPINNED_AT,
  }),
  policy("prestia", "prestia-bank-activity-html", "prestia-bank-activity", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: 1796860800000,
  }),
  // 0166: each PRESTIA statement PDF is its own unit.
  policy("prestia", "prestia-bank-statement-pdf", "prestia-bank-statement", {
    policy_id: "coverage-v1",
    replaces_previous_on_complete_empty: 0,
    snapshot_selection: 0,
    updated_at_ms: 1798070400000,
  }),
].sort((left, right) =>
  left.parser_name < right.parser_name
    ? -1
    : left.parser_name > right.parser_name
      ? 1
      : left.dataset < right.dataset
        ? -1
        : left.dataset > right.dataset
          ? 1
          : 0,
);
