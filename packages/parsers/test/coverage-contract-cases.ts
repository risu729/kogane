import { sonyBankRealisedGains } from "../src/parsers/sony-realised-gains.ts";
import { vpassBenefitProgress } from "../src/parsers/vpass-benefit.ts";
import { vpassCreditSnapshot } from "../src/parsers/vpass-credit.ts";
import {
  authori as creditAuthori,
  benefitCapture,
  revo as creditRevo,
} from "./fixtures/vpass-credit.ts";
// Synthetic inputs for the parser coverage contract (design review D01).
//
// Every case is built here from code, never from data/. The expected
// observations and warnings of each case were generated once from the parsers
// as they were before they emitted issues and coverage, and are stored in
// fixtures/coverage-contract/expected.json; coverage-contract.test.ts asserts
// that the converted parsers still produce exactly those observations and
// warning strings, and additionally the typed issues and coverage claims.
import {
  mufgCardOverview,
  mufgCardConfirmedUsage,
  mufgCardUnconfirmedUsage,
} from "../src/parsers/mufg-card.ts";
import { cardOverview, confirmedUsage, testCard, unconfirmedUsage } from "./mufg-card-fixture.ts";
import { readFileSync } from "node:fs";
import { myJcbJPointHistory } from "../src/parsers/myjcb-jpoint-history.ts";
import { syntheticJPointHistory } from "./myjcb-jpoint-history-fixture.ts";
import { dPointBalance, dPointHistory } from "../src/parsers/d-point.ts";
import { smartExPointsBalance, smartExPointsHistory } from "../src/parsers/smart-ex.ts";
import { smartExUsageHistory } from "../src/parsers/smart-ex-usage.ts";
import { dPointDetails, dPointMonth, dPointEmptyMonth } from "./d-point-fixture.ts";
import {
  smartExBalance,
  smartExBalanceWithoutLimited,
  smartExEmptyMonth,
  smartExEmptyUsage,
  smartExMonth,
  smartExUsage,
} from "./smart-ex-fixture.ts";
import {
  sumishinSbiBankActivity,
  sumishinSbiBankBalance,
} from "../src/parsers/sumishin-sbi-bank.ts";
import {
  sumishinSbiBalance,
  sumishinSbiEmptyMonth,
  sumishinSbiMonth,
} from "./sumishin-sbi-bank-fixture.ts";
import {
  eposMonthlyUsage,
  eposPayments,
  eposPaymentHistory,
  eposPoints,
  eposPrepaidBalance,
} from "../src/parsers/epos.ts";
import {
  eposUsage,
  eposEmpty,
  eposBills,
  eposPaid,
  eposReward,
  eposWallet,
} from "./epos-fixture.ts";
import { moneyForwardDetailBalances } from "../src/parsers/moneyforward-detail-balances.ts";
import { join } from "node:path";
import type { ArtifactMeta, Parser } from "../src/types.ts";
import { sbiAccountAssetsCurrent } from "../src/parsers/sbi-account-assets-current.ts";
import { sbiIncomePayments, sbiRealisedGains } from "../src/parsers/sbi-income-history.ts";
import { incomeBundle } from "./fixtures/sbi-income.ts";
import { sbiDomesticCashPositions } from "../src/parsers/sbi-domestic-cash-positions.ts";
import { sbiForeignCashBalances } from "../src/parsers/sbi-foreign-cash-balances.ts";
import { sbiForeignCashPositions } from "../src/parsers/sbi-foreign-cash-positions.ts";
import { sbiShinseiExchangeRate } from "../src/parsers/sbi-shinsei-exchange-rate.ts";
import { sbiShinseiTopBalancesAndActivity } from "../src/parsers/sbi-shinsei-top-balances-and-activity.ts";
import { sbiShinseiYenDepositAccount } from "../src/parsers/sbi-shinsei-yen-deposit-account.ts";
import { sbiVcAccountMargin } from "../src/parsers/sbi-vc-account-margin.ts";
import { sbiVcCashBalances } from "../src/parsers/sbi-vc-cash-balances.ts";
import { sbiVcPositionSummary } from "../src/parsers/sbi-vc-position-summary.ts";
import { smbcDirectBalance } from "../src/parsers/smbc-direct.ts";
import { smbcForeignOrdinaryBalance } from "../src/parsers/smbc-foreign-ordinary.ts";
import { smbcForeignBalance } from "./smbc-foreign-fixture.ts";
import { recruitPointBalances } from "../src/parsers/recruit-point.ts";
import { recruitBalancesFixture } from "./recruit-point-fixture.ts";
import { jmbMileageBalance } from "../src/parsers/jmb.ts";
import { jmbMileageActivity } from "../src/parsers/jmb-activity.ts";
import { jmbActivityMonth, jmbEmptyMonth, jmbFixture } from "./jmb-fixture.ts";
import { merpayPointsBalance } from "../src/parsers/merpay.ts";
import { merpayFixture } from "./merpay-fixture.ts";
import { mercariSalesHistory } from "../src/parsers/mercari.ts";
import { mercariFixture, mercariShortYear } from "./mercari-fixture.ts";
import { moppyBalance } from "../src/parsers/moppy.ts";
import { moppyFixture } from "./moppy-fixture.ts";
import { pontaBalance } from "../src/parsers/ponta.ts";
import { pontaFixture } from "./ponta-fixture.ts";
import { westerPointsBalance } from "../src/parsers/wester.ts";
import { westerPointsHistory } from "../src/parsers/wester-history.ts";
import { westerFixture, westerHistoryMonth } from "./wester-fixture.ts";
import { yodobashiBalance } from "../src/parsers/yodobashi.ts";
import { yodobashiFixture } from "./yodobashi-fixture.ts";
import { stGeorgeBalances } from "../src/parsers/st-george.ts";
import { prestiaBankBalances, sanitizePrestiaBankPage } from "../src/parsers/prestia-bank-html.ts";
import { prestiaBankHtml } from "./prestia-bank-fixture.ts";
import { sonyBankGrossBalance } from "../src/parsers/sony-bank.ts";
import { FIXTURES_ROOT } from "./fixture-root.ts";

