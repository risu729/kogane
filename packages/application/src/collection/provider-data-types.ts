// `provider-data-types-v1` (ADR 0087): per CORE source with a collector, the
// data types the provider offers for the account kinds the source collects,
// and whether each is collected. It describes the provider, from the source
// research (docs/sources/*.md) and the per-source issues (#441–#454 under
// #440), not the owner's holdings: a type is listed because the provider
// offers it, whether or not the owner has any.
//
// `collected` names the registered parsers that publish it; `partial` names
// them and the issue that tracks the rest; `not_collected` names the issue.
// `test/provider-data-types.test.ts` checks that every name is a registered
// parser, that every registered parser that publishes something is named, and
// that no parser is named under two sources; which source a parser belongs to
// is this table's word, checked by review. A provider semantic nobody
// has observed is not listed (ADR 0004); a correction is a pull request that
// changes this table. Changing the vocabulary or a status's meaning also needs
// a new version (ADR 0087).
import {
  PROVIDER_DATA_TYPES_VERSION,
  type ProviderDataTypeEntry,
} from "../../../observation-shared/src/collection-quality-contract.ts";

export { PROVIDER_DATA_TYPES_VERSION };

const collected = (
  type: ProviderDataTypeEntry["type"],
  parsers: string[],
): ProviderDataTypeEntry => ({ type, status: "collected", parsers, issue: null });
const partial = (
  type: ProviderDataTypeEntry["type"],
  parsers: string[],
  issue: number,
): ProviderDataTypeEntry => ({ type, status: "partial", parsers, issue });
const missing = (type: ProviderDataTypeEntry["type"], issue: number): ProviderDataTypeEntry => ({
  type,
  status: "not_collected",
  parsers: [],
  issue,
});

/**
 * The backlog issue for a source whose own issue was closed without the work
 * (SBI Shinsei's #447, closed 2026-10-10 with no comment while period
 * history, the electronic reports and product details are still not
 * collected; docs/sources/sbi-shinsei-bank.md and #447's body).
 */

/** CORE source id → its provider-offered data types, in `PROVIDER_DATA_TYPES` order. */
export const PROVIDER_DATA_TYPE_CATALOGUE: Readonly<
  Record<string, readonly ProviderDataTypeEntry[]>
