// The registration dataset table (ADR 0022) against both of its sources of
// truth: what each collector writes, and what each registered parser accepts.
//
// `ARTIFACT_DATASETS` in packages/application/src/collection/descriptors.ts
// gives a shared-R2 terminal artifact the parser dataset `terminal-v1` cannot
// carry. This guard fails when
//
//  * a mapped dataset is one no registered parser accepts for that artifact
//    (the mapping would promise a parse that never happens);
//  * a dataset a parser requires from a shared-R2 source is neither mapped,
//    nor withheld (`WITHHELD_ARTIFACT_DATASETS`), nor named below as
//    unreachable with the reason;
//  * a rule is exercised by no artifact a collector writes;
//  * the withheld list changes (it is empty since ADR 0083 released Vpass
//    under `terminal-registration-v3`; withholding again is a decision);
//  * an artifact a parser reads with a NULL dataset exists outside Mizuho,
//    which would mean a registration before the table was already parsed.
//
// The artifact shapes below are the ones the collectors' persist paths write
// (services/collector-*/src/shared-*.ts, docs/collection.md). Mobile Suica's
// are taken from its real plan builder rather than restated. Every value is
// synthetic.
import { describe, expect, test } from "bun:test";
import {
  ARTIFACT_DATASETS,
  artifactDataset,
  artifactRequest,
  COLLECTOR_SOURCE_IDS,
  coreSourceId,
  REGISTRATION_CONTRACT_VERSION,
  REGISTRATION_CONTRACT_VERSIONS,
  VPASS_CARD_BINDING_DESCRIPTOR,
  WITHHELD_ARTIFACT_DATASETS,
} from "../packages/application/src/collection/descriptors.ts";
import { PARSERS } from "../packages/parsers/src/parsers/registry.ts";
import type { ArtifactMeta } from "../packages/parsers/src/types.ts";
import { mobileSuicaRunPlan } from "../services/collector-mobile-suica/src/shared-run.ts";

interface Sample {
  /** The terminal `source`. */
  readonly source: string;
  readonly artifactKey: string;
  readonly role: string;
  readonly mediaType: string;
  /** What the table must give this artifact; null means "stays unmapped". */
  readonly dataset: string | null;
  /** What a withheld rule names for it (`WITHHELD_ARTIFACT_DATASETS`). */
  readonly withheld?: string;
  readonly unitKey?: string;
}

const json = "application/json";
const html = "text/html";