const FIXTURES = FIXTURES_ROOT;

interface ContractCase {
  name: string;
  artifact: ArtifactMeta;
  bytes: Uint8Array;
}
export interface ContractParser {
  parser: Parser;
  cases: ContractCase[];
}

function meta(
  sourceId: string,
  dataset: string,
  overrides: Partial<ArtifactMeta> = {},
): ArtifactMeta {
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
    ...overrides,
  };
}
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const fixture = (...path: string[]): Uint8Array => readFileSync(join(FIXTURES, ...path));
const fixtureJson = (...path: string[]): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(fixture(...path))) as Record<string, unknown>;

function cases(
  parser: Parser,
  artifact: ArtifactMeta,
  entries: Record<string, Uint8Array>,
): ContractParser {
  return {
    parser,
    cases: Object.entries(entries).map(([name, bytes]) => ({ name, artifact, bytes })),
  };
}

// ── SBI Securities ────────────────────────────────────────────────────

const page = { hasNextPage: false, pageNum: 1, pageSize: 999 };
const foreignPosition = (element: unknown, pageMeta: unknown = page) =>
  json({ listSecuritiesBalances: { page: pageMeta, securitiesBalances: [element] } });
const foreignBalances = (accounts: unknown[]) =>
  json({ listForeignScheduleCashBalances: { foreignCashBalances: accounts } });
const usdRow = (row: Record<string, unknown>) => ({
  accountKind: "GENERAL",
  currencyCashBalances: [
    {
      currencyCode: "USD",
      foreignScheduleCashBalances: [{ businessDate: "2026-09-07", daysLater: 0, ...row }],
    },
  ],
});

/** Wrapper of the fixed-width MTS payload; the payload itself is built per case. */
function mtsWrapper(payload: string): Record<string, unknown> {
  return {
    accountHash: "a".repeat(40),
    format: "sbi-mts-fixed-width-shift-jis",
    httpStatus: 200,
    payloadBase64: btoa(payload),
    resultCode: "000000",
    trCode: "F2631",
  };
}
// 24 bytes of account prefix/suffix, index 000, totalCount 000, recordCount
// 0000, then the 660-byte empty-result message block.
const MTS_EMPTY = `${" ".repeat(24)}0000000000${" ".repeat(660)}`;

const accountAssets = fixtureJson("sbi-parser-boundaries", "account-assets-current.json");

