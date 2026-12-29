import { vpassBenefitProgress } from "../src/parsers/vpass-benefit.ts";
import { vpassCreditSnapshot } from "../src/parsers/vpass-credit.ts";
import { authori as vpassAuthori, benefitCapture } from "./fixtures/vpass-credit.ts";
import { sbiShinseiMonthlyReport } from "../src/parsers/sbi-shinsei-monthly-report.ts";
import { sonyBankDocumentMetadata } from "../src/parsers/sony-document-metadata.ts";
// The transaction-family registry (packages/domain/src/event-families.ts,
// ADR 0053) against the parsers it describes. Every PARSERS entry whose rows
// are transactions or positions has exactly one registry entry and no entry is
// extra; each such parser is run on the shared synthetic fixtures, and what the
// rows record (observation kinds, the identity-origin key and its stage A
// classification, the status vocabulary, the provider link fields) must be
// what the registry states. Only shapes and closed classifications are
// compared, never an id or a provider value.
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  TRANSACTION_FAMILY_REGISTRY,
  transactionFamilyEntry,
  type ProviderLinkCode,
  type StageAOriginReading,
  type TransactionFamilyEntry,
} from "../../domain/src/event-families.ts";
import { globalPassActivity } from "../src/parsers/global-pass-activity-parser.ts";
import { mizuhoAccountList, mizuhoOrdinaryHistory } from "../src/parsers/mizuho.ts";
import { mobileSuicaSfHistory } from "../src/parsers/mobile-suica-sf-history.ts";
import {
  moneyForwardEvidenceOnly,
  moneyForwardMonthlyTransactions,
} from "../src/parsers/moneyforward-parser.ts";
import {
  myJcbCreditLedger,
  myJcbCreditStatement,
  myJcbEvidenceOnly,
  myJcbPastMonthBalances,
} from "../src/parsers/myjcb.ts";
import { myJcbDocuments } from "../src/parsers/myjcb-documents.ts";
import { creditExportBytes } from "./myjcb-document-fixture.ts";
import { myJcbJPointBalance } from "../src/parsers/myjcb-jpoint.ts";
import { myJcbDebitLedger, myJcbDebitOtherStatement } from "../src/parsers/myjcb-debit.ts";
import { myJcbSkipPaymentSchedule } from "../src/parsers/myjcb-skip-payment-schedule.ts";
import { paypayCsv } from "../src/parsers/paypay-csv.ts";
import { moneyForwardLinkStatus } from "../src/parsers/moneyforward-link-status.ts";
import { cardUseNotice } from "../src/parsers/card-use-notice.ts";
import { cardUseNoticeMeta, offeredNotice } from "./card-use-notice-fixture.ts";
import { linkStatusMeta, standard as linkStatusPage } from "./moneyforward-link-status-fixture.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import { sbiDomesticTradeRecords } from "../src/parsers/sbi-domestic-trade-records.ts";
import { sbiAccountAssetsHistory } from "../src/parsers/sbi-account-assets-history.ts";
import { sbiForeignCashPositions } from "../src/parsers/sbi-foreign-cash-positions.ts";
import { sbiForeignCashHistory } from "../src/parsers/sbi-foreign-cash-history.ts";
import { sbiForeignTradeRecords } from "../src/parsers/sbi-foreign-trade-records.ts";
import { sbiVcCashflows } from "../src/parsers/sbi-vc-cashflows.ts";
import { sbiVcDocuments } from "../src/parsers/sbi-vc-documents.ts";
import { sbiDocuments } from "../src/parsers/sbi-documents.ts";
import { sbiDocumentFixture } from "./sbi-documents-fixture.ts";
import { sbiVcExecutions } from "../src/parsers/sbi-vc-executions.ts";
import { sbiVcMonthEndValuations } from "../src/parsers/sbi-vc-month-end-valuations.ts";
import { sbiYenDetailHistory } from "../src/parsers/sbi-yen-detail-history.ts";
import { smbcDirectTransactions } from "../src/parsers/smbc-direct.ts";
import {
  smbcForeignOrdinaryBalance,
  smbcForeignOrdinaryHistory,
} from "../src/parsers/smbc-foreign-ordinary.ts";
import { smbcForeignBalance, smbcForeignHistory } from "./smbc-foreign-fixture.ts";
import {
  sonyBankHistoryCsv,
  sonyBankHistoryJson,
  sonyBankWalletHistory,
} from "../src/parsers/sony-bank.ts";
import { sbiShinseiSavingsActivity } from "../src/parsers/sbi-shinsei-savings-activity.ts";
import { sbiShinseiBalanceSummaryAndStage } from "../src/parsers/sbi-shinsei-balance-summary-and-stage.ts";
import { stGeorgeTransactions } from "../src/parsers/st-george.ts";
import {
  prestiaBankActivity,
  renderPrestiaBankActivity,
} from "../src/parsers/prestia-bank-activity.ts";
import { prestiaBankStatement } from "../src/parsers/prestia-bank-statement.ts";
import { vPointBalanceInfo, vPointHistoryPage, vPointSmfgPoint } from "../src/parsers/v-point.ts";
import { vPointPayNotificationEvent } from "../src/parsers/v-point-pay.ts";
import { vpassStatementPage } from "../src/parsers/vpass.ts";
import type { ArtifactMeta, Observation, Parser } from "../src/types.ts";
import { CONTRACT_PARSERS } from "./coverage-contract-cases.ts";
import { FIXTURES_ROOT } from "./fixture-root.ts";
import { mizuhoAccountHtml, mizuhoHistoryHtml, mizuhoHistoryRow } from "./mizuho-fixture.ts";
import { skipMeta, skipPage } from "./myjcb-skip-payment-fixture.ts";
import { savingsStatement } from "./prestia-bank-statement-fixture.ts";
import { monthlyReportPdf } from "./sbi-vc-monthly-report-fixture.ts";