/** Artifacts as the collectors write them. */
const SAMPLES: readonly Sample[] = [
  {
    source: "smart-ex",
    artifactKey: "points-balance.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "points-balance",
    unitKey: "points-balance",
  },
  {
    source: "smart-ex",
    artifactKey: "points-history/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "points-history",
    unitKey: "points-history:2099-01",
  },
  {
    source: "smart-ex",
    artifactKey: "usage-history.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "usage-history",
    unitKey: "usage-history",
  },
  {
    source: "sumishin-sbi-bank",
    artifactKey: "balance.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "balance",
    unitKey: "balance",
  },
  {
    source: "sumishin-sbi-bank",
    artifactKey: "activity/JPY/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "activity",
    unitKey: "activity:JPY:2099-01",
  },
  {
    source: "jal-mileage-bank",
    artifactKey: "miles-balance.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "miles-balance",
    unitKey: "miles-balance",
  },
  {
    source: "jal-mileage-bank",
    artifactKey: "miles-activity/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "miles-activity",
    unitKey: "miles-activity:2099-01",
  },
  {
    source: "wester-points",
    artifactKey: "points-balance.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "points-balance",
    unitKey: "points-balance",
  },
  {
    source: "wester-points",
    artifactKey: "points-history/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "points-history",
    unitKey: "points-history:2099-01",
  },
  {
    source: "mufg-card",
    artifactKey: "overview/card-syntheticfixture.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "billing-overview",
    unitKey: "overview:card-syntheticfixture",
  },
  {
    source: "mufg-card",
    artifactKey: "confirmed/card-syntheticfixture/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "confirmed-usage",
    unitKey: "confirmed:card-syntheticfixture:2099-01",
  },
  {
    source: "mufg-card",
    artifactKey: "unconfirmed/card-syntheticfixture/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "unconfirmed-usage",
    unitKey: "unconfirmed:card-syntheticfixture:2099-01",
  },
  {
    source: "epos",
    artifactKey: "usage/2099-01.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "monthly-usage",
    unitKey: "usage:2099-01",
  },
  ...["payments", "payment-history", "points", "prepaid-balance"].map((dataset) => ({
    source: "epos",
    artifactKey: dataset + ".json",
    role: "sanitized_provider_capture" as const,
    mediaType: json,
    dataset,
    unitKey: dataset,
  })),
  ...[["recruit-point", "balances"] as const, ["ponta", "balance"] as const].map(
    ([source, dataset]) => ({
      source,
      artifactKey: dataset + ".json",
      role: "sanitized_provider_capture" as const,
      mediaType: json,
      dataset,
      unitKey: dataset,
    }),
  ),
  {
    source: "yodobashi",
    artifactKey: "balance.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "balance",
    unitKey: "balance",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/jpoint-history.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "jpoint-history",
    unitKey: "conn-a:j-point-history",
  },
  ...["jpoint-inquiry.html", "jpoint-history.html"].map((filename) => ({
    source: "myjcb",
    artifactKey: `conn-a/${filename}`,
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: null,
    unitKey: "conn-a:j-point-history",
  })),
  ...["income-payments", "realised-gains"].flatMap((dataset) => [
    {
      source: "sbi-securities",
      artifactKey: `${dataset}.json`,
      role: "collector_derived",
      mediaType: json,
      dataset,
      unitKey: "domestic",
    },
    ...["summary", "rows", ...(dataset === "realised-gains" ? ["all-summary"] : [])].map(
      (role) => ({
        source: "sbi-securities",
        artifactKey: `${dataset}-${role}-source.json`,
        role: "provider_response",
        mediaType: json,
        dataset: null,
        unitKey: "domestic",
      }),
    ),
  ]),
  ...["authori", "revo"].map((kind) => ({
    source: "vpass",
    artifactKey: `credit/${kind}.json`,
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "credit-snapshot",
    unitKey: "card-001",
  })),
  {
    source: "vpass",
    artifactKey: "credit/benefit.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "benefit-progress",
    unitKey: "card-001",
  },
  ...(["csv", "pdf", "ofx"] as const).map((kind) => ({
    source: "myjcb",
    artifactKey: `conn-a/credit-document-2098-01.${kind}`,
    role: "provider_export",
    mediaType:
      kind === "csv" ? "text/csv" : kind === "pdf" ? "application/pdf" : "application/x-ofx",
    dataset: `credit-${kind}`,
    unitKey: `conn-a:document:credit:2098-01:${kind}`,
  })),
  {
    source: "myjcb",
    artifactKey: "conn-a/debit-detail-01.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "debit-detail",
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/debit-other-detail-01.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "debit-other-detail",
    unitKey: "conn-a:debit-other",
  },
  {
    source: "prestia-bank",
    artifactKey: "balance.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "prestia-bank-balance-html",
    unitKey: "balance-summary",
  },
  {
    source: "prestia-bank",
    artifactKey: "activity/24682468-EUR.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "prestia-bank-activity-html",
    unitKey: "deposit-activity:24682468:EUR",
  },
  {
    source: "prestia-bank",
    artifactKey: "statement/2026-09.pdf",
    role: "provider_export",
    mediaType: "application/pdf",
    dataset: "prestia-bank-statement-pdf",
    unitKey: "statement:2026-09",
  },
  // services/collector-moneyforward/src/shared-collection.ts
  {
    source: "moneyforward-me",
    artifactKey: "accounts.html",
    role: "provider_response",
    mediaType: html,
    dataset: "accounts-index",
  },
  {
    source: "moneyforward-me",
    artifactKey: "account-detail-01.html",
    role: "provider_response",
    mediaType: html,
    dataset: "account-detail",
    unitKey: "account-01",
  },
  {
    source: "moneyforward-me",
    artifactKey: "account-01-month-2026-01.html",
    role: "provider_response",
    mediaType: html,
    dataset: "monthly-transactions",
    unitKey: "account-01",
  },
  {
    source: "moneyforward-me",
    artifactKey: "account-01-asset-history.js",
    role: "provider_response",
    mediaType: "text/javascript",
    dataset: null,
    unitKey: "account-01",
  },
  {
    source: "moneyforward-me",
    artifactKey: "link-list.json",
    role: "provider_response",
    mediaType: "application/json",
    dataset: null,
  },
  {
    source: "moneyforward-me",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/jpoint-balance.json",
    role: "provider_response",
    mediaType: json,
    dataset: "jpoint-balance",
    unitKey: "conn-a:j-point",
  },
  // services/collector-myjcb/src/shared-collection.ts (`<connectionId>/<filename>`)
  {
    source: "myjcb",
    artifactKey: "conn-a/discovery.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "discovery",
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/credit-menu.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: null,
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/credit-past-months.json",
    role: "provider_response",
    mediaType: json,
    dataset: "credit-past-months",
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/credit-detail-01.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "credit-detail",
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/credit-ledger-01.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "credit-ledger",
    unitKey: "conn-a",
  },
  // ADR 0005 amendment e: only the ショッピングスキップ払い page, which the
  // collector names by its h1, gets the schedule dataset; every other schedule
  // page is catalogued with none.
  {
    source: "myjcb",
    artifactKey: "conn-a/credit-skip-payment-08.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "credit-schedule",
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "conn-a/credit-schedule-07.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: null,
    unitKey: "conn-a",
  },
  {
    source: "myjcb",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
  },
  // services/collector-globalpass/src/shared-collection.ts
  {
    source: "prestia-globalpass",
    artifactKey: "activity-2026-01.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "globalpass-activity",
    unitKey: "account",
  },
  {
    source: "prestia-globalpass",
    artifactKey: "activity-2026-01-p2.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "globalpass-activity",
    unitKey: "account",
  },
  // Page 1 is never page-qualified, and the collector walks at most five pages.
  ...["activity-2026-01-p1.html", "activity-2026-01-p10.html"].map((artifactKey) => ({
    source: "prestia-globalpass",
    artifactKey,
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: null,
    unitKey: "account",
  })),
  {
    source: "prestia-globalpass",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
  },
  // services/collector-sbi-securities/src/shared-run.ts (`<dataset>.json`)
  ...[
    ["domestic-cash-positions", "domestic"],
    ["account-assets-current", "domestic"],

    ["yen-detail-history", "domestic"],
    ["foreign-cash-history", "domestic"],
    ["domestic-trade-records", "domestic"],
    ["foreign-cash-positions", "foreign"],
    ["foreign-cash-balances", "foreign"],
    ["foreign-trade-records", "foreign"],
  ].map(([dataset, unitKey]) => ({
    source: "sbi-securities",
    artifactKey: `${dataset!}.json`,
    role: "collector_derived",
    mediaType: json,
    dataset: dataset!,
    unitKey: unitKey!,
  })),
  ...["source", "inventory", "2099"].map((part) => ({
    source: "sbi-securities",
    artifactKey: `account-assets-history-${part}.json`,
    role: part === "source" ? "provider_response" : "collector_derived",
    mediaType: json,
    dataset: part === "2099" ? "account-assets-history" : null,
    unitKey: "domestic",
  })),
  {
    source: "sbi-shinsei",
    artifactKey: `monthly-report-2099-01-${"0".repeat(64)}.pdf`,
    role: "provider_document",
    mediaType: "application/pdf",
    dataset: "monthly-report-pdf",
    unitKey: "monthly-report-2099-01",
  },
  // services/collector-sbi-shinsei/src/shared-collection.ts (`raw-<dataset>.json`)
  ...["domestic", "foreign"].map((scope) => ({
    source: "sbi-securities",
    artifactKey: `${scope}-trade-records-2098-10-03-2098-12-31.json`,
    role: "collector_derived",
    mediaType: json,
    dataset: `${scope}-trade-records`,
    unitKey: scope,
  })),
  {
    source: "sbi-shinsei",
    artifactKey: "raw-period-activity-0001.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: null,
    unitKey: `savings-${"a".repeat(32)}`,
  },
  {
    source: "sbi-shinsei",
    artifactKey: "savings-activity-0001.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "savings-activity",
    unitKey: `savings-${"a".repeat(32)}`,
  },
  {
    source: "sbi-shinsei",
    artifactKey: "raw-top-accounts-balance-and-activity.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "top-accounts-balance-and-activity",
  },
  {
    source: "sbi-shinsei",
    artifactKey: "raw-yen-deposit-account.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "yen-deposit-account",
  },
  {
    source: "sbi-shinsei",
    artifactKey: "raw-balance-summary-and-stage.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "balance-summary-and-stage",
  },
  {
    source: "sbi-shinsei",
    artifactKey: "raw-exchange-rate.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "exchange-rate",
  },
  {
    source: "sbi-shinsei",
    artifactKey: "normalized.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
  },
  {
    source: "sbi-shinsei",
    artifactKey: "manifest.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
  },
  // services/collector-sbi-vc-trade/src/shared-collection.ts (`<dataset>.json`)
  {
    source: "sbi-securities",
    artifactKey: `document-${"b".repeat(64)}-20990101-${"a".repeat(64)}-${"c".repeat(64)}.pdf`,
    role: "provider_document",
    mediaType: "application/pdf",
    dataset: "delivered-document-pdf",
    unitKey: `mailbox-document-${"a".repeat(64)}`,
  },
  {
    source: "sbi-vc-trade",
    artifactKey: `monthly-report-20260930-${"a".repeat(64)}.pdf`,
    role: "provider_document",
    mediaType: "application/pdf",
    dataset: "monthly-report-pdf",
    unitKey: "monthly-report-20260930",
  },
  {
    source: "sbi-vc-trade",
    artifactKey: `pnl-data-20260930-${"b".repeat(64)}.zip`,
    role: "provider_document",
    mediaType: "application/zip",
    dataset: "pnl-data-zip",
    unitKey: "pnl-data-20260930",
  },
  {
    source: "sbi-vc-trade",
    artifactKey: `annual-report-20251231-${"c".repeat(64)}.pdf`,
    role: "provider_document",
    mediaType: "application/pdf",
    dataset: null,
    unitKey: "annual-report-20251231",
  },
  ...[
    "cash-balances",
    "account-margin",
    "position-summary",
    "executions-recent-page-0001",
    "executions-historical-page-0001",
    "cashflows-historical-page-0002",
  ].map((dataset) => ({
    source: "sbi-vc-trade",
    artifactKey: `${dataset}.json`,
    role: "collector_derived",
    mediaType: json,
    dataset,
    unitKey: "account",
  })),
  {
    source: "sbi-vc-trade",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
  },
  // services/collector-smbc-direct/src/shared-collection.ts
  {
    source: "smbc-direct",
    artifactKey: "foreign-ordinary-aud/balance.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "foreign-ordinary-aud-balance",
    unitKey: "foreign-ordinary-aud-balance",
  },
  {
    source: "smbc-direct",
    artifactKey: "foreign-ordinary-aud/history/20990101-20990131.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "foreign-ordinary-aud-history",
    unitKey: "foreign-ordinary-aud-history",
  },
  {
    source: "smbc-direct",
    artifactKey: "balance.normalized.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "balance-normalized",
  },
  {
    source: "smbc-direct",
    artifactKey: "transactions/20260101-20260131.normalized.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "transactions-normalized",
  },
  {
    source: "smbc-direct",
    artifactKey: "balance.raw.json.sjis",
    role: "provider_response",
    mediaType: json,
    dataset: null,
  },
  {
    source: "smbc-direct",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
  },
  // services/collector-sony-bank/src/shared-collection.ts
  {
    source: "sony-bank",
    artifactKey: "realised-gains-2099.json",
    role: "provider_response",
    mediaType: json,
    dataset: "realised-gains",
    unitKey: "realised-year-2099",
  },
  {
    source: "sony-bank",
    artifactKey: "delivered-document-0001.pdf",
    role: "provider_export",
    mediaType: "application/pdf",
    dataset: "delivered-document-pdf",
    unitKey: "delivered-document-0001",
  },
  {
    source: "sony-bank",
    artifactKey: "gross-balance.json",
    role: "provider_response",
    mediaType: json,
    dataset: "gross-balance",
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "yen-history-page-0001.json",
    role: "provider_response",
    mediaType: json,
    dataset: "yen-history-page-0001",
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "foreign-history-usd-page-0002.json",
    role: "provider_response",
    mediaType: json,
    dataset: "foreign-history-usd-page-0002",
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "yen-history.csv",
    role: "provider_export",
    mediaType: "text/csv",
    dataset: "yen-history-csv",
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "foreign-history-usd.csv",
    role: "provider_export",
    mediaType: "application/octet-stream",
    dataset: "foreign-history-usd-csv",
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "wallet-history-2026-01.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: "wallet-history-202601",
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "collection-summary.json",
    role: "collector_summary",
    mediaType: json,
    dataset: null,
    unitKey: "account",
  },
  {
    source: "sony-bank",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
    unitKey: "account",
  },
  // services/collector-st-george/src/shared-collection.ts
  {
    source: "st-george",
    artifactKey: "account-snapshot.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "account-snapshot",
  },
  // services/collector-vpoint/src/shared-run.ts
  {
    source: "v-point",
    artifactKey: "balance-info.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "balance-info",
    unitKey: "account",
  },
  {
    source: "v-point",
    artifactKey: "smfg-point.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "smfg-point",
    unitKey: "account",
  },
  {
    source: "v-point",
    artifactKey: "history-page-0001.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "history-page-0001",
    unitKey: "account",
  },
  {
    source: "v-point",
    artifactKey: "vmoney-history-page-0001.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
    unitKey: "account",
  },
  {
    source: "v-point",
    artifactKey: "collection-summary.json",
    role: "collector_summary",
    mediaType: json,
    dataset: null,
    unitKey: "account",
  },
  {
    source: "v-point-pay-email",
    artifactKey: "notification.eml",
    role: "user_capture",
    mediaType: "message/rfc822",
    dataset: null,
    unitKey: "notification",
  },
  {
    source: "v-point-pay-email",
    artifactKey: "fumi-offer-input.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
    unitKey: "notification",
  },
  {
    source: "v-point-pay-email",
    artifactKey: "normalized-event.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "notification-event",
    unitKey: "notification",
  },
  // services/processor/src/card-use-notice.ts
  {
    source: "card-use-notice",
    artifactKey: "fumi-offer-input.json",
    role: "collector_derived",
    mediaType: json,
    dataset: "card-use-notice",
    unitKey: "vpass",
  },
  // The app API collector retired on 2026-12-23; nothing it wrote has a parser.
  {
    source: "v-point-pay",
    artifactKey: "balance.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
  },
  {
    source: "v-point-pay",
    artifactKey: "transactions-202601.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
  },
  // services/collector-vpass/src/shared-collection.ts
  {
    source: "vpass",
    artifactKey: "card-list.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: null,
    unitKey: "card-001",
  },
  {
    source: "vpass",
    artifactKey: "select-card.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: null,
    unitKey: "card-001",
  },
  {
    source: "vpass",
    artifactKey: "web-meisai-top.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: null,
    unitKey: "card-001",
  },
  {
    source: "vpass",
    artifactKey: "months/202601/top-001.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "statement-page",
    unitKey: "card-001",
  },
  {
    source: "vpass",
    artifactKey: "months/202601/answer-002.json",
    role: "sanitized_provider_capture",
    mediaType: json,
    dataset: "statement-page",
    unitKey: "card-001",
  },
  {
    source: "vpass",
    artifactKey: "manifest.json",
    role: "collector_manifest",
    mediaType: json,
    dataset: null,
  },
  // The card binding (ADR 0023): named by `VPASS_CARD_BINDING_DESCRIPTOR`, not
  // by this parser-dataset table, so the table leaves it without a dataset.
  {
    source: "vpass",
    artifactKey: "card-identity-binding.json",
    role: "collector_derived",
    mediaType: json,
    dataset: null,
    unitKey: `vpass-card-v1-${"a".repeat(64)}`,
  },
  // docs/collection.md `mizuho-bank`: its parsers read the artifact without a dataset.
  {
    source: "mizuho-bank",
    artifactKey: "account-list.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: null,
    unitKey: "account-list",
  },
  {
    source: "mizuho-bank",
    artifactKey: "ordinary/001-1234567/history/1-2.html",
    role: "sanitized_provider_capture",
    mediaType: html,
    dataset: null,
    unitKey: "ordinary:001:1234567:page:1:2",
  },
];