const SBI_SECURITIES: ContractParser[] = [
  cases(sbiForeignCashBalances, meta("sbi-securities", "foreign-cash-balances"), {
    "complete-empty": foreignBalances([]),
    "complete-rows": foreignBalances([usdRow({ keepCash: "100.25", buyPossibleAmount: "50" })]),
    "unreadable-container": foreignBalances([
      { accountKind: "GENERAL", currencyCashBalances: { notAn: "array" } },
      null,
    ]),
    "partial-empty": foreignBalances([
      { accountKind: "GENERAL", currencyCashBalances: "missing" },
      {
        accountKind: "NISA",
        currencyCashBalances: [{ currencyCode: "USD", foreignScheduleCashBalances: [] }],
      },
    ]),
    "unknown-fields": foreignBalances([usdRow({ keepCash: "10.00", totalBalance: "999.99" })]),
    "minor-units": foreignBalances([usdRow({ keepCash: "1.001" })]),
    "unreadable-field": foreignBalances([usdRow({ keepCash: "abc", buyPossibleAmount: "5" })]),
  }),
  cases(sbiForeignCashPositions, meta("sbi-securities", "foreign-cash-positions"), {
    "complete-empty": json({ listSecuritiesBalances: { page, securitiesBalances: [] } }),
    "complete-rows": foreignPosition({
      securities: { securitiesCode: "SYN", securitiesName: "Synthetic" },
      market: { marketCode: "XSYN" },
      securitiesQuantity: "3",
      currencyCode: "USD",
      evaluationProfitLoss: { evaluationAmount: "1500", frnEvaluationAmount: "10.50" },
    }),
    "missing-page": foreignPosition(
      { securities: { securitiesCode: "SYN" }, securitiesQuantity: "3", evaluationProfitLoss: {} },
      { ...page, hasNextPage: true },
    ),
    "minor-units": foreignPosition({
      securities: { securitiesCode: "SYN" },
      securitiesQuantity: "1",
      currencyCode: "USD",
      evaluationProfitLoss: { evaluationAmount: "1.5" },
    }),
    "unreadable-row": foreignPosition("not-an-object"),
    "unreadable-quantity": foreignPosition({
      securities: { securitiesCode: "FRAC" },
      securitiesQuantity: 1.5,
      currencyCode: "USD",
      evaluationProfitLoss: {},
    }),
    "missing-code": foreignPosition({
      securitiesQuantity: 1,
      securities: {},
      evaluationProfitLoss: {},
    }),
    "missing-currency": foreignPosition({
      securities: { securitiesCode: "NOCUR" },
      securitiesQuantity: 3,
      evaluationProfitLoss: { frnEvaluationAmount: "1568.40" },
    }),
  }),
  cases(sbiDomesticCashPositions, meta("sbi-securities", "domestic-cash-positions"), {
    "complete-empty": json(mtsWrapper(MTS_EMPTY)),
    "complete-rows": fixture("sbi-parser-boundaries", "domestic-cash-positions.json"),
    "unreadable-container": json(mtsWrapper(MTS_EMPTY.slice(0, 40))),
    "unknown-fields": json({ ...mtsWrapper(MTS_EMPTY), unexpected: true }),
  }),
  cases(sbiAccountAssetsCurrent, meta("sbi-securities", "account-assets-current"), {
    "complete-empty": json({
      summary: null,
      summaryWithoutDeposit: null,
      summaryWithoutIdeco: null,
      summaryWithoutDepositAndIdeco: null,
      summaryDetails: [],
      summaryDetailsWithoutDeposit: [],
      summaryDetailsWithoutIdeco: [],
      summaryDetailsWithoutDepositAndIdeco: [],
    }),
    "complete-rows": fixture("sbi-parser-boundaries", "account-assets-current.json"),
    "unreadable-container": json({ ...accountAssets, summaryDetails: "missing" }),
    "unknown-fields": json({ ...accountAssets, unexpected: true }),
  }),
];

// ── SBI VC Trade ──────────────────────────────────────────────────────

const VC_RUN = ["sbi-vc-trade", "2026-09-07", "run-20260907-synthetic01"] as const;
const vcMeta = {
  sessUpdTime: "2026/09/07 09:00:00",
  status: "OK",
  timestamp: "2026/09/07 09:00:03",
};
const envelope = (body: unknown) => json({ meta: vcMeta, body });
const vcBody = (name: string) =>
  fixtureJson(...VC_RUN, `${name}.json`)["body"] as Record<string, unknown>;
const margin = vcBody("account-margin");