/** PARSERS entries whose rows are balances, valuations, scheduled payments or none. */
const NOT_IN_REGISTRY = [
  "sony-bank-document-metadata",
  "sony-bank-realised-gains",
  "myjcb-statement-document-metadata",
  "sbi-delivered-document-metadata",
  "sbi-income-payments",
  "sbi-realised-gains",
  "vpass-credit-snapshot",
  "vpass-benefit-progress",
  "mizuho-account-list",
  "moneyforward-canonical-evidence-boundary",
  "moneyforward-detail-balances",
  "moneyforward-link-status",
  "card-use-notice",
  "myjcb-canonical-evidence-boundary",
  "myjcb-credit-past-month-balances",
  "myjcb-credit-statement-total",
  "myjcb-skip-payment-schedule",
  "myjcb-jpoint-balance",
  "myjcb-jpoint-history",
  "d-point-balance",
  "epos-payments",
  "mufg-card-billing-overview",
  "epos-points",
  "epos-prepaid-balance",
  "myjcb-debit-other-statement",
  "recruit-point-balances",
  "jal-mileage-bank-miles-balance",
  "merpay-points-balance",
  "moppy-balance",
  "ponta-balance",
  "smart-ex-points-balance",
  "sumishin-sbi-bank-balance",
  "wester-points-balance",
  "yodobashi-balance",
  "prestia-bank-balances",
  "sbi-account-assets-current",
  "sbi-account-assets-history",
  "sbi-foreign-cash-balances",
  "sbi-shinsei-balance-summary-and-stage",
  "sbi-shinsei-exchange-rate",
  "sbi-shinsei-monthly-report-metadata",
  "sbi-shinsei-yen-deposit-account",
  "sbi-vc-account-margin",
  "sbi-vc-cash-balances",
  "sbi-vc-document-metadata",
  "sbi-vc-month-end-valuations",
  "smbc-direct-balance",
  "smbc-foreign-ordinary-balance",
  "smbc-foreign-ordinary-history",
  "sony-bank-gross-balance",
  "st-george-balances",
  "v-point-balance-info",
  "v-point-smfg-point",
];

interface Case {
  parser: Parser;
  name: string;
  meta: ArtifactMeta;
  bytes: Uint8Array;
  /** A coverage-contract case: it may be refused or have no rows by design. */
  contract?: true;
}

const read = (...path: string[]): Uint8Array => readFileSync(join(FIXTURES_ROOT, ...path));
const encode = (value: unknown): Uint8Array =>
  new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
function meta(sourceId: string, dataset: string | null, extra: Partial<ArtifactMeta> = {}) {
  return {
    id: 1,
    sourceId,
    runStatus: "success",
    runFailureCount: 0,
    dataset,
    url: null,
    mime: "application/json",
    fetchedAt: "2026-09-07T00:00:00.000Z",
    sha256: "0".repeat(64),
    ...extra,
  } satisfies ArtifactMeta;
}
const one = (parser: Parser, name: string, artifact: ArtifactMeta, bytes: Uint8Array): Case => ({
  parser,
  name,
  meta: artifact,
  bytes,
});

const SBI_RUN = ["sbi-securities", "2026-08-20", "run-20260820-210000-poc01"] as const;
const VC_RUN = ["sbi-vc-trade", "2026-09-07", "run-20260907-synthetic01"] as const;
const MYJCB_RUN = ["myjcb", "2026-09-07", "run-synthetic", "connection-a"] as const;
const sonyWindow = { runWindow: { from: "2026-09-01", to: "2026-09-30" } };
const sonyForeignCsv = [
  "取引日,摘要,参考情報,通貨,預入額,引出額,差引残高,為替レート",
  "2026/09/03,匿名外貨入金,合成データ,USD,10.00,,10.00,150.25",
].join("\n");
const myJcbLedger = (detailMonth: string) =>
  JSON.parse(new TextDecoder().decode(read(...MYJCB_RUN, `credit-ledger-${detailMonth}.json`))) as {
    state: string;
    period: string;
  };
const stGeorgeSnapshot = {
  schema: "st-george-browser-v1",
  observedAt: "2026-09-13T00:00:00Z",
  currency: "AUD",
  currencyEvidence: "source-configured",
  accounts: [
    {
      accountKey: "a".repeat(64),
      label: "Synthetic account",
      currentBalanceText: "$1,234.56",
      availableBalanceText: "1,200.00",
      openingBalanceText: "1,246.90",
      closingBalanceText: "1,234.56",
      historyState: "observed",
      pendingState: "unknown",
      transactions: [
        {
          dateText: "12/09/2026",
          description: "Synthetic purchase",
          category: "Other",
          debitText: "12.34",
          creditText: "",
          balanceText: "1,234.56",
        },
      ],
    },
  ],
};

/** Registry parsers among the coverage-contract cases (SBI Shinsei, positions). */
const contractCases = (parserNames: readonly string[]): Case[] =>
  CONTRACT_PARSERS.filter(({ parser }) => parserNames.includes(parser.name)).flatMap(
    ({ parser, cases }) =>
      cases.map(({ name, artifact, bytes }) => ({
        ...one(parser, name, artifact, bytes),
        contract: true as const,
      })),
  );