> = {
  // Mails about uses of cards that `vpass` and `myjcb` collect. SMBC Card's
  // return notice has another subject and is not read (ADR 0159).
  "card-use-notice": [partial("card_usage", ["card-use-notice"], 1979)],
  // EPOS Net only exposes the selected usage months and the visible first
  // points/history pages. There is no proof of an exhaustive transaction feed.
  epos: [
    partial("card_usage", ["epos-monthly-usage"], 480),
    partial("card_statement", ["epos-payments", "epos-payment-history"], 480),
    partial("reward_balance", ["epos-points", "epos-prepaid-balance"], 480),
    partial("reward_activity", ["epos-points"], 480),
    missing("reward_expiry", 480),
  ],
  // The Recruit ID balance page: the common points and the five site-limited
  // balances. The page dates the common points and each site's earliest expiry
  // but not how many points expire then; scheduled additions and the history are
  // on other pages (docs/sources/recruit-point.md).
  "recruit-point": [
    collected("reward_balance", ["recruit-point-balances"]),
    missing("reward_activity", 461),
    partial("reward_expiry", ["recruit-point-balances"], 461),
  ],
  // The PontaWeb passbook: one balance and the day it is valid through. The
  // history does not mark which rows are Ponta's (docs/sources/ponta.md).
  ponta: [
    collected("reward_balance", ["ponta-balance"]),
    missing("reward_activity", 501),
    partial("reward_expiry", ["ponta-balance"], 501),
  ],
  // One online membership's displayed total and its through-day. The history
  // page is opened only to notice activity; its rows were never observed.
  yodobashi: [
    collected("reward_balance", ["yodobashi-balance"]),
    missing("reward_activity", 508),
    collected("reward_expiry", ["yodobashi-balance"]),
  ],
  // PRESTIA GLOBAL PASS (Visa debit): 15 months of shopping and ATM activity
  // (docs/sources/prestia.md "GLOBAL PASS activity").
  "global-pass": [collected("card_usage", ["global-pass-activity"])],
  // JAL Mileage Bank: the valid miles and the 13 months of activity on the
  // mileage detail page. Whether any mile expires is kept beside the balance,
  // but no dated mile was ever seen (docs/sources/jal.md, ADR 0151 and 0156).
  jal: [
    collected("reward_balance", ["jal-mileage-bank-miles-balance"]),
    collected("reward_activity", ["jal-mileage-bank-miles-activity"]),
    missing("reward_expiry", 497),
  ],
  // みずほダイレクト: accounts, balances and the ordinary-account history the bank
  // offers; term/foreign/global-account contracts and みずほポイント are not
  // collected (docs/sources/mizuho-bank.md, #441). The recent-statement CSV
  // and PDF are kept unchanged as evidence but, by the owner's decision, not
  // parsed, so `document` names no parser (ADR 0136).
  "mizuho-bank": [
    collected("balance", ["mizuho-account-list"]),
    collected("cash_movement", ["mizuho-ordinary-history"]),
    // 2026-11-09: registered account lists show no held deposit products; see source notes.
    missing("term_deposit", 1241),
    missing("document", 441),
    // 2026-11-09: documented app entry; no browser route observed (source notes).
    missing("reward_balance", 1252),
    missing("reward_activity", 1252),
    missing("reward_expiry", 1252),
  ],
  // Mobile Suica: SF balance and the retained 26-week history via verified
  // inclusive date searches (docs/sources/mobile-suica.md, ADR 0104).
  "mobile-suica": [
    collected("balance", ["mobile-suica-sf-history"]),
    collected("cash_movement", ["mobile-suica-sf-history"]),
  ],
  // Money Forward ME (aggregator): monthly transactions of the current and 11
  // past months and the stored detail-page balances, holdings and points
  // (#1240) are parsed. Native product balances, gated card debt and
  // securities remain unavailable; the source tracker #452 holds them.
  "moneyforward-me": [
    partial("balance", ["moneyforward-detail-balances"], 452),
    partial("cash_movement", ["moneyforward-monthly-transactions"], 452),
    partial("position", ["moneyforward-detail-balances"], 452),
    partial("reward_balance", ["moneyforward-detail-balances"], 452),
  ],
  // My Digital Connect: the two current bills, domestic usage (one payment, or
  // no stated count) before and after its bill is confirmed, and the
  // exchangeable points. The breakdown by payment method, the PDF and CSV files
  // and the point pages are not read (docs/sources/mufg-card.md, ADR 0148).
  "mufg-card": [
    partial("card_usage", ["mufg-card-confirmed-usage", "mufg-card-unconfirmed-usage"], 458),
    partial("card_statement", ["mufg-card-billing-overview"], 458),
    missing("document", 458),
    partial("reward_balance", ["mufg-card-billing-overview"], 458),
    missing("reward_activity", 458),
    missing("reward_expiry", 458),
  ],
  // MyJCB: credit statements and their ledger, J-POINT balance with its
  // nearest expiry, and observed debit ordinary/difference statements; the
  // bonus-payment schedule (stored, not parsed) and unsupported debit routes
  // and statuses remain unsupported. The PDF, CSV and OFX files are kept as
  // evidence; acquisition-month activity and expiry buckets are collected
  // (docs/sources/myjcb.md, #444).
  myjcb: [
    partial("card_usage", ["myjcb-credit-ledger", "myjcb-debit-ledger"], 444),
    partial(
      "card_statement",
      [
        "myjcb-credit-statement-total",
        "myjcb-credit-past-month-balances",
        "myjcb-skip-payment-schedule",
        "myjcb-debit-ledger",
        "myjcb-debit-other-statement",
      ],
      444,
    ),
    // Observed credit CSV/PDF/OFX and debit CSV/PDF originals are retained as
    // evidence only (ADR 0107, ADR 0101's 2026-12-10 amendment). The run of
    // 2026-12-24 kept every credit file the site offered.
    collected("document", ["myjcb-statement-document-metadata"]),
    collected("reward_balance", ["myjcb-jpoint-balance", "myjcb-jpoint-history"]),
    collected("reward_activity", ["myjcb-jpoint-history"]),
    collected("reward_expiry", ["myjcb-jpoint-balance", "myjcb-jpoint-history"]),
  ],
  // PRESTIA bank: account summary (native balances, term principal) and the
  // last 180 days of yen and foreign savings activity; product details are not
  // collected (docs/sources/prestia.md, #454). The statement PDFs add the
  // savings activity before those 180 days (ADR 0042 amendment 2026-12-24);
  // no parser publishes a row for the documents, so `document` names none.
  prestia: [
    collected("balance", ["prestia-bank-balances"]),
    collected("cash_movement", ["prestia-bank-activity", "prestia-bank-statement"]),
    partial("term_deposit", ["prestia-bank-balances", "prestia-bank-statement"], 454),
    missing("document", 454),
  ],
  // SBI証券: domestic and US positions and trades, retained yen and observed
  // USD cash statements, My Assets current/weekly valuations, observed stock
  // income and domestic gains, and the current delivered-document mailbox; other
  // products remain incomplete
  // (docs/sources/sbi-securities.md, #446).
  "sbi-securities": [
    partial("position", ["sbi-domestic-cash-positions", "sbi-foreign-cash-positions"], 1237),
    collected("execution", ["sbi-domestic-trade-records", "sbi-foreign-trade-records"]),
    // Scheduled runs publish every retained yen page and the USD statement
    // with complete coverage (#1226), every USD page since 2026-11-28. Positive
    // yen transfer controls and non-USD statements are unobserved, so this
    // stays partial under #446.
    partial(
      "settlement_cash",
      ["sbi-foreign-cash-balances", "sbi-yen-detail-history", "sbi-foreign-cash-history"],
      446,
    ),
    partial("income", ["sbi-income-payments"], 1236),
    // The weekly My資産 history is whole in production: the 2026-12-09 21:00 UTC
    // run published every week the provider returns (48 points per metric up
    // to the latest Saturday, none missing, none twice; #1238). Realised gains
    // remain incomplete under #1236, so the type stays partial.
    partial(
      "valuation_history",
      ["sbi-account-assets-current", "sbi-account-assets-history", "sbi-realised-gains"],
      1236,
    ),
    // Scheduled runs archive the current e-delivery mailbox since 2026-12-02
    // (#1248, ADR 0108): recent rows daily, every row twice a month (ADR 0158).
    // The legacy archive for documents on or before 2022-04-22 is out of scope
    // (owner, 2026-12-04 15:26 UTC).
    // Multi-file, non-PDF, unknown-kind and multi-group details, never seen on
    // the current list, are refused per document and leave that unit partial,
    // and lists over 999 rows are refused; these are unobserved shapes, not
    // known gaps, so the entry is collected (ADR 0087, ADR 0004).
    collected("document", ["sbi-delivered-document-metadata"]),
  ],
  // SBI新生銀行: top accounts with recent activity, balance summary and the yen
  // deposit account, exchange rates; dated history and CSV, term and foreign
  // contracts are not collected; monthly PDFs have metadata-only coverage
  // (docs/sources/sbi-shinsei-bank.md; #447 was closed without them).
  // On 2026-11-09 the inspected account held no time or structured-deposit
  // contracts in the yen/FX holdings views (#1242). This catalogue describes
  // offered types, not live holdings, so term_deposit stays not_collected; two
  // usage checks watch for the first contract (usage-checks.ts).
  "sbi-shinsei-bank": [
    collected("balance", [
      "sbi-shinsei-top-balances-and-activity",
      "sbi-shinsei-balance-summary-and-stage",
      "sbi-shinsei-yen-deposit-account",
    ]),
    collected("cash_movement", [
      "sbi-shinsei-top-balances-and-activity",
      "sbi-shinsei-savings-activity",
    ]),
    missing("term_deposit", 1242),
    collected("document", ["sbi-shinsei-monthly-report-metadata"]),
    collected("fx_rate", ["sbi-shinsei-exchange-rate"]),
  ],
  // SBI VCトレード (a broker): crypto holdings and leverage positions,
  // executions under one filter, and the yen account (balances, margin,
  // deposits and withdrawals). The unfiltered recent/historical cash-flow
  // lists are captured as evidence only; crypto transfer and staking/lending
  // row semantics remain unobserved (#1227). The balance-history screen's
  // dated quantities are already held in those lists (checked 2026-12-09) and
  // in the daily cash-balance snapshots; the provider's own valuation history
  // is one point a month, read from the monthly PDFs. Crypto transfers and
  // rewards remain uncollected. The PDFs' other sections, P&L ZIPs and annual
  // PDFs are archived as evidence only; no annual PDF has been offered yet, and
  // the gateway returns daily PDFs damaged (#1249).
  "sbi-vc-trade": [
    collected("position", ["sbi-vc-cash-balances", "sbi-vc-position-summary"]),
    partial("execution", ["sbi-vc-executions"], 1228),
    collected("settlement_cash", [
      "sbi-vc-cash-balances",
      "sbi-vc-account-margin",
      "sbi-vc-cashflows",
    ]),
    missing("asset_transfer", 1227),
    missing("income", 1227),
    partial("valuation_history", ["sbi-vc-month-end-valuations"], 1249),
    partial("document", ["sbi-vc-document-metadata"], 1249),
  ],
  // Smart EX: the purchases, cancellations and refund fees of the 15 months the
  // usage history offers, the EX point balance by last valid day and the earned
  // and expired points of the last 12 months. No month with used points was
  // seen, and no receipt is issued (docs/sources/smart-ex.md).
  "smart-ex": [
    collected("cash_movement", ["smart-ex-usage-history"]),
    missing("document", 460),
    collected("reward_balance", ["smart-ex-points-balance"]),
    partial("reward_activity", ["smart-ex-points-history"], 460),
    collected("reward_expiry", ["smart-ex-points-balance"]),
  ],
  // SMBC Direct: yen ordinary deposits plus the observed AUD balance and
  // explicit-empty retained history. Nonempty AUD history is unreviewed;
  // term and installment deposits remain uncollected (docs/sources/smbc-bank.md).
  "smbc-bank": [
    partial("balance", ["smbc-direct-balance", "smbc-foreign-ordinary-balance"], 442),
    partial("cash_movement", ["smbc-direct-transactions", "smbc-foreign-ordinary-history"], 1245),
    missing("term_deposit", 442),
  ],
  // Sony: ordinary retained history, WALLET and the provider's annual realised
  // FX/after-tax-interest summaries, and every delivered foreign-deposit PDF.
  // Fund documents need a fund account, which is not open.
  // The inspected account's yen time and FX-linked lists (2026-11-09) and its
  // foreign time and foreign installment lists (2026-12-09) were empty (#1243;
  // docs/sources/sony-bank.md). This catalogue describes offered types, not
  // live holdings, so term_deposit stays not_collected.
  "sony-bank": [
    collected("balance", ["sony-bank-gross-balance"]),
    collected("cash_movement", ["sony-bank-history-json", "sony-bank-history-csv"]),
    collected("card_usage", ["sony-bank-wallet-history"]),
    collected("valuation_history", ["sony-bank-realised-gains"]),
    missing("term_deposit", 1243),
    collected("document", ["sony-bank-document-metadata"]),
  ],
  // St.George: account balances and the seven years of posted history the bank
  // keeps; pending rows, term deposits and other account kinds are not collected
  // (docs/sources/st-george.md, #450). The eStatement PDFs are kept unchanged but
  // not parsed, so `document` names no parser (#1254, as in ADR 0136). The
  // portfolio of 2026-12-25 held no term deposit (#1244). This catalogue
  // describes offered types, not live holdings, so term_deposit stays
  // not_collected; a usage check watches for the first account of another kind
  // (usage-checks.ts).
  "st-george": [
    collected("balance", ["st-george-balances"]),
    collected("cash_movement", ["st-george-transactions"]),
    missing("term_deposit", 1244),
    missing("document", 1254),
  ],
  // ドコモSMTBネット銀行: the yen ordinary deposit of the main account and the 13
  // months its statement page offers (ADR 0161). Other deposits and loans are
  // not read, and the points are stored without a parser. Usage checks watch
  // the pages for all of them and for debit card rows
  // (docs/sources/sumishin-sbi-bank.md).
  "sumishin-sbi-bank": [
    partial("balance", ["sumishin-sbi-bank-balance"], 456),
    collected("cash_movement", ["sumishin-sbi-bank-activity"]),
    missing("card_usage", 456),
    missing("term_deposit", 456),
    missing("reward_balance", 456),
    missing("reward_activity", 456),
    missing("reward_expiry", 456),
  ],
  // V Point: balances by kind with expiry, and history pages
  // (docs/sources/v-point.md §4).
  "v-point": [
    collected("reward_balance", ["v-point-balance-info", "v-point-smfg-point"]),
    collected("reward_activity", ["v-point-history-page"]),
    collected("reward_expiry", ["v-point-balance-info"]),
  ],
  // V Point Pay: usage notification e-mails only, with the balance after an
  // event when the e-mail states one; the wallet balance page, charges and the
  // full history are not collected (docs/sources/v-point-pay.md, #453).
  "v-point-pay": [
    partial("balance", ["v-point-pay-notification-event"], 453),
    partial("cash_movement", ["v-point-pay-notification-event"], 453),
  ],
  // Vpass: card statement pages (purchases and statement amounts)
  // (docs/collection.md "Vpass", #445).
  vpass: [
    partial("balance", ["vpass-credit-snapshot", "vpass-benefit-progress"], 1256),
    collected("card_usage", ["vpass-statement-page"]),
    collected("card_statement", ["vpass-statement-page"]),
  ],
  // WESTER Points: the member inquiry's total, basic points by through-day, the
  // zero limited subtotal and the 13 months of history (ADR 0163). A positive
  // limited subtotal and its own dates are not read (docs/sources/wester.md §13).
  wester: [
    partial("reward_balance", ["wester-points-balance"], 498),
    collected("reward_activity", ["wester-points-history"]),
    partial("reward_expiry", ["wester-points-balance"], 498),
  ],
};

/** A source's catalogued data types, or null when the catalogue does not describe it. */
export function providerDataTypes(sourceId: string): ProviderDataTypeEntry[] | null {
  if (!Object.hasOwn(PROVIDER_DATA_TYPE_CATALOGUE, sourceId)) return null;
  return PROVIDER_DATA_TYPE_CATALOGUE[sourceId]!.map((entry) => ({
    ...entry,
    parsers: [...entry.parsers],
  }));
}