/** Mobile Suica's artifacts from its own plan builder, with the datasets they must get. */
async function mobileSuicaSamples(): Promise<Sample[]> {
  const plan = await mobileSuicaRunPlan({
    runId: "synthetic-run",
    producerVersion: "synthetic-v1",
    attemptId: "attempt-synthetic-run",
    startedAt: "2026-01-02T00:00:00.000Z",
    completedAt: "2026-01-02T00:01:00.000Z",
    status: "success",
    asOfDateJst: "2026-01-02",
    complete: true,
    artifacts: [
      {
        dataset: "sf-history-html",
        filename: "sf-history-page-0001.html",
        mediaType: "text/html; charset=shift_jis",
        body: "<html></html>",
      },
      {
        dataset: "sf-history",
        filename: "sf-history.json",
        mediaType: "application/json",
        body: "{}",
      },
      {
        dataset: "collection-summary",
        filename: "collection-summary.json",
        mediaType: "application/json",
        body: "{}",
      },
    ],
    failureCodes: [],
  });
  const expected: Record<string, string | null> = {
    "sf-history-page-0001.html": null,
    "sf-history.json": "sf-history",
    "collection-summary.json": null,
  };
  return plan.artifacts.map((artifact) => ({
    source: "mobile-suica",
    artifactKey: artifact.artifactKey,
    role: artifact.role,
    mediaType: artifact.mediaType,
    dataset: expected[artifact.artifactKey] ?? null,
    ...(artifact.unitKey === undefined ? {} : { unitKey: artifact.unitKey }),
  }));
}