const CASES: Case[] = [
  one(
    sbiShinseiSavingsActivity,
    "savings-period",
    meta("sbi-shinsei-bank", "savings-activity"),
    read("sbi-shinsei-parser-boundaries", "savings-activity.json"),
  ),
  one(
    globalPassActivity,
    "activity",
    meta("global-pass", "globalpass-activity", {
      artifactKey: "activity-2099-02.html",
      mime: "text/html",
    }),
    read("global-pass", "activity-2099-02.html"),
  ),
  one(
    mizuhoOrdinaryHistory,
    "history",
    meta("mizuho-bank", "mizuho-ordinary-history-html", {
      artifactKey: "ordinary/001-1234567/history/1-2.html",
      fetchUnitKey: "ordinary:001:1234567:page:1:2",
      mime: "text/html",
    }),
    encode(
      mizuhoHistoryHtml(
        mizuhoHistoryRow("000", "+ 1", "1,234") + mizuhoHistoryRow("001", "- 1", "1,233"),
        "1&nbsp;-&nbsp;2&nbsp;件",
        "2",
      ),
    ),
  ),
  ...["sf-history.json", "sf-history-more-kinds.json"].map((file) =>
    one(
      mobileSuicaSfHistory,
      file,
      meta("mobile-suica", "sf-history"),
      read("mobile-suica-parser-boundaries", file),
    ),
  ),
  one(
    moneyForwardMonthlyTransactions,
    "month",
    meta("moneyforward-me", "monthly-transactions", {
      artifactKey: "account-01-month-2099-02.html",
      fetchUnitKey: `moneyforward-account-v1-${"a".repeat(64)}`,
      mime: "text/html",
      statementState: null,
      period: null,
    }),
    read("moneyforward", "account-01-month-2099-02.html"),
  ),
  ...["00", "02"].map((detailMonth) => {
    const ledger = myJcbLedger(detailMonth);
    return one(
      myJcbCreditLedger,
      `ledger-${detailMonth}`,
      meta("myjcb", "credit-ledger", {
        artifactKey: `connection-a/credit-ledger-${detailMonth}.json`,
        statementState: ledger.state,
        period: ledger.period,
      }),
      read(...MYJCB_RUN, `credit-ledger-${detailMonth}.json`),
    );
  }),
  one(
    myJcbDebitLedger,
    "debit-sections",
    meta("myjcb", "debit-detail", {
      artifactKey: "connection-a/debit-detail-01.html",
      mime: "text/html",
      statementState: "debit",
    }),
    encode(
      '<div class="pc-disp"><table><tr><th>ご利用者</th><th>お振替日</th><th>ご利用先など</th><th>お振替金額</th><th>摘要</th><th>承認番号</th></tr><tr><td>本人</td><td>2030/01/01</td><td>架空店舗</td><td>100</td><td></td><td>000001</td></tr></table><table><tr><th>ご利用者</th><th>差額発生日</th><th>ご利用先など</th><th>差額</th><th>摘要</th><th>お取引結果</th><th>承認番号</th></tr><tr><td>本人</td><td>2030/01/02</td><td>架空店舗</td><td>-20</td><td></td><td>銀行振替済</td><td>000001</td></tr></table></div>',
    ),
  ),
  one(
    paypayCsv,
    "csv",
    meta("paypay", null, { mime: "text/csv" }),
    read("paypay", "paypay-transactions-202608.csv"),
  ),
  ...contractCases([
    "d-point-history",
    "jal-mileage-bank-miles-activity",
    "smart-ex-points-history",
    "smart-ex-usage-history",
    "wester-points-history",
    "sumishin-sbi-bank-activity",
    "mercari-sales-history",
    "epos-monthly-usage",
    "mufg-card-confirmed-usage",
    "mufg-card-unconfirmed-usage",
    "epos-payment-history",
    "sbi-domestic-cash-positions",
    "sbi-foreign-cash-positions",
    "sbi-shinsei-top-balances-and-activity",
    "sbi-vc-position-summary",
  ]),
  one(
    sbiForeignCashPositions,
    "run",
    meta("sbi-securities", "foreign-cash-positions"),
    read(...SBI_RUN, "foreign-cash-positions.json"),
  ),
  one(
    sbiDomesticTradeRecords,
    "run",
    meta("sbi-securities", "domestic-trade-records"),
    read(...SBI_RUN, "domestic-trade-records.json"),
  ),
  one(
    sbiForeignTradeRecords,
    "boundary",
    meta("sbi-securities", "foreign-trade-records"),
    read("sbi-parser-boundaries", "foreign-trade-records.json"),
  ),
  one(
    sbiForeignCashHistory,
    "cash-history",
    meta("sbi-securities", "foreign-cash-history"),
    read("sbi-parser-boundaries", "foreign-cash-history.json"),
  ),
  one(
    sbiYenDetailHistory,
    "run",
    meta("sbi-securities", "yen-detail-history"),
    read(...SBI_RUN, "yen-detail-history.json"),
  ),
  one(
    sbiYenDetailHistory,
    "boundary",
    meta("sbi-securities", "yen-detail-history"),
    read("sbi-parser-boundaries", "yen-detail-history.json"),
  ),
  one(
    sbiVcCashflows,
    "historical",
    meta("sbi-vc-trade", "cashflows-historical-page-0001"),
    read(...VC_RUN, "cashflows-historical-page-0001.json"),
  ),
  ...["executions-recent-page-0001", "executions-historical-page-0001"].map((dataset) =>
    one(
      sbiVcExecutions,
      dataset,
      meta("sbi-vc-trade", dataset),
      read(...VC_RUN, `${dataset}.json`),
    ),
  ),
  one(
    smbcDirectTransactions,
    "transactions",
    meta("smbc-bank", "transactions-normalized", {
      artifactKey: "transactions/20260801-20260831.normalized.json",
      fetchedAt: "2026-09-05T00:01:00.000Z",
    }),
    read("smbc-direct-parser-boundaries", "transactions-normalized.json"),
  ),
  one(
    sonyBankHistoryCsv,
    "yen",
    meta("sony-bank", "yen-history-csv", { mime: "text/csv; charset=UTF-8", ...sonyWindow }),
    read("sony-bank-parser-boundaries", "yen-history.csv"),
  ),
  one(
    sonyBankHistoryCsv,
    "foreign",
    meta("sony-bank", "foreign-history-usd-csv", {
      mime: "text/csv; charset=UTF-8",
      ...sonyWindow,
    }),
    encode(sonyForeignCsv),
  ),
  one(
    sonyBankHistoryJson,
    "yen",
    meta("sony-bank", "yen-history-page-0001", sonyWindow),
    read("sony-bank-parser-boundaries", "yen-history-page-0001.json"),
  ),
  one(
    sonyBankWalletHistory,
    "wallet",
    meta("sony-bank", "wallet-history-202609", { mime: "text/html; charset=UTF-8" }),
    read("sony-bank-parser-boundaries", "wallet-history-2026-09.html"),
  ),
  // The fixture row with a stated local fee (the shared fixture states none).
  one(
    sonyBankWalletHistory,
    "wallet-fee",
    meta("sony-bank", "wallet-history-202609", { mime: "text/html; charset=UTF-8" }),
    encode(
      new TextDecoder()
        .decode(read("sony-bank-parser-boundaries", "wallet-history-2026-09.html"))
        .replace("<td>JPY 1200</td><td>-</td>", "<td>JPY 1200</td><td>JPY 10</td>"),
    ),
  ),
  // The same row before the provider confirmed it (確定日 未確定).
  one(
    sonyBankWalletHistory,
    "wallet-pending",
    meta("sony-bank", "wallet-history-202609", { mime: "text/html; charset=UTF-8" }),
    encode(
      new TextDecoder()
        .decode(read("sony-bank-parser-boundaries", "wallet-history-2026-09.html"))
        .replace("<td>2026/09/02</td>", "<td>未確定</td>"),
    ),
  ),
  one(
    prestiaBankActivity,
    "foreign-savings",
    meta("prestia", "prestia-bank-activity-html", {
      artifactKey: "activity/24682468-USD.html",
      fetchUnitKey: "deposit-activity:24682468:USD",
      mime: "text/html",
    }),
    encode(
      renderPrestiaBankActivity({
        accountNumber: "24682468",
        currency: "USD",
        queries: [
          {
            from: "2026/03/13",
            to: "2026/09/07",
            totalRow: 2,
            totalPage: 1,
            rows: [
              ["2026/09/03", "合成入金 / SYNTHETIC", "", "10.00 USD", "1 USD につき 150.25 JPY"],
              ["2026/09/01", "合成手数料 / SYNTHETIC", "1.00 USD", "", "-"],
            ],
          },
        ],
      }),
    ),
  ),
  one(
    prestiaBankStatement,
    "foreign-savings",
    meta("prestia", "prestia-bank-statement-pdf", {
      artifactKey: "statement/2026-09.pdf",
      fetchUnitKey: "statement:2026-09",
      mime: "application/pdf",
    }),
    savingsStatement(
      { number: "24682468", currency: "USD" },
      [
        ["2026/09/01", "1.00", "", ["合成手数料"], "4.00"],
        ["2026/09/03", "", "10.00", ["合成入金", "SYNTHETIC"], "14.00"],
      ],
      ["2026/09/30", "14.00"],
    ),
  ),
  one(
    stGeorgeTransactions,
    "snapshot",
    meta("st-george", "account-snapshot", { artifactKey: "account-snapshot.json" }),
    encode(stGeorgeSnapshot),
  ),
  one(
    vPointHistoryPage,
    "page",
    meta("v-point", "history-page-0001"),
    read("v-point", "history-page-0001.json"),
  ),
  ...["usage", "charge", "declined", "balance-addition"].map((name) =>
    one(
      vPointPayNotificationEvent,
      name,
      meta("v-point-pay", "notification-event", { artifactKey: "normalized-event.json" }),
      read("v-point-pay-parser-boundaries", `${name}.json`),
    ),
  ),
  ...["web", "customized"].map((family) =>
    one(
      vpassStatementPage,
      family,
      meta("vpass", "statement-page", {
        artifactKey: "cards/card-001/months/202608/top-000.json",
        fetchUnitKey: "card-001",
        fetchedAt: "2026-08-30T00:00:00.000Z",
      }),
      read("vpass-parser-boundaries", `${family}.json`),
    ),
  ),
];