const SBI_VC: ContractParser[] = [
  cases(sbiVcPositionSummary, meta("sbi-vc-trade", "position-summary"), {
    "complete-empty": envelope({}),
    // The run fixture held this body until 0.3.0; it now holds the observed
    // empty body, so the case keeps its frozen input inline.
    "complete-rows": envelope({
      BTC: { "0": { productId: "BTCJPY", totalAmount: "0.12345678", evaluationPl: "1234" } },
    }),
    "unknown-fields": envelope({
      BTC: { "0": { productId: "BTCJPY", totalAmount: "0.5", evaluationPl: "1", extraField: "x" } },
    }),
    "non-string-field": envelope({
      BTC: { "0": { productId: "BTCJPY", totalAmount: 5, evaluationPl: "1" } },
    }),
    "unreadable-container": envelope({ BTC: "missing" }),
  }),
  cases(sbiVcCashBalances, meta("sbi-vc-trade", "cash-balances"), {
    "complete-empty": envelope({ baseCurrencyTotalAmount: "0", list: [] }),
    "complete-rows": fixture(...VC_RUN, "cash-balances.json"),
    "unknown-fields": envelope({
      baseCurrencyTotalAmount: "1",
      list: [
        {
          amount: "1",
          baseCurrencyAmount: "1",
          currency: "JPY",
          fxAccountId: "0",
          noSettlingAmount: "1",
          settlingAmount: "0",
          extraField: "x",
        },
      ],
    }),
    "unreadable-container": envelope({ baseCurrencyTotalAmount: "0", list: "missing" }),
  }),
  cases(sbiVcAccountMargin, meta("sbi-vc-trade", "account-margin"), {
    "complete-empty": envelope({
      ...margin,
      lendingLimitList: [],
      receivedMarginList: [],
      restrictedCommissionList: [],
      restrictedWithdrawalAmountList: [],
      withdrawalLimitList: [],
      withdrawalList: [],
    }),
    "complete-rows": fixture(...VC_RUN, "account-margin.json"),
    "unknown-fields": envelope({ ...margin, extraField: "x" }),
    "unreadable-container": envelope({ ...margin, receivedMarginList: "missing" }),
  }),
];

// ── SBI Shinsei Bank ──────────────────────────────────────────────────

const shinseiTop = fixtureJson(
  "sbi-shinsei-parser-boundaries",
  "top-accounts-balance-and-activity.json",
);
const shinseiYen = fixtureJson("sbi-shinsei-parser-boundaries", "yen-deposit-account.json");
const shinseiTopParam = shinseiTop["responseParam"] as Record<string, unknown>;
const shinseiBoard = (rates: unknown, extra: Record<string, unknown> = {}) =>
  json({
    header: { adapterResultCode: "0" },
    responseParam: {
      exchangeRateInformation: {
        requestParam: {},
        responseParam: { transactionTime: "20260907090100", exchangeRates: rates, ...extra },
        header: {},
        errorInfo: {},
      },
    },
  });
const boardRow = { currency: "USD", buyRate: "145.00", sellRate: "147.00", midRate: "146.00" };
const shinseiYenParam = shinseiYen["responseParam"] as Record<string, unknown>;

const SBI_SHINSEI: ContractParser[] = [
  cases(
    sbiShinseiTopBalancesAndActivity,
    meta("sbi-shinsei-bank", "top-accounts-balance-and-activity"),
    {
      "complete-empty": json({
        header: { adapterResultCode: "0" },
        responseParam: {
          overview: { responseParam: { savingsDetails: [] } },
          activity: { responseParam: { activityDetails: [] } },
        },
      }),
      "complete-rows": fixture(
        "sbi-shinsei-parser-boundaries",
        "top-accounts-balance-and-activity.json",
      ),
      "unreadable-container": json({
        ...shinseiTop,
        responseParam: {
          ...shinseiTopParam,
          overview: { responseParam: { savingsDetails: "missing" } },
        },
      }),
      "unknown-fields": json({
        ...shinseiTop,
        responseParam: { ...shinseiTopParam, unexpected: true },
      }),
      // The stored captures' shape (ADR 0028, observed 2026-09-27): `fromDate`
      // in slash form, `toDate` empty, ten one-sided rows.
      "window-end-not-stated": fixture(
        "sbi-shinsei-parser-boundaries",
        "top-accounts-balance-and-activity-window-end-not-stated.json",
      ),
    },
  ),
  cases(sbiShinseiYenDepositAccount, meta("sbi-shinsei-bank", "yen-deposit-account"), {
    "complete-empty": json({
      header: { adapterResultCode: "0" },
      responseParam: {
        debitAccountDetails: [],
        productDetails: [],
        savingsDetails: [],
        moduleDetails: [],
      },
    }),
    "complete-rows": fixture("sbi-shinsei-parser-boundaries", "yen-deposit-account.json"),
    "unreadable-container": json({
      ...shinseiYen,
      responseParam: { ...shinseiYenParam, debitAccountDetails: "missing" },
    }),
    "unknown-fields": json({
      ...shinseiYen,
      responseParam: { ...shinseiYenParam, unexpected: true },
    }),
  }),
  cases(sbiShinseiExchangeRate, meta("sbi-shinsei-bank", "exchange-rate"), {
    "complete-rows": fixture("sbi-shinsei-parser-boundaries", "exchange-rate.json"),
    // One unreadable cell breaks the board's membership; the other cells stand.
    "unreadable-rate": shinseiBoard([{ ...boardRow, midRate: "-" }]),
    // The provider has never been seen to send an empty board.
    "empty-not-representable": shinseiBoard([]),
    "unknown-fields": shinseiBoard([boardRow], { unexpected: true }),
    "unknown-row-field": shinseiBoard([{ ...boardRow, unit: "100" }]),
    // The stored boards' shape (ADR 0028, observed 2026-09-27): 13 currencies
    // in 5 tiers, CHF in one, a JPY row and a 22-character transactionTime.
    "observed-board": fixture("sbi-shinsei-parser-boundaries", "exchange-rate-observed-board.json"),
    // A board whose only row is JPY quotes nothing.
    "jpy-only-not-a-board": shinseiBoard([{ ...boardRow, currency: "JPY" }]),
    // One currency twice within one tier is never resolved by picking a row.
    "tier-duplicate": shinseiBoard([
      { ...boardRow, customerCategory: "SYNTHETIC-TIER-1" },
      { ...boardRow, customerCategory: "SYNTHETIC-TIER-1" },
    ]),
  }),
];