/**
 * Datasets a parser requires that no terminal can reach, and why. A terminal
 * media type carries no parameters (`terminal-v1`, and CORE's own media-type
 * validation), so a parser that insists on one cannot be fed from a terminal.
 */
const UNREACHABLE: Readonly<Record<string, string>> = {
  "myjcb/credit-menu": "myjcb-canonical-evidence-boundary accepts only text/html; charset=utf-8",
};

/**
 * Every dataset a registered parser requires from a source a shared-R2
 * collector writes, as a concrete example of its shape (read from
 * packages/parsers/src/parsers/*.ts). Mizuho requires none.
 */
const REQUIRED_DATASETS: Readonly<Record<string, readonly string[]>> = {
  "card-use-notice": ["card-use-notice"],
  jal: ["miles-activity", "miles-balance"],
  yodobashi: ["balance"],
  epos: ["monthly-usage", "payments", "payment-history", "points", "prepaid-balance"],
  "recruit-point": ["balances"],
  ponta: ["balance"],
  "global-pass": ["globalpass-activity"],
  "mobile-suica": ["sf-history"],
  "mufg-card": ["billing-overview", "confirmed-usage", "unconfirmed-usage"],
  "moneyforward-me": ["accounts-index", "account-detail", "monthly-transactions"],
  myjcb: [
    "jpoint-history",
    "jpoint-balance",
    "credit-ledger",
    "credit-past-months",
    "credit-detail",
    "credit-menu",
    "discovery",
    "credit-schedule",
  ],
  "sbi-securities": [
    "domestic-cash-positions",
    "account-assets-current",
    "account-assets-history",
    "yen-detail-history",
    "foreign-cash-history",
    "domestic-trade-records",
    "foreign-cash-positions",
    "foreign-cash-balances",
    "foreign-trade-records",
  ],
  "sbi-shinsei-bank": [
    "savings-activity",
    "monthly-report-pdf",
    "top-accounts-balance-and-activity",
    "yen-deposit-account",
    "exchange-rate",
    "balance-summary-and-stage",
  ],
  "sbi-vc-trade": [
    "monthly-report-pdf",
    "pnl-data-zip",
    "cash-balances",
    "account-margin",
    "position-summary",
    "executions-recent-page-0001",
    "executions-historical-page-0001",
    "cashflows-historical-page-0002",
  ],
  "smbc-bank": [
    "balance-normalized",
    "transactions-normalized",
    "foreign-ordinary-aud-balance",
    "foreign-ordinary-aud-history",
  ],
  "sony-bank": [
    "realised-gains",
    "delivered-document-pdf",
    "gross-balance",
    "yen-history-page-0001",
    "foreign-history-usd-page-0002",
    "yen-history-csv",
    "foreign-history-usd-csv",
    "wallet-history-202601",
  ],
  "smart-ex": ["points-balance", "points-history", "usage-history"],
  "st-george": ["account-snapshot"],
  "sumishin-sbi-bank": ["activity", "balance"],
  "v-point": ["balance-info", "smfg-point", "history-page-0001"],
  "v-point-pay": ["notification-event"],
  vpass: ["statement-page", "credit-snapshot", "benefit-progress"],
  wester: ["points-balance", "points-history"],
};