/**
 * The parsers outside the registry that have no coverage-contract case, run on
 * the fixtures their own tests use. With the contract cases, every parser of
 * `NOT_IN_REGISTRY` is run at least once.
 */
const MF_EVIDENCE = { fetchUnitKey: null, statementState: null, period: null, mime: "text/html" };
const sbiVcDocumentBytes = encode("%PDF-1.7\nSynthetic private report\n%%EOF\n");
const sbiVcDocumentHash = createHash("sha256").update(sbiVcDocumentBytes).digest("hex");
const sbiVcReportBytes = monthlyReportPdf();
const sbiVcReportHash = createHash("sha256").update(sbiVcReportBytes).digest("hex");
const OUTSIDE_CASES: Case[] = [
  one(
    myJcbDocuments,
    "original-credit-export",
    meta("myjcb", "credit-pdf", {
      mime: "application/pdf",
      artifactKey: "synthetic/credit-document-2098-01.pdf",
      period: "2098-01",
      statementState: "confirmed",
      fetchUnitKey: "synthetic:document:credit:2098-01:pdf",
    }),
    creditExportBytes("pdf"),
  ),
  one(
    sbiDocuments,
    "delivered-report-evidence",
    sbiDocumentFixture().meta,
    sbiDocumentFixture().bytes,
  ),
  one(
    sbiVcDocuments,
    "monthly-report-evidence",
    meta("sbi-vc-trade", "monthly-report-pdf", {
      mime: "application/pdf",
      artifactKey: `monthly-report-20260930-${sbiVcDocumentHash}.pdf`,
      fetchUnitKey: "monthly-report-20260930",
      sha256: sbiVcDocumentHash,
      fetchedAt: "2026-11-10T00:00:00Z",
    }),
    sbiVcDocumentBytes,
  ),
  one(
    sbiVcMonthEndValuations,
    "monthly-report-values",
    meta("sbi-vc-trade", "monthly-report-pdf", {
      mime: "application/pdf",
      artifactKey: `monthly-report-20260930-${sbiVcReportHash}.pdf`,
      fetchUnitKey: "monthly-report-20260930",
      sha256: sbiVcReportHash,
      fetchedAt: "2026-11-10T00:00:00Z",
    }),
    sbiVcReportBytes,
  ),
  one(
    smbcForeignOrdinaryBalance,
    "foreign-balance",
    meta("smbc-bank", "foreign-ordinary-aud-balance", {
      artifactKey: "foreign-ordinary-aud/balance.json",
      fetchUnitKey: "foreign-ordinary-aud-balance",
    }),
    encode(smbcForeignBalance()),
  ),
  one(
    smbcForeignOrdinaryHistory,
    "foreign-empty-history",
    meta("smbc-bank", "foreign-ordinary-aud-history", {
      artifactKey: "foreign-ordinary-aud/history/20990101-20990131.json",
      fetchUnitKey: "foreign-ordinary-aud-history",
    }),
    encode(smbcForeignHistory()),
  ),
  one(
    vpassCreditSnapshot,
    "reported-credit",
    meta("vpass", "credit-snapshot", {
      artifactKey: "credit/authori.json",
      fetchUnitKey: "card-001",
    }),
    encode(JSON.stringify(vpassAuthori())),
  ),
  one(
    vpassBenefitProgress,
    "benefit-progress",
    meta("vpass", "benefit-progress", {
      artifactKey: "credit/benefit.json",
      fetchUnitKey: "card-001",
    }),
    encode(JSON.stringify(benefitCapture())),
  ),
  one(
    myJcbDebitOtherStatement,
    "other-empty",
    meta("myjcb", "debit-other-detail", {
      artifactKey: "connection-a/debit-other-detail-01.html",
      mime: "text/html",
    }),
    encode(
      '<div class="header"><h1 class="logo"><span>MyJCB</span></h1></div><div class="main"><div class="main-header"><h1 class="heading01-01">選択された月のご請求はございません。</h1></div></div>',
    ),
  ),
  one(
    sbiAccountAssetsHistory,
    "account-assets-history",
    meta("sbi-securities", "account-assets-history"),
    read("sbi-parser-boundaries", "account-assets-history.json"),
  ),
  one(
    sbiShinseiMonthlyReport,
    "monthly-report",
    meta("sbi-shinsei-bank", "monthly-report-pdf", {
      mime: "application/pdf",
      artifactKey: `monthly-report-2099-01-${"a".repeat(64)}.pdf`,
      fetchUnitKey: "monthly-report-2099-01",
      sha256: "a".repeat(64),
    }),
    encode("%PDF-1.7\nsynthetic\n%%EOF"),
  ),
  one(
    sonyBankDocumentMetadata,
    "pdf-envelope",
    meta("sony-bank", "delivered-document-pdf", {
      artifactKey: "delivered-document-0001.pdf",
      fetchUnitKey: "delivered-document-0001",
      mime: "application/pdf",
    }),
    encode("%PDF-synthetic"),
  ),
  one(
    myJcbJPointBalance,
    "jpoint-balance",
    meta("myjcb", "jpoint-balance", {
      artifactKey: "synthetic-a/jpoint-balance.json",
      fetchUnitKey: "synthetic-a:j-point",
    }),
    read("myjcb-jpoint", "jpoint-balance.json"),
  ),
  one(
    mizuhoAccountList,
    "account-list",
    meta("mizuho-bank", "mizuho-account-list-html", {
      artifactKey: "account-list.html",
      fetchUnitKey: "account-list",
      mime: "text/html",
    }),
    encode(mizuhoAccountHtml()),
  ),
  one(moneyForwardLinkStatus, "accounts-index-link-status", linkStatusMeta, encode(linkStatusPage)),
  one(cardUseNotice, "card-use-notice", cardUseNoticeMeta, encode(offeredNotice())),
  one(
    moneyForwardEvidenceOnly,
    "accounts-index",
    meta("moneyforward-me", "accounts-index", { artifactKey: "accounts.html", ...MF_EVIDENCE }),
    read("moneyforward", "accounts.html"),
  ),
  one(
    moneyForwardEvidenceOnly,
    "account-detail",
    meta("moneyforward-me", "account-detail", {
      artifactKey: "account-detail-01.html",
      ...MF_EVIDENCE,
      fetchUnitKey: `moneyforward-account-v1-${"a".repeat(64)}`,
    }),
    read("moneyforward", "account-detail-01.html"),
  ),
  one(
    myJcbEvidenceOnly,
    "credit-menu",
    meta("myjcb", "credit-menu", {
      artifactKey: "connection-a/credit-menu.html",
      mime: "text/html; charset=utf-8",
      statementState: null,
      period: null,
    }),
    read(...MYJCB_RUN, "credit-menu.html"),
  ),
  one(
    myJcbEvidenceOnly,
    "discovery",
    meta("myjcb", "discovery", {
      artifactKey: "connection-a/discovery.json",
      statementState: null,
      period: null,
    }),
    read(...MYJCB_RUN, "discovery.json"),
  ),
  one(
    myJcbPastMonthBalances,
    "credit-past-months",
    meta("myjcb", "credit-past-months", {
      artifactKey: "connection-a/credit-past-months.json",
      statementState: null,
      period: null,
    }),
    read(...MYJCB_RUN, "credit-past-months.json"),
  ),
  ...(
    [
      ["00", "unconfirmed"],
      ["02", "confirmed"],
    ] as const
  ).map(([detailMonth, statementState]) =>
    one(
      myJcbCreditStatement,
      `credit-detail-${detailMonth}`,
      meta("myjcb", "credit-detail", {
        artifactKey: `connection-a/credit-detail-${detailMonth}.html`,
        statementState,
        period: myJcbLedger(detailMonth).period,
        mime: "text/html; charset=utf-8",
      }),
      read(...MYJCB_RUN, `credit-detail-${detailMonth}.html`),
    ),
  ),
  one(myJcbSkipPaymentSchedule, "skip-payment", skipMeta(), encode(skipPage())),
  one(
    sbiShinseiBalanceSummaryAndStage,
    "balance-summary-and-stage",
    meta("sbi-shinsei-bank", "balance-summary-and-stage"),
    read("sbi-shinsei-parser-boundaries", "balance-summary-and-stage.json"),
  ),
  one(
    vPointBalanceInfo,
    "balance-info",
    meta("v-point", "balance-info"),
    read("v-point", "balance-info.json"),
  ),
  one(
    vPointSmfgPoint,
    "smfg-point",
    meta("v-point", "smfg-point"),
    read("v-point", "smfg-point.json"),
  ),
];