// ── Sony Bank and SMBC Direct ─────────────────────────────────────────

const gross = fixtureJson("sony-bank-parser-boundaries", "gross-balance.json");
const smbcBalance = { amount: 12345, currency: "JPY", observedAt: "2026-09-07T00:00:00.000Z" };
const stGeorgeSnapshot = {
  schema: "st-george-browser-v1",
  observedAt: "2026-09-13T00:00:00Z",
  currency: "AUD",
  currencyEvidence: "source-configured",
  accounts: [
    {
      accountKey: "a".repeat(64),
      label: "Synthetic account",
      currentBalanceText: "123.45",
      availableBalanceText: "100.00",
      openingBalanceText: null,
      closingBalanceText: null,
      historyState: "unknown",
      pendingState: "unknown",
      transactions: [],
    },
  ],
};

const BANKS: ContractParser[] = [
  cases(
    smbcForeignOrdinaryBalance,
    meta("smbc-bank", "foreign-ordinary-aud-balance", {
      artifactKey: "foreign-ordinary-aud/balance.json",
      fetchUnitKey: "foreign-ordinary-aud-balance",
      fetchedAt: "2099-04-02T01:00:00.000Z",
    }),
    {
      "complete-rows": new TextEncoder().encode(smbcForeignBalance()),
      "unreadable-container": json({}),
      "unknown-fields": json({ ...JSON.parse(smbcForeignBalance()), unexpected: true }),
    },
  ),
  cases(
    prestiaBankBalances,
    meta("prestia", "prestia-bank-balance-html", {
      mime: "text/html",
      artifactKey: "balance.html",
      fetchUnitKey: "balance-summary",
    }),
    {
      "complete-rows": new TextEncoder().encode(sanitizePrestiaBankPage(prestiaBankHtml())),
      "unreadable-container": new TextEncoder().encode(
        "<html><body>synthetic unsupported page</body></html>",
      ),
    },
  ),
  cases(sonyBankGrossBalance, meta("sony-bank", "gross-balance"), {
    "complete-rows": fixture("sony-bank-parser-boundaries", "gross-balance.json"),
    // The provider contract fixes the container at 11 asset and 4 loan rows;
    // an empty container is a schema drift, never a complete-empty snapshot.
    "empty-not-representable": json({ ...gross, assetBalAcTypTyp: [] }),
    "unknown-fields": json({ ...gross, unexpected: true }),
  }),
  cases(
    smbcDirectBalance,
    meta("smbc-bank", "balance-normalized", { artifactKey: "balance.normalized.json" }),
    {
      "complete-rows": json(smbcBalance),
      "unreadable-container": json({}),
      "unknown-fields": json({ ...smbcBalance, unexpected: true }),
    },
  ),
  cases(
    stGeorgeBalances,
    meta("st-george", "account-snapshot", { artifactKey: "account-snapshot.json" }),
    {
      "complete-rows": json(stGeorgeSnapshot),
      "empty-not-representable": json({ ...stGeorgeSnapshot, accounts: [] }),
      "unknown-fields": json({ ...stGeorgeSnapshot, unexpected: true }),
    },
  ),
];

const hiddenCredit = creditAuthori();
const hiddenDisplay =
  hiddenCredit.body.content.AuthoriShokaiDisplayServiceBean.authoriShokaiDisplayVo;