/** Parsers of sources no shared-R2 collector writes. */
// A source shared by several products can have a different parser prefix.
// Pin its dataset explicitly instead of slicing the CORE source name.
const NOT_SHARED_R2 = new Map<string, string | readonly [source: string, dataset: string]>([
  ["d-point-balance", "d-point"],
  ["d-point-history", "d-point"],
  ["mercari-sales-history", ["mercari-family", "sales-history"]],
  ["paypay-csv", "paypay"],
  ["merpay-points-balance", ["mercari-family", "points-balance"]],
  ["moppy-balance", "moppy"],
]);

function meta(sample: Sample, dataset: string | null, mime = sample.mediaType): ArtifactMeta {
  return {
    id: 1,
    sourceId: coreSourceId(sample.source)!,
    runStatus: "success",
    runFailureCount: 0,
    dataset,
    artifactKey: sample.artifactKey,
    fetchUnitKey: sample.unitKey ?? null,
    statementState: null,
    period: null,
    url: null,
    mime,
    fetchedAt: "2026-01-02T00:01:00.000Z",
    sha256: "0".repeat(64),
  };
}

const accepting = (candidate: ArtifactMeta) =>
  PARSERS.filter((parser) => parser.accepts(candidate)).map((parser) => parser.name);

async function allSamples(): Promise<Sample[]> {
  return [...SAMPLES, ...(await mobileSuicaSamples())];
}