/**
 * Where a row states each provider link field, as a path into `extra`. The
 * test proves the field is on at least one fixture row of the parser.
 */
const LINK_FIELDS: Record<
  string,
  Partial<Record<ProviderLinkCode, readonly (readonly string[])[]>>
> = {
  "global-pass/global-pass-activity": {
    settlement_amount: [
      ["expandedFields", "Funded Currency and Amount"],
      ["expandedFields", "Local Currency and Amount"],
      ["compactFields", "Funded Currency and Amount"],
      ["compactFields", "Local Currency and Amount"],
    ],
    commission_stated: [
      ["expandedFields", "Transaction Fee"],
      ["expandedFields", "ATM Fee"],
      ["expandedFields", "FX Fee"],
    ],
    exchange_rate_stated: [["expandedFields", "Applicable Rate"]],
  },
  "paypay/paypay-csv": {
    settlement_amount: [["overseas", "amount"]],
    exchange_rate_stated: [["overseas", "conversionRateJpy"]],
  },
  "sbi-securities/sbi-domestic-trade-records": { value_date: [["valueDate"]] },
  "sbi-securities/sbi-foreign-cash-history": { value_date: [["valueDate"]] },
  "sbi-securities/sbi-foreign-trade-records": {
    value_date: [["_kogane", "valueDate"], ["valueDate"]],
    settlement_amount: [["settlementCurrencyCode"]],
  },
  "sbi-vc-trade/sbi-vc-cashflows": { value_date: [["valueYmdDate"]] },
  "v-point/v-point-history-page": { value_date: [["date_reflect"], ["_kogane", "reflectedDate"]] },
  "smart-ex/smart-ex-points-history": { value_date: [["_kogane", "reflectedDate"]] },
  "d-point/d-point-history": { value_date: [["_kogane", "reflectedDate"]] },
  "mercari-family/mercari-sales-history": { commission_stated: [["_kogane", "salesFeeYen"]] },
  "sbi-vc-trade/sbi-vc-executions": {
    execution_sub_number: [["CExecutionIdSubNo"]],
    value_date: [["valueYmdDate"]],
    commission_stated: [
      ["commissionAmount"],
      ["commissionCurrency"],
      ["_kogane", "commission", "text"],
      ["_kogane", "commission", "currency"],
    ],
  },
  "prestia/prestia-bank-activity": { exchange_rate_stated: [["exchangeRate", "quote"]] },
  "sony-bank/sony-bank-history-csv": { exchange_rate_stated: [["為替レート"]] },
  "sony-bank/sony-bank-history-json": { exchange_rate_stated: [["applicationExchRt"]] },
  "vpass/vpass-statement-page": {
    settlement_amount: [["genchiKin"]],
    exchange_rate_stated: [["kanzanRate"]],
  },
  "sony-bank/sony-bank-wallet-history": {
    value_date: [["primary", "確定日"]],
    settlement_amount: [
      ["primary", "お取引通貨 金額"],
      ["supplement", "ご利用通貨 金額"],
    ],
    commission_stated: [
      ["primary", "現地手数料"],
      ["primary", "ATM手数料"],
      ["primary", "海外取引経費"],
      ["supplement", "現地手数料"],
    ],
    exchange_rate_stated: [["supplement", "換算レート"]],
  },
};