hiddenDisplay.hyoujiFlg = "1";
for (const row of hiddenDisplay.autoriShokaiDisplayList) row.hyoujiFlg = "1";
const unknownCreditFlag = creditAuthori();
unknownCreditFlag.body.content.AuthoriShokaiDisplayServiceBean.authoriShokaiDisplayVo.hyoujiFlg =
  "future";
const creditMeta = (key: string) =>
  meta("vpass", "credit-snapshot", { artifactKey: key, fetchUnitKey: "card-001" });
const VPASS_CREDIT: ContractParser = {
  parser: vpassCreditSnapshot,
  cases: [
    {
      name: "authori-visible",
      artifact: creditMeta("credit/authori.json"),
      bytes: json(creditAuthori()),
    },
    {
      name: "authori-hidden",
      artifact: creditMeta("credit/authori.json"),
      bytes: json(hiddenCredit),
    },
    {
      name: "authori-unknown-flag",
      artifact: creditMeta("credit/authori.json"),
      bytes: json(unknownCreditFlag),
    },
    { name: "revo-exact", artifact: creditMeta("credit/revo.json"), bytes: json(creditRevo()) },
    {
      name: "revo-malformed",
      artifact: creditMeta("credit/revo.json"),
      bytes: json(creditRevo("not-an-amount")),
    },
  ],
};

const benefitMeta = meta("vpass", "benefit-progress", {
  artifactKey: "credit/benefit.json",
  fetchUnitKey: "card-001",
});
const VPASS_BENEFIT: ContractParser = {
  parser: vpassBenefitProgress,
  cases: [
    { name: "amount-so-far", artifact: benefitMeta, bytes: json(benefitCapture()) },
    { name: "no-benefit", artifact: benefitMeta, bytes: json(benefitCapture(null)) },
  ],
};