describe("the registration dataset table (ADR 0022)", () => {
  test("gives each collector artifact the dataset its parser reads, and nothing else one", async () => {
    for (const sample of await allSamples()) {
      expect({
        key: `${sample.source}/${sample.artifactKey}`,
        dataset: artifactDataset(sample.source, sample),
      }).toEqual({
        key: `${sample.source}/${sample.artifactKey}`,
        dataset: sample.dataset,
      });
    }
  });

  test("names only sources the Processor maps to CORE", () => {
    for (const source of Object.keys(ARTIFACT_DATASETS)) {
      expect(Object.hasOwn(COLLECTOR_SOURCE_IDS, source)).toBe(true);
    }
  });

  test("every mapped or withheld dataset is one a registered parser accepts for that artifact", async () => {
    for (const sample of await allSamples()) {
      const dataset = sample.dataset ?? sample.withheld ?? null;
      if (dataset === null) continue;
      expect({
        artifact: `${sample.source}/${sample.artifactKey}`,
        parsers: accepting(meta(sample, dataset)).length > 0,
      }).toEqual({ artifact: `${sample.source}/${sample.artifactKey}`, parsers: true });
    }
  });

  test("nothing is withheld, and Vpass's statement pages are mapped only from v3 (ADR 0083)", async () => {
    // ADR 0022 and ADR 0023 withheld the rule; ADR 0083 moved it into the
    // table unchanged under `terminal-registration-v3`. v1 and v2 stay as
    // they were: a collector-vpass artifact has no dataset under either.
    expect(Object.keys(WITHHELD_ARTIFACT_DATASETS)).toEqual([]);
    expect(REGISTRATION_CONTRACT_VERSIONS).toEqual([
      "terminal-registration-v1",
      "terminal-registration-v2",
      "terminal-registration-v3",
      "terminal-registration-v4",
      "terminal-registration-v5",
      "terminal-registration-v6",
      "terminal-registration-v7",
      "terminal-registration-v8",
      "terminal-registration-v9",
      "terminal-registration-v10",
      "terminal-registration-v11",
      "terminal-registration-v12",
      "terminal-registration-v13",
    ]);
    expect(REGISTRATION_CONTRACT_VERSION).toBe("terminal-registration-v13");
    const vpass = (await allSamples()).filter((sample) => sample.source === "vpass");
    expect(vpass.filter((sample) => sample.dataset === "statement-page").length).toBe(2);
    for (const sample of vpass) {
      expect(artifactDataset("vpass", sample, "terminal-registration-v1")).toBeNull();
      expect(artifactDataset("vpass", sample, "terminal-registration-v2")).toBeNull();
      expect(artifactDataset("vpass", sample)).toBe(sample.dataset);
    }
    // The importer's role for the same key is not the collector's, and stays unmapped.
    const page = vpass.find((sample) => sample.dataset === "statement-page")!;
    expect(artifactDataset("vpass", { ...page, role: "provider_response" })).toBeNull();
  });

  test("v3 changes a descriptor only for Vpass's statement pages, which v2 left unparsed", async () => {
    // The INV06 half of the v3 bump: the terminals v3 registers again are
    // collector-vpass card runs, whose v2 pages no parser read; every other
    // terminal keeps its v2 descriptors and is carried over.
    for (const sample of await allSamples()) {
      const before = artifactDataset(sample.source, sample, "terminal-registration-v2");
      const after = artifactDataset(sample.source, sample, "terminal-registration-v3");
      if (before === after) continue;
      expect({ artifact: `${sample.source}/${sample.artifactKey}`, before, after }).toEqual({
        artifact: `${sample.source}/${sample.artifactKey}`,
        before: null,
        after: "statement-page",
      });
      expect(sample.source).toBe("vpass");
      expect(accepting(meta(sample, before))).toEqual([]);
    }
  });

  test("the Vpass card binding carries its evidence dataset and format, and no parser reads it (ADR 0023)", async () => {
    // Deliberately outside both tables: the binding is evidence the trusted
    // binding view reads, not a parser input.
    const binding = SAMPLES.find((sample) => sample.artifactKey === "card-identity-binding.json")!;
    const derive = (artifact: Sample) =>
      artifactRequest(
        {
          source: "vpass",
          completedAt: "2026-01-02T00:01:00.000Z",
          artifacts: [artifact],
          transformations: [
            {
              transformationId: `extracted:${artifact.artifactKey}`,
              stepKind: "extracted",
              transformerId: "vpass-card-binding",
              transformerVersion: "v1",
              inputArtifactKeys: [],
              outputArtifactKey: artifact.artifactKey,
            },
          ],
        } as never,
        { ...artifact, sha256: "0".repeat(64), byteSize: 1 } as never,
        new Map([[binding.unitKey!, 1]]),
      );
    expect(derive(binding)).toMatchObject({
      dataset: VPASS_CARD_BINDING_DESCRIPTOR.dataset,
      formatId: "vpass-card-identity-binding-json",
      formatVersion: "1",
      lineageDisposition: "source_bytes_not_available",
    });
    expect(accepting(meta(binding, VPASS_CARD_BINDING_DESCRIPTOR.dataset))).toEqual([]);
    // Any other key, source, role or media type gets nothing.
    for (const other of [
      { ...binding, artifactKey: "other.json" },
      { ...binding, role: "user_capture" },
      { ...binding, mediaType: "text/plain" },
    ]) {
      const derived = derive(other);
      expect(derived.dataset ?? null).toBeNull();
      expect(derived.formatId ?? null).toBeNull();
    }
  });

  test("v4 changes dataset mapping only for SBI's dated execution keys; v3 remains reproducible", async () => {
    for (const sample of await allSamples()) {
      const before = artifactDataset(sample.source, sample, "terminal-registration-v3");
      const after = artifactDataset(sample.source, sample, "terminal-registration-v4");
      if (before === after) continue;
      expect(sample.source).toBe("sbi-securities");
      expect(sample.artifactKey).toMatch(
        /^(domestic|foreign)-trade-records-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.json$/u,
      );
      expect(before).toBeNull();
      expect(after).toBe(sample.dataset);
    }
  });

  test("v5 adds only weekly assets while v4 stays reproducible", async () => {
    for (const sample of await allSamples()) {
      const before = artifactDataset(sample.source, sample, "terminal-registration-v4");
      const after = artifactDataset(sample.source, sample, "terminal-registration-v5");
      if (before === after) continue;
      expect(sample.source).toBe("sbi-securities");
      expect(sample.artifactKey).toBe("account-assets-history-2099.json");
      expect(before).toBeNull();
      expect(after).toBe("account-assets-history");
    }
  });

  test("v6 adds only observed MyJCB debit pages while all earlier mappings stay frozen", async () => {
    let changed = 0;
    for (const sample of await allSamples()) {
      const before = artifactDataset(sample.source, sample, "terminal-registration-v5");
      const after = artifactDataset(sample.source, sample, "terminal-registration-v6");
      if (before === after) continue;
      changed += 1;
      expect(sample.source).toBe("myjcb");
      expect(["debit-detail", "debit-other-detail"]).toContain(after!);
      expect(before).toBeNull();
      for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(0, 5))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
    }
    expect(changed).toBe(2);
    expect(
      artifactDataset("myjcb", {
        artifactKey: "conn-a/debit-other-detail-00.html",
        role: "sanitized_provider_capture",
        mediaType: html,
      }),
    ).toBeNull();
    expect(
      artifactDataset("myjcb", {
        artifactKey: "conn-a/debit-detail-15.html",
        role: "sanitized_provider_capture",
        mediaType: html,
      }),
    ).toBeNull();
  });

  test("v7 adds only retained USD cash, preserving every earlier dataset mapping", async () => {
    let changed = 0;
    for (const sample of await allSamples()) {
      const before = artifactDataset(sample.source, sample, "terminal-registration-v6");
      const after = artifactDataset(sample.source, sample, "terminal-registration-v7");
      if (before === after) continue;
      changed += 1;
      expect(sample.source).toBe("sbi-securities");
      expect(sample.artifactKey).toBe("foreign-cash-history.json");
      expect(before).toBeNull();
      expect(after).toBe("foreign-cash-history");
      for (const version of REGISTRATION_CONTRACT_VERSIONS.filter(
        (version) => Number(version.split("-v")[1]) < 7,
      ))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
    }
    expect(changed).toBe(1);
    expect(
      artifactDataset("sbi-securities", {
        artifactKey: "foreign-cash-history-page-0001-source.json",
        role: "provider_response",
        mediaType: json,
      }),
    ).toBeNull();
  });

  test("main's adopted Shinsei document mapping remains intact beside the new debit datasets", () => {
    const report = SAMPLES.find(
      (sample) => sample.source === "sbi-shinsei" && sample.dataset === "monthly-report-pdf",
    )!;
    expect(artifactDataset(report.source, report, "terminal-registration-v1")).toBeNull();
    for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(1))
      expect(artifactDataset(report.source, report, version)).toBe("monthly-report-pdf");
    for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(0, 5)) {
      for (const sample of SAMPLES.filter(
        (entry) =>
          entry.source === "myjcb" &&
          ["debit-detail", "debit-other-detail"].includes(entry.dataset ?? ""),
      ))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
    }
  });

  test("SBI v4 copies the exact artifact's requested range and refuses missing or mismatched provenance", () => {
    const key = "domestic-trade-records-2098-10-03-2098-12-31.json";
    const artifact = {
      artifactKey: key,
      role: "collector_derived",
      mediaType: json,
      unitKey: "domestic",
      sha256: "0".repeat(64),
      byteSize: 1,
    };
    const range = {
      rangeKey: `${key}:requested`,
      rangeKind: "requested",
      precision: "date",
      basis: "request",
      startValue: "2098-10-03",
      endValue: "2098-12-31",
      unitKey: "domestic",
    };
    const derive = (ranges: unknown[], version: string = REGISTRATION_CONTRACT_VERSION) =>
      artifactRequest(
        {
          source: "sbi-securities",
          completedAt: "2099-01-01T00:00:00Z",
          artifacts: [artifact],
          ranges,
          transformations: [
            {
              transformationId: `${key}:extracted`,
              stepKind: "extracted",
              transformerId: "collector-sbi-securities",
              transformerVersion: "synthetic",
              inputArtifactKeys: [],
              outputArtifactKey: key,
            },
          ],
        } as never,
        artifact,
        new Map([["domestic", 1]]),
        version,
      );
    expect(derive([range])).toMatchObject({
      dataset: "domestic-trade-records",
      ranges: [
        {
          rangeKey: range.rangeKey,
          rangeKind: range.rangeKind,
          precision: range.precision,
          basis: range.basis,
          startValue: range.startValue,
          endValue: range.endValue,
        },
      ],
    });
    expect(derive([], "terminal-registration-v3").dataset).toBeUndefined();
    expect(() => derive([])).toThrow("sbi_history_range_missing");
    for (const change of [
      { unitKey: "foreign" },
      { startValue: "2098-10-04" },
      { endValue: "2098-12-30" },
      { basis: "provider" },
    ])
      expect(() => derive([{ ...range, ...change }])).toThrow("sbi_history_range_invalid");
  });

  test("without the table only Mizuho's artifacts are parsed, so no earlier registration was", async () => {
    for (const sample of await allSamples()) {
      const parsers = accepting(meta(sample, null));
      if (sample.source === "mizuho-bank") expect(parsers.length).toBe(1);
      else
        expect({ artifact: `${sample.source}/${sample.artifactKey}`, parsers }).toEqual({
          artifact: `${sample.source}/${sample.artifactKey}`,
          parsers: [],
        });
    }
  });

  test("v2 changes a descriptor only where v1 left an artifact no parser read", async () => {
    // The INV06 half of the version bump: a terminal v2 registers again is
    // one whose v1 artifacts were never parsed, so its capture is parsed
    // once; every other terminal is carried over, not registered again.
    const v1 = REGISTRATION_CONTRACT_VERSIONS[0];
    let changed = 0;
    for (const sample of await allSamples()) {
      const before = artifactDataset(sample.source, sample, v1);
      const after = artifactDataset(sample.source, sample, "terminal-registration-v2");
      if (before === after) continue;
      changed += 1;
      expect({ artifact: `${sample.source}/${sample.artifactKey}`, before }).toEqual({
        artifact: `${sample.source}/${sample.artifactKey}`,
        before: null,
      });
      expect(accepting(meta(sample, before))).toEqual([]);
    }
    expect(changed).toBeGreaterThan(0);
    // St George's snapshot is the one dataset v1 already named.
    const snapshot = SAMPLES.find((sample) => sample.source === "st-george")!;
    expect(artifactDataset("st-george", snapshot, v1)).toBe("account-snapshot");
    expect(() => artifactDataset("st-george", snapshot, "terminal-registration-v0")).toThrow(
      "registration_contract_unknown",
    );
  });

  test("an unmapped artifact of a mapped source is read by no parser", async () => {
    for (const sample of await allSamples()) {
      if (sample.dataset !== null || sample.source === "mizuho-bank") continue;
      expect(accepting(meta(sample, null))).toEqual([]);
    }
  });

  test("a wrong role or media type is never mapped", async () => {
    for (const sample of await allSamples()) {
      if (sample.dataset === null) continue;
      expect(artifactDataset(sample.source, { ...sample, role: "collector_error" })).toBeNull();
      expect(
        artifactDataset(sample.source, {
          ...sample,
          mediaType:
            sample.mediaType === "application/pdf" ? "application/json" : "application/pdf",
        }),
      ).toBeNull();
      expect(artifactDataset("kogane-synthetic", sample)).toBeNull();
    }
  });

  test("every rule, applied or withheld, is exercised by an artifact a collector writes", async () => {
    const samples = await allSamples();
    const tables = [
      ...Object.entries(ARTIFACT_DATASETS),
      ...Object.entries(WITHHELD_ARTIFACT_DATASETS).map(
        ([source, withheld]) => [source, withheld.rules] as const,
      ),
    ];
    for (const [source, rules] of tables) {
      for (const rule of rules) {
        const hit = samples.some(
          (sample) =>
            sample.source === source &&
            sample.role === rule.role &&
            rule.mediaTypes.includes(sample.mediaType) &&
            (typeof rule.key === "string"
              ? rule.key === sample.artifactKey
              : rule.key.test(sample.artifactKey)),
        );
        expect({ source, key: String(rule.key), hit }).toEqual({
          source,
          key: String(rule.key),
          hit: true,
        });
      }
    }
  });

  test("every dataset a parser requires from a shared-R2 source is mapped, withheld or named unreachable", async () => {
    const samples = await allSamples();
    const covered = (pick: (sample: Sample) => string | null | undefined) =>
      new Set(
        samples
          .filter((sample) => pick(sample) != null)
          .map((sample) => `${coreSourceId(sample.source)!}/${pick(sample)!}`),
      );
    const mapped = covered((sample) => sample.dataset);
    const withheld = covered((sample) => sample.withheld);
    const sharedSources = new Set(Object.values(COLLECTOR_SOURCE_IDS));
    for (const [sourceId, datasets] of Object.entries(REQUIRED_DATASETS)) {
      expect(sharedSources.has(sourceId)).toBe(true);
      for (const dataset of datasets) {
        const key = `${sourceId}/${dataset}`;
        const how = mapped.has(key)
          ? "mapped"
          : withheld.has(key)
            ? "withheld"
            : Object.hasOwn(UNREACHABLE, key)
              ? "unreachable"
              : "missing";
        expect({ key, missing: how === "missing" }).toEqual({ key, missing: false });
      }
    }
  });

  test("a parser without a shared-R2 collector must leave this list when its source registers", () => {
    const sharedSources = new Set(Object.values(COLLECTOR_SOURCE_IDS));
    for (const [name, target] of NOT_SHARED_R2) {
      const [source, dataset] =
        typeof target === "string" ? ([target, name.slice(target.length + 1)] as const) : target;
      expect(sharedSources.has(source), name).toBe(false);
      const artifact: ArtifactMeta = {
        id: 1,
        sourceId: source,
        runStatus: "success",
        runFailureCount: 0,
        dataset,
        url: null,
        mime: source === "paypay" ? "text/csv" : "application/json",
        fetchedAt: "2099-01-01T00:00:00.000Z",
        sha256: "0".repeat(64),
      };
      expect(accepting(artifact)).toEqual([name]);
    }
  });

  test("every registered parser of a shared-R2 source is reached by some collector artifact", async () => {
    const samples = await allSamples();
    for (const parser of PARSERS) {
      if (NOT_SHARED_R2.has(parser.name)) continue;
      const reached = samples.some((sample) =>
        parser.accepts(meta(sample, sample.dataset ?? sample.withheld ?? null)),
      );
      expect({ parser: parser.name, reached }).toEqual({ parser: parser.name, reached: true });
    }
  });

  test("the unreachable dataset is unreachable only because of the media type parameter", () => {
    const menu = SAMPLES.find((sample) => sample.artifactKey.endsWith("/credit-menu.html"))!;
    expect(accepting(meta(menu, "credit-menu"))).toEqual([]);
    expect(accepting(meta(menu, "credit-menu", "text/html; charset=utf-8"))).toEqual([
      "myjcb-canonical-evidence-boundary",
    ]);
  });
});