/**
 * Key names that look like a provider link field. Every such key on a fixture
 * row must be a declared link path of the entry or be listed in
 * `NOT_LINK_FIELDS`, so an entry that declares `none` is proven to state none.
 */
const LINK_LIKE =
  /rate|exch|fee|commission|tesu|kanzan|genchi|value_?(ymd)?_?date|subno|settle|stl$|funded|local currency|overseas|date_reflect|shiharai|手数料|レート|為替|換算|確定日|受渡|経費|ご利用通貨|お取引通貨/iu;
/** Case-sensitive: a provider `…Rt` (rate) suffix, not every word ending in "rt". */
const RATE_SUFFIX = /[a-z]Rt$/u;
const NOT_LINK_FIELDS: Record<string, readonly string[]> = {
  // The statutory tax percentage describes this sale. It identifies no currency conversion.
  "mercari-family/mercari-sales-history": ["_kogane.taxRate"],
  // A valuation percentage of a holding.
  "sbi-securities/sbi-domestic-cash-positions": ["profitLossRateText"],
  // Settled profit and loss of a position, not the trade's cash or fee.
  "sbi-vc-trade/sbi-vc-executions": ["settlePl"],
  // The parser's own disposition code: a notification does not settle.
  "v-point-pay/v-point-pay-notification-event": ["_kogane.settlementDisposition"],
  // Web rows: a payment-pattern flag. Customized rows: a conversion date, a
  // per-row payment date and total that are empty on every fixture row, and
  // `tesuWariKin`, equal to the magnitude of the usage amount on every fixture
  // row, the refund row included (see the registry entry).
  "vpass/vpass-statement-page": [
    "shiharaiPatternFlag",
    "kanzanDate",
    "shiharaiDate",
    "shiharaiTotal",
    "tesuWariKin",
  ],
};
function keyPaths(value: unknown, prefix: readonly string[] = []): string[][] {
  const object = record(value);
  if (object === undefined) return [];
  return Object.entries(object).flatMap(([name, item]) => [
    [...prefix, name],
    ...keyPaths(item, [...prefix, name]),
  ]);
}