export const CONTRACT_PARSERS: ContractParser[] = [
  cases(
    jmbMileageBalance,
    meta("jal", "miles-balance", {
      artifactKey: "miles-balance.json",
      fetchUnitKey: "miles-balance",
    }),
    {
      "valid-miles": json(jmbFixture()),
      "other-page": json({ ...jmbFixture(), title: "JAL | 会員ログイン" }),
    },
  ),
  cases(
    jmbMileageActivity,
    meta("jal", "miles-activity", {
      artifactKey: "miles-activity/2096-02.json",
      fetchUnitKey: "miles-activity:2096-02",
    }),
    {
      "window-rows": json(jmbActivityMonth()),
      "explicit-empty": json(jmbEmptyMonth("2096-02")),
      "other-signs": json({
        ...jmbActivityMonth(),
        rows: [
          ["96/02/01", "架空の特典交換", "-300", "0", "-300", "700", "0", "0"],
          ["96/02/02", "架空の調整", "20", "-20", "0", "700", "0", "0"],
        ],
      }),
      "lost-row": json({ ...jmbActivityMonth(), rows: jmbActivityMonth().rows.slice(1) }),
    },
  ),
  cases(
    merpayPointsBalance,
    meta("mercari-family", "points-balance", {
      artifactKey: "points-balance.json",
      fetchUnitKey: "points-balance",
    }),
    {
      reconciled: json(merpayFixture()),
      "missing-expiry": json({ summary: merpayFixture().summary }),
    },
  ),
  cases(
    mercariSalesHistory,
    meta("mercari-family", "sales-history", {
      artifactKey: "sales-history.json",
      fetchUnitKey: "sales-history",
      // Not before the fixture's completion day.
      fetchedAt: "2096-03-01T00:00:00.000Z",
    }),
    {
      "first-page": json(mercariFixture()),
      "short-year": json(mercariShortYear()),
      "empty-page": json({ pages: [{ ...mercariFixture().pages[0], rows: [] }] }),
    },
  ),
  cases(
    mufgCardOverview,
    meta("mufg-card", "billing-overview", {
      artifactKey: "overview/" + testCard + ".json",
      fetchUnitKey: "overview:" + testCard,
    }),
    {
      "complete-rows": json(cardOverview()),
      "missing-points": json({ ...cardOverview(), points: [] }),
    },
  ),
  cases(
    mufgCardConfirmedUsage,
    meta("mufg-card", "confirmed-usage", {
      artifactKey: "confirmed/" + testCard + "/2096-02.json",
      fetchUnitKey: "confirmed:" + testCard + ":2096-02",
      period: "2096-02",
    }),
    {
      "complete-rows": json(confirmedUsage()),
      "bare-header": json({ ...confirmedUsage(), rows: [] }),
    },
  ),
  cases(
    mufgCardUnconfirmedUsage,
    meta("mufg-card", "unconfirmed-usage", {
      artifactKey: "unconfirmed/" + testCard + "/2096-03.json",
      fetchUnitKey: "unconfirmed:" + testCard + ":2096-03",
      period: "2096-03",
    }),
    {
      "complete-rows": json(unconfirmedUsage()),
      "bare-header": json({ ...unconfirmedUsage(), rows: [] }),
    },
  ),
  cases(
    moppyBalance,
    meta("moppy", "balance", { artifactKey: "balance.json", fetchUnitKey: "balance" }),
    {
      "held-and-pending": json(moppyFixture()),
      "missing-pending": json({ ...moppyFixture(), summary: ["1,200P"] }),
    },
  ),
  cases(
    pontaBalance,
    meta("ponta", "balance", { artifactKey: "balance.json", fetchUnitKey: "balance" }),
    {
      "dated-total": json(pontaFixture()),
      "recruit-route": json({
        ...pontaFixture(),
        page: "https://point.recruit.co.jp/point/balanceRef/",
      }),
    },
  ),
  cases(
    westerPointsBalance,
    meta("wester", "points-balance", {
      artifactKey: "points-balance.json",
      fetchUnitKey: "points-balance",
    }),
    {
      "dated-split": json(westerFixture()),
      "missing-limited": json({
        ...westerFixture(),
        sections: westerFixture().sections.slice(0, 2),
      }),
    },
  ),
  cases(
    westerPointsHistory,
    meta("wester", "points-history", {
      artifactKey: "points-history/2096-02.json",
      fetchUnitKey: "points-history:2096-02",
    }),
    {
      "window-rows": json(westerHistoryMonth()),
      "explicit-empty": json({ ...westerHistoryMonth(), rows: [] }),
      "short-row": json({
        ...westerHistoryMonth(),
        rows: [westerHistoryMonth().rows[0]!.slice(1)],
      }),
    },
  ),
  cases(
    yodobashiBalance,
    meta("yodobashi", "balance", { artifactKey: "balance.json", fetchUnitKey: "balance" }),
    {
      "dated-total": json(yodobashiFixture()),
      "missing-date": json({ ...yodobashiFixture(), through: "" }),
    },
  ),
  cases(
    dPointBalance,
    meta("d-point", "balance", { artifactKey: "balance.json", fetchUnitKey: "balance" }),
    {
      "with-preview": json(dPointDetails()),
      "without-preview": json({ ...dPointDetails(), oneYearExpiry: null }),
      "missing-field": json({}),
    },
  ),
  cases(
    dPointHistory,
    meta("d-point", "history", {
      artifactKey: "history/2096-02.json",
      fetchUnitKey: "history:2096-02",
      period: "2096-02",
    }),
    {
      "window-rows": json(dPointMonth()),
      "explicit-empty": json(dPointEmptyMonth()),
      filtered: json({ ...dPointEmptyMonth(), filter: "失効" }),
    },
  ),
  cases(
    smartExPointsBalance,
    meta("smart-ex", "points-balance", {
      artifactKey: "points-balance.json",
      fetchUnitKey: "points-balance",
    }),
    {
      "both-parts": json(smartExBalance()),
      "nothing-limited": json(smartExBalanceWithoutLimited()),
      "parts-do-not-add-up": json({ ...smartExBalance(), amount: "1,351" }),
    },
  ),
  cases(
    smartExPointsHistory,
    meta("smart-ex", "points-history", {
      artifactKey: "points-history/2096-02.json",
      fetchUnitKey: "points-history:2096-02",
      period: "2096-02",
    }),
    {
      "window-rows": json(smartExMonth()),
      "explicit-empty": json(smartExEmptyMonth()),
      "other-month": json(smartExEmptyMonth("2096/01")),
    },
  ),
  cases(
    smartExUsageHistory,
    meta("smart-ex", "usage-history", {
      artifactKey: "usage-history.json",
      fetchUnitKey: "usage-history",
      fetchedAt: "2096-03-01T00:00:00.000Z",
    }),
    {
      "window-rows": json(smartExUsage()),
      "explicit-empty": json(smartExEmptyUsage()),
      "count-differs": json({ ...smartExUsage(), count: "合計5件" }),
    },
  ),
  cases(
    sumishinSbiBankBalance,
    meta("sumishin-sbi-bank", "balance", {
      artifactKey: "balance.json",
      fetchUnitKey: "balance",
    }),
    {
      "main-yen": json(sumishinSbiBalance()),
      "yen-row-missing": json({
        ...sumishinSbiBalance(),
        params: { ...sumishinSbiBalance().params, mainAccountData: [] },
      }),
    },
  ),
  cases(
    sumishinSbiBankActivity,
    meta("sumishin-sbi-bank", "activity", {
      artifactKey: "activity/JPY/2096-02.json",
      fetchUnitKey: "activity:JPY:2096-02",
      period: "2096-02",
    }),
    {
      "complete-rows": json(sumishinSbiMonth()),
      "explicit-empty": json(sumishinSbiEmptyMonth()),
      "count-differs": json({
        ...sumishinSbiMonth(),
        params: { ...sumishinSbiMonth().params, ttlNumOfTransDtl: "4" },
      }),
    },
  ),
  cases(
    eposMonthlyUsage,
    meta("epos", "monthly-usage", {
      artifactKey: "usage/2096-02.json",
      fetchUnitKey: "usage:2096-02",
      period: "2096-02",
    }),
    {
      "complete-rows": json(eposUsage()),
      "explicit-empty": json(eposEmpty()),
      "bare-header": json({
        ...eposEmpty(),
        shopping: { headers: eposUsage().shopping.headers, rows: [] },
      }),
    },
  ),
  cases(
    eposPayments,
    meta("epos", "payments", { artifactKey: "payments.json", fetchUnitKey: "payments" }),
    {
      "complete-rows": json(eposBills()),
      "missing-fields": json({}),
    },
  ),
  cases(
    eposPaymentHistory,
    meta("epos", "payment-history", {
      artifactKey: "payment-history.json",
      fetchUnitKey: "payment-history",
    }),
    {
      "complete-rows": json(eposPaid()),
      "missing-fields": json({}),
    },
  ),
  cases(
    eposPoints,
    meta("epos", "points", { artifactKey: "points.json", fetchUnitKey: "points" }),
    {
      "complete-rows": json(eposReward()),
      "missing-fields": json({}),
    },
  ),
  cases(
    eposPrepaidBalance,
    meta("epos", "prepaid-balance", {
      artifactKey: "prepaid-balance.json",
      fetchUnitKey: "prepaid-balance",
    }),
    {
      "complete-rows": json(eposWallet()),
      "missing-fields": json({}),
    },
  ),
  cases(
    sonyBankRealisedGains,
    meta("sony-bank", "realised-gains", {
      artifactKey: "realised-gains-2099.json",
      fetchUnitKey: "realised-year-2099",
    }),
    {
      "annual-summary": fixture("sony-bank-parser-boundaries", "realised-gains.json"),
      "year-scope-drift": json({
        ...fixtureJson("sony-bank-parser-boundaries", "realised-gains.json"),
        rliztnPrftLsCy: "2100",
        rliztnPrftLsLy: "2098",
      }),
    },
  ),
  cases(
    myJcbJPointHistory,
    meta("myjcb", "jpoint-history", {
      artifactKey: "synthetic/jpoint-history.json",
      fetchUnitKey: "synthetic:j-point-history",
    }),
    {
      "complete-rows": json(syntheticJPointHistory()),
      "unreadable-container": json({}),
    },
  ),
  cases(sbiIncomePayments, meta("sbi-securities", "income-payments"), {
    "complete-payments": json(incomeBundle("income")),
  }),
  cases(sbiRealisedGains, meta("sbi-securities", "realised-gains"), {
    "complete-sales": json(incomeBundle("gains")),
  }),
  cases(
    recruitPointBalances,
    meta("recruit-point", "balances", { artifactKey: "balances.json", fetchUnitKey: "balances" }),
    {
      "complete-rows": json(recruitBalancesFixture()),
      "missing-row": json({
        ...recruitBalancesFixture(),
        sites: recruitBalancesFixture().sites.slice(0, 4),
      }),
    },
  ),
  VPASS_CREDIT,
  VPASS_BENEFIT,
  cases(
    moneyForwardDetailBalances,
    meta("moneyforward-me", "account-detail", {
      mime: "text/html",
      artifactKey: "account-detail-01.html",
      fetchUnitKey: `moneyforward-account-v2-${"a".repeat(64)}`,
      statementState: null,
      period: null,
    }),
    {
      "complete-rows": fixture("moneyforward", "bank-detail-balances.html"),
      "unreadable-container": new TextEncoder().encode(
        "<html><body>synthetic unsupported detail</body></html>",
      ),
    },
  ),
  ...SBI_SECURITIES,
  ...SBI_VC,
  ...SBI_SHINSEI,
  ...BANKS,
];