test("Vpass credit routes map only under v8; statement and binding descriptors retain their earlier meanings", () => {
  for (const [kind, dataset] of [
    ["authori", "credit-snapshot"],
    ["revo", "credit-snapshot"],
    ["benefit", "benefit-progress"],
  ] as const) {
    const artifact = {
      artifactKey: `credit/${kind}.json`,
      role: "sanitized_provider_capture",
      mediaType: "application/json",
    };
    for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(0, 7))
      expect(artifactDataset("vpass", artifact, version)).toBeNull();
    expect(artifactDataset("vpass", artifact)).toBe(dataset);
    expect(artifactDataset("vpass", { ...artifact, role: "provider_response" })).toBeNull();
  }
});

test("SBI payment/sale derivatives map only under v9 and private originals stay unmapped", () => {
  for (const dataset of ["income-payments", "realised-gains"]) {
    const artifact = {
      artifactKey: `${dataset}.json`,
      role: "collector_derived",
      mediaType: "application/json",
    };
    for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(0, 8))
      expect(artifactDataset("sbi-securities", artifact, version)).toBeNull();
    expect(artifactDataset("sbi-securities", artifact)).toBe(dataset);
    for (const role of ["summary", "rows", "all-summary"])
      expect(
        artifactDataset("sbi-securities", {
          artifactKey: `${dataset}-${role}-source.json`,
          role: "provider_response",
          mediaType: "application/json",
        }),
      ).toBeNull();
  }
});