/** A link field counts as stated only with a value: not absent, empty or a dash. */
const stated = (value: unknown): boolean =>
  (typeof value === "string" && !/^\s*-?\s*$/u.test(value)) ||
  (typeof value === "number" && Number.isFinite(value));
/**
 * Closed status values the parser can emit that no shared fixture shows,
 * each read off the parser source: `key: value`.
 */
const STATUS_WITHOUT_FIXTURE: string[] = [];

const RECORDED_KEYS = ["identityOrigin", "externalIdOrigin"] as const;
/**
 * The stage A rule (services/processor/src/reconciliation-job.ts `originOf`):
 * it reads only `$._kogane.identityOrigin`.
 */
const stageAReads = (kogane: Record<string, unknown>): StageAOriginReading => {
  const text = kogane["identityOrigin"];
  if (typeof text !== "string") return "unknown";
  return text.includes("fingerprint") || text.includes("occurrence") ? "fingerprint" : "provider";
};
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const at = (extra: Record<string, unknown>, path: readonly string[]): unknown =>
  path.reduce<unknown>((value, step) => record(value)?.[step], extra);
/**
 * Registry entries whose parser refuses every row-bearing input today, so no
 * fixture row can prove them. The entry still describes the rows earlier
 * releases stored. Each parser must emit no row for any contract case and
 * refuse the named row-bearing case.
 *
 * - `sbi-vc-position-summary` 0.3.0 refuses a non-empty summary (issue 1601).
 */
const ROWLESS_ENTRIES: Readonly<Record<string, string>> = {
  "sbi-vc-trade/sbi-vc-position-summary": "complete-rows",
};

const key = (entry: Pick<TransactionFamilyEntry, "sourceId" | "parserName">) =>
  `${entry.sourceId}/${entry.parserName}`;

type Row = Extract<Observation, { kind: "transaction" | "position" }>;
function rowsOf(parse: Case): Row[] {
  return parse.parser
    .parse(parse.bytes, parse.meta)
    .observations.filter(
      (row): row is Row => row.kind === "transaction" || row.kind === "position",
    );
}

describe("transaction-family registry against PARSERS", () => {
  test("every transaction/position parser has exactly one entry, and no entry is extra", () => {
    const names = PARSERS.map((parser) => parser.name);
    expect(new Set(names).size).toBe(names.length);
    const registered = TRANSACTION_FAMILY_REGISTRY.map((entry) => entry.parserName);
    expect(new Set(registered).size).toBe(registered.length);
    expect(registered.filter((name) => NOT_IN_REGISTRY.includes(name))).toEqual([]);
    expect([...registered, ...NOT_IN_REGISTRY].sort()).toEqual([...names].sort());
    for (const entry of TRANSACTION_FAMILY_REGISTRY) {
      const cases = CASES.filter((parse) => parse.parser.name === entry.parserName);
      expect(cases.length).toBeGreaterThan(0);
      for (const parse of cases) {
        // The entry's source is the one the parser accepts the fixture under
        // (St George's balance parser reads the same snapshot artifact).
        expect(parse.meta.sourceId).toBe(entry.sourceId);
        expect(PARSERS.filter((parser) => parser.accepts(parse.meta))).toContain(parse.parser);
      }
    }
  });

  test("parsers outside the registry emit no transaction or position rows", () => {
    const parsed = new Set<string>();
    const contract = CONTRACT_PARSERS.filter(({ parser }) =>
      NOT_IN_REGISTRY.includes(parser.name),
    ).flatMap(({ parser, cases }) =>
      cases.map(({ name, artifact, bytes }) => ({
        ...one(parser, name, artifact, bytes),
        contract: true as const,
      })),
    );
    for (const parse of [...OUTSIDE_CASES, ...contract]) {
      expect(NOT_IN_REGISTRY).toContain(parse.parser.name);
      expect(PARSERS.filter((parser) => parser.accepts(parse.meta))).toContain(parse.parser);
      let rows: Row[];
      try {
        rows = rowsOf(parse);
      } catch (error) {
        // A coverage-contract case may be a refusal by design; a fixture case may not.
        if ((parse as Case).contract) continue;
        throw error;
      }
      expect({ parser: parse.parser.name, rows }).toEqual({ parser: parse.parser.name, rows: [] });
      parsed.add(parse.parser.name);
    }
    // Every excluded parser was exercised at least once.
    expect([...parsed].sort()).toEqual([...NOT_IN_REGISTRY].sort());
  });

  test("the fixture rows record what each entry states", () => {
    const seenLinks = new Map<string, Set<ProviderLinkCode>>();
    const rowsByEntry = new Map<string, number>();
    const unexplained = new Set<string>();
    const seenStatuses = new Set<string>();
    let rowsChecked = 0;
    for (const parse of CASES) {
      const entry = transactionFamilyEntry(parse.meta.sourceId, parse.parser.name);
      if (entry === null) throw new Error(`${parse.parser.name}: no registry entry`);
      const label = `${key(entry)} ${parse.name}`;
      let rows: Row[];
      try {
        rows = rowsOf(parse);
      } catch (error) {
        if (parse.contract) continue;
        throw error;
      }
      if (rows.length === 0 && parse.contract) continue;
      expect({ label, rows: rows.length > 0 }).toEqual({ label, rows: true });
      for (const row of rows) {
        expect({ label, kind: entry.observationKinds.includes(row.kind) }).toEqual({
          label,
          kind: true,
        });
        const kogane = record(row.extra["_kogane"]) ?? {};
        // The identity origin: which key, and how stage A reads it, never its text.
        const recorded = RECORDED_KEYS.filter((name) => Object.hasOwn(kogane, name));
        expect({ label, recorded }).toEqual({
          label,
          recorded: entry.identity.originKey === null ? [] : [entry.identity.originKey],
        });
        if (entry.identity.originKey !== null)
          expect(typeof kogane[entry.identity.originKey]).toBe("string");
        expect({ label, reads: stageAReads(kogane) }).toEqual({
          label,
          reads: entry.identity.stageAReads,
        });
        // The external id: present exactly when the entry names a basis.
        const externalId = row.kind === "transaction" ? row.externalId : undefined;
        expect({ label, id: typeof externalId === "string" && externalId.length > 0 }).toEqual({
          label,
          id: entry.identity.externalId !== "none",
        });
        if (entry.identity.externalId === "provider_id_tuple")
          expect(at(row.extra, ["_kogane", "externalIdComponents"])).toHaveLength(2);
        // The status vocabulary.
        const status = row.kind === "transaction" ? row.status : undefined;
        if (entry.statuses.kind === "absent")
          expect({ label, status }).toEqual({ label, status: undefined });
        else if (entry.statuses.kind === "closed")
          expect(entry.statuses.values).toContain(status as string);
        else expect(typeof status === "string" && status.length > 0).toBe(true);
        if (typeof status === "string") seenStatuses.add(`${key(entry)}: ${status}`);
        // No link-like field outside the declared links and the listed non-links.
        const declared = Object.values(LINK_FIELDS[key(entry)] ?? {}).flatMap((paths) =>
          paths!.map((path) => path.join(".")),
        );
        for (const path of keyPaths(row.extra)) {
          const name = path.join(".");
          if (
            (LINK_LIKE.test(path.at(-1)!) || RATE_SUFFIX.test(path.at(-1)!)) &&
            !declared.some((link) => link === name || link.startsWith(`${name}.`)) &&
            !(NOT_LINK_FIELDS[key(entry)] ?? []).includes(name)
          )
            unexplained.add(`${key(entry)}: ${name}`);
        }
        // Provider link fields stated, with a value, on the row.
        for (const [code, paths] of Object.entries(LINK_FIELDS[key(entry)] ?? {}))
          if (paths!.some((path) => stated(at(row.extra, path)))) {
            const seen = seenLinks.get(key(entry)) ?? new Set<ProviderLinkCode>();
            seen.add(code as ProviderLinkCode);
            seenLinks.set(key(entry), seen);
          }
        rowsByEntry.set(key(entry), (rowsByEntry.get(key(entry)) ?? 0) + 1);
        rowsChecked += 1;
      }
    }
    expect(rowsChecked).toBeGreaterThanOrEqual(50);
    expect([...unexplained]).toEqual([]);
    // Every entry was proven on at least one row of its own parser, except a
    // rowless entry, which must have no row and refuse its row-bearing case.
    expect(
      TRANSACTION_FAMILY_REGISTRY.map(key).filter(
        (name) => !rowsByEntry.has(name) && !Object.hasOwn(ROWLESS_ENTRIES, name),
      ),
    ).toEqual([]);
    for (const [name, refusedCase] of Object.entries(ROWLESS_ENTRIES)) {
      expect(rowsByEntry.has(name), name).toBe(false);
      const refused = CASES.filter(
        (parse) =>
          key({ sourceId: parse.meta.sourceId, parserName: parse.parser.name }) === name &&
          parse.name === refusedCase,
      );
      expect(refused, name).toHaveLength(1);
      expect(() => rowsOf(refused[0]!), name).toThrow();
    }
    // Every declared closed status value is seen on a fixture row, or listed
    // as declared from the parser's closed vocabulary without a fixture.
    const declaredStatuses = TRANSACTION_FAMILY_REGISTRY.flatMap((entry) =>
      entry.statuses.kind === "closed"
        ? entry.statuses.values.map((value) => `${key(entry)}: ${value}`)
        : [],
    );
    expect(declaredStatuses.filter((status) => !seenStatuses.has(status))).toEqual(
      STATUS_WITHOUT_FIXTURE,
    );
    for (const entry of TRANSACTION_FAMILY_REGISTRY) {
      const declaredLinks = entry.providerLinks.filter((code) => code !== "none");
      expect({
        entry: key(entry),
        links: Object.keys(LINK_FIELDS[key(entry)] ?? {}).sort(),
      }).toEqual({
        entry: key(entry),
        links: [...declaredLinks].sort(),
      });
      expect({ entry: key(entry), seen: [...(seenLinks.get(key(entry)) ?? [])].sort() }).toEqual({
        entry: key(entry),
        seen: [...declaredLinks].sort(),
      });
    }
  });
});