test("v10 changes only J-POINT history; earlier registration meanings stay frozen", () => {
  for (const sample of SAMPLES) {
    const old = artifactDataset(sample.source, sample, "terminal-registration-v9");
    const current = artifactDataset(sample.source, sample, "terminal-registration-v10");
    if (sample.dataset === "jpoint-history") {
      for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(
        0,
        REGISTRATION_CONTRACT_VERSIONS.indexOf("terminal-registration-v10"),
      ))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
      expect(current).toBe("jpoint-history");
    } else expect(current).toBe(old);
  }
});

test("v11 adds only independently covered SBI PDF documents and preserves every earlier mapping", () => {
  for (const sample of SAMPLES) {
    const prior = artifactDataset(sample.source, sample, "terminal-registration-v10");
    const current = artifactDataset(sample.source, sample, "terminal-registration-v11");
    // Sony's delivered PDFs (ADR 0100) share the dataset name but not this
    // contract step; only SBI's mapping is new in v11.
    if (sample.source === "sbi-securities" && sample.dataset === "delivered-document-pdf") {
      for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(
        0,
        REGISTRATION_CONTRACT_VERSIONS.indexOf("terminal-registration-v11"),
      ))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
      expect(current).toBe("delivered-document-pdf");
    } else expect(current).toBe(prior);
  }
});

test("v12 maps only original MyJCB exports and leaves prior versions unchanged", () => {
  for (const sample of SAMPLES) {
    const prior = artifactDataset(sample.source, sample, "terminal-registration-v11");
    const current = artifactDataset(sample.source, sample, "terminal-registration-v12");
    if (sample.source === "myjcb" && /^credit-(csv|pdf|ofx)$/u.test(sample.dataset ?? "")) {
      for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(
        0,
        REGISTRATION_CONTRACT_VERSIONS.indexOf("terminal-registration-v12"),
      ))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
      expect(current).toBe(sample.dataset);
      expect(artifactDataset(sample.source, { ...sample, role: "collector_derived" })).toBeNull();
    } else expect(current).toBe(prior);
  }
});

test("v13 maps only the PRESTIA statement PDFs and leaves prior versions unchanged", () => {
  for (const sample of SAMPLES) {
    const prior = artifactDataset(sample.source, sample, "terminal-registration-v12");
    const current = artifactDataset(sample.source, sample, "terminal-registration-v13");
    if (sample.dataset === "prestia-bank-statement-pdf") {
      for (const version of REGISTRATION_CONTRACT_VERSIONS.slice(0, -1))
        expect(artifactDataset(sample.source, sample, version)).toBeNull();
      expect(current).toBe(sample.dataset);
      expect(artifactDataset(sample.source, { ...sample, role: "provider_document" })).toBeNull();
    } else expect(current).toBe(prior);
  }
});
