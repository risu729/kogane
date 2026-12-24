// The read-only diagnostic scripts' rejection classifier and replay selection
// (scripts/parser-rejection.ts). Every payload here is synthetic, built from
// the repository's synthetic SBI Shinsei fixtures; SENTINEL strings stand in
// for values so the test can prove no value reaches a category.
import { afterAll, beforeAll, describe, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { sbiShinseiExchangeRate } from "../../../packages/parsers/src/parsers/sbi-shinsei-exchange-rate.ts";
import { sbiShinseiTopBalancesAndActivity } from "../../../packages/parsers/src/parsers/sbi-shinsei-top-balances-and-activity.ts";
import { sbiShinseiYenDepositAccount } from "../../../packages/parsers/src/parsers/sbi-shinsei-yen-deposit-account.ts";
import { sbiForeignTradeRecords } from "../../../packages/parsers/src/parsers/sbi-foreign-trade-records.ts";
import { sbiForeignCashBalances } from "../../../packages/parsers/src/parsers/sbi-foreign-cash-balances.ts";
import type { ArtifactMeta, Parser } from "../../../packages/parsers/src/types.ts";
import { myJcbSkipPaymentSchedule } from "../../../packages/parsers/src/parsers/myjcb-skip-payment-schedule.ts";
import {
  EMPTY_ROW,
  REFUSAL_CASES as SKIP_PAYMENT_REFUSAL_CASES,
  SPAN_SKIP_HEAD,
  ledger as skipLedger,
  skipPage,
} from "../../../packages/parsers/test/myjcb-skip-payment-fixture.ts";
import {
  classifyParserRejection,
  classifySbiCashIssue,
  classifySbiShinseiMessage,
  globalPassLatestOkSql,
  globalPassReplaySelectionSql,
  replaySelectionSql,
  replayStatementMetadata,
  skipScheduleShape,
  throwSites,
  topActivityShape,
  type RejectionCategory,
} from "../scripts/parser-rejection.ts";
import { LAYER_A_SQL, applyMigration, layerBMigrations, publishParse } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

// Started while the module loads, never in a hook (test/support/settle.ts);
// the cases of "replay selection against the migrated CORE schema" read it.
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: "export default {fetch(){return new Response('local')}}",
    compatibilityDate: "2026-09-07",
    d1Databases: ["DB"],
  }),
);
await mf.ready;
const test = settledTest();
afterAll(async () => {
  await mf.dispose();
});

const FIXTURES = new URL(
  "../../../tests/fixtures/observation-pipeline/sbi-shinsei-parser-boundaries/",
  import.meta.url,
);
type Json = Record<string, any>;
function fixture(name: string): Json {
  return JSON.parse(readFileSync(new URL(`${name}.json`, FIXTURES), "utf8")) as Json;
}
function artifact(dataset: string): ArtifactMeta {
  return {
    id: 1,
    sourceId: "sbi-shinsei-bank",
    runStatus: "success",
    runFailureCount: 0,
    dataset,
    url: null,
    mime: "application/json",
    fetchedAt: "2026-09-07T00:02:00.000Z",
    sha256: "0".repeat(64),
  };
}
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/** Parse, expect a refusal, and return the category the scripts would print. */
function refusal(
  parser: Parser,
  dataset: string,
  input: Uint8Array,
  meta: ArtifactMeta = artifact(dataset),
): RejectionCategory {
  let thrown: unknown;
  try {
    parser.parse(input, meta);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  const category = classifyParserRejection(parser.name, thrown);
  // No value reaches a category: not the sentinels, not a digit of an
  // amount or date. (A reason that dropped a currency code is proved by the
  // cases' exact expectations.)
  // `UTF-8` is the one fixed reason text with a digit.
  expect(JSON.stringify(category).replaceAll("UTF-8", "")).not.toMatch(/SENTINEL|\d/u);
  return category;
}

const TOP = "top-accounts-balance-and-activity";

describe("SBI Securities closed replay categories", () => {
  const trade = (): Json =>
    JSON.parse(
      readFileSync(
        new URL(
          "../../../tests/fixtures/observation-pipeline/sbi-parser-boundaries/foreign-trade-records.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
  const meta = (dataset: string): ArtifactMeta => ({
    ...artifact(dataset),
    sourceId: "sbi-securities",
  });
  const reject = (body: Json) =>
    refusal(
      sbiForeignTradeRecords,
      "foreign-trade-records",
      encode(body),
      meta("foreign-trade-records"),
    );
  const record = (body: Json): Json => body.pages[0].listTradeRecords.tradeRecords[0];
  const rowLabel = "pages[].listTradeRecords.tradeRecords[]";

  test("every object schema is constant-labelled, with arbitrary unknown keys dropped", () => {
    const paths: [string[], string][] = [
      [[], "foreign-trade-records"],
      [["pages", "0"], "pages[]"],
      [["pages", "0", "checkJrNisaOpen"], "pages[].checkJrNisaOpen"],
      [["pages", "0", "listTradeRecords"], "pages[].listTradeRecords"],
      [["pages", "0", "listTradeRecords", "page"], "pages[].listTradeRecords.page"],
      [["pages", "0", "listTradeRecords", "tradeRecords", "0"], rowLabel],
      [
        ["pages", "0", "listTradeRecords", "tradeRecords", "0", "securities"],
        `${rowLabel}.securities`,
      ],
    ];
    for (const [path, label] of paths) {
      const at = (body: Json): Json => path.reduce((value, key) => value[key], body);
      for (const key of [
        "SENTINEL",
        "privateProviderText",
        "USD",
        "20990101",
        "x schema drift; unknown SECRET",
      ]) {
        const body = trade();
        at(body)[key] = "SENTINEL";
        expect(reject(body)).toEqual({ reason: "schema drift", label });
      }
      for (const key of Object.keys(at(trade()))) {
        const body = trade();
        delete at(body)[key];
        expect(reject(body)).toEqual({ reason: "schema drift", label });
      }
      if (path.length > 0) {
        const body = trade();
        const parent = path.slice(0, -1).reduce((value, key) => value[key], body);
        parent[path.at(-1)!] = "SENTINEL";
        expect(reject(body)).toEqual({ reason: "must be an object", label });
      }
    }
    expect(
      refusal(
        sbiForeignTradeRecords,
        "foreign-trade-records",
        encode(null),
        meta("foreign-trade-records"),
      ),
    ).toEqual({ reason: "must be an object", label: "foreign-trade-records" });
  });

  test("all scalar field labels, strict string checks, and amount/date checks are closed", () => {
    const strings = [
      "listedSecuritiesStatus",
      "marginCloseLimitType",
      "orderPriceKindCode",
      "specificAccountCode",
      "tradeRecordTypeCode",
      "tradeCurrencyCode",
      "settlementCurrencyCode",
      "tradeDate",
      "valueDate",
    ];
    const securities = [
      "countryCode",
      "ric",
      "securitiesCode",
      "securitiesName",
      "securitiesShortName",
    ];
    for (const [prefix, fields] of [
      ["", strings],
      ["securities.", securities],
    ] as const) {
      for (const field of fields) {
        const label = `${rowLabel}.${prefix}${field}`;
        for (const [value, reason] of [
          [null, "must be a string"],
          ["SENTINEL".repeat(100), "is too long"],
        ] as const) {
          const body = trade();
          const target = prefix === "" ? record(body) : record(body).securities;
          target[field] = value;
          expect(reject(body)).toEqual({ reason, label });
        }
      }
    }
    for (const [field, value, reason] of [
      ["tradeCurrencyCode", "", "is empty"],
      ["tradeCurrencyCode", "?!", "has an unsupported value"],
      ["tradeCurrencyCode", "EUR", "has an unsupported currency"],
      ["amount", "SENTINEL", "must be an exact decimal"],
      ["price", "SENTINEL", "must be an exact decimal"],
      ["quantity", "SENTINEL", "must be an exact decimal"],
      ["amount", "1.001", "is not exactly representable in the currency minor units"],
      ["tradeDate", "2099-02-31", "is not a calendar date"],
      ["valueDate", "2099-02-31", "is not a calendar date"],
    ] as const) {
      const body = trade();
      record(body)[field] = value;
      expect(reject(body)).toEqual({
        reason,
        label: reason === "has an unsupported currency" ? rowLabel : `${rowLabel}.${field}`,
      });
    }
    const country = trade();
    record(country).securities.countryCode = "GB";
    expect(reject(country)).toEqual({ reason: "has an unsupported countryCode", label: rowLabel });
  });

  test("array, boolean, pagination and encoding refusals are named", () => {
    for (const pages of [null, [], Array(1001).fill(null)]) {
      const body = trade();
      body.pages = pages;
      expect(reject(body)).toEqual({ reason: "pages must be a non-empty bounded array" });
    }
    for (const records of [null, Array(10001).fill(null)]) {
      const body = trade();
      body.pages[0].listTradeRecords.tradeRecords = records;
      expect(reject(body)).toEqual({
        reason: "must be a bounded array",
        label: "pages[].listTradeRecords.tradeRecords",
      });
    }
    for (const field of ["opened", "hasNextPage"]) {
      const body = trade();
      const target =
        field === "opened" ? body.pages[0].checkJrNisaOpen : body.pages[0].listTradeRecords.page;
      target[field] = "SENTINEL";
      expect(reject(body)).toEqual({
        reason: "must be boolean",
        label:
          field === "opened"
            ? "pages[].checkJrNisaOpen.opened"
            : "pages[].listTradeRecords.page.hasNextPage",
      });
    }
    const body = trade();
    body.pages[0].listTradeRecords.page.hasNextPage = true;
    expect(reject(body)).toEqual({
      reason: "pagination is incomplete or has an extra page",
      label: "pages[]",
    });
    for (const parser of [sbiForeignTradeRecords, sbiForeignCashBalances])
      expect(refusal(parser, "unused", new Uint8Array([0xff]), meta("unused"))).toEqual({
        reason: "artifact bytes are not valid UTF-8",
      });
    expect(
      refusal(
        sbiForeignCashBalances,
        "foreign-cash-balances",
        encode({ SENTINEL: 1 }),
        meta("foreign-cash-balances"),
      ),
    ).toEqual({ reason: "not a GetForeignCashBalance data object" });
  });

  test("cash issue categories use exact metric keys and folded schema locators, never messages", () => {
    const fields = [
      "buyPossibleAmount",
      "keepCash",
      "transferPossibleAmount",
      "remainingBuyPossibleAmount",
      "amountPayValue",
    ];
    const root = "json:$.listForeignScheduleCashBalances.foreignCashBalances";
    const account = `${root}[17]`;
    const currency = `${account}.currencyCashBalances[23]`;
    const row = `${currency}.foreignScheduleCashBalances[42]`;
    for (const field of fields) {
      const parsed = sbiForeignCashBalances.parse(
        encode({
          listForeignScheduleCashBalances: {
            foreignCashBalances: [
              {
                currencyCashBalances: [
                  {
                    currencyCode: "USD",
                    foreignScheduleCashBalances: [
                      { daysLater: 0, keepCash: "1.00", [field]: "SENTINEL amount" },
                    ],
                  },
                ],
              },
            ],
          },
        }),
        meta("foreign-cash-balances"),
      );
      const issue = parsed.issues![0]!;
      expect(issue.message).toContain("SENTINEL");
      expect(classifySbiCashIssue(issue)).toEqual({
        reason: "row_unreadable",
        label: `${root}[].currencyCashBalances[].foreignScheduleCashBalances[]`,
        field,
      });
      expect(classifySbiCashIssue({ code: "row_unreadable", locator: `${row}.${field}` })).toEqual(
        classifySbiCashIssue(issue),
      );
    }
    for (const locator of [
      account,
      `${account}.currencyCashBalances`,
      currency,
      `${currency}.foreignScheduleCashBalances`,
    ])
      expect(classifySbiCashIssue({ code: "container_unreadable", locator })).toEqual({
        reason: "container_unreadable",
        label: locator.replace(/\[\d+\]/gu, "[]"),
      });
    expect(classifySbiCashIssue({ code: "row_unreadable", locator: row })).toEqual({
      reason: "row_unreadable",
      label: `${root}[].currencyCashBalances[].foreignScheduleCashBalances[]`,
    });
    // A stated schedule date that is not a calendar date (parser 0.2.2) is
    // named by its field, never by the value the issue message leaves out.
    // So is a row whose day cannot be told (0.2.3).
    expect(classifySbiCashIssue({ code: "row_unreadable", locator: `${row}.daysLater` })).toEqual({
      reason: "row_unreadable",
      label: `${root}[].currencyCashBalances[].foreignScheduleCashBalances[]`,
      field: "daysLater",
    });
    const dated = sbiForeignCashBalances.parse(
      encode({
        listForeignScheduleCashBalances: {
          foreignCashBalances: [
            {
              currencyCashBalances: [
                {
                  currencyCode: "USD",
                  foreignScheduleCashBalances: [
                    { businessDate: "SENTINEL", daysLater: 0, keepCash: "1.00" },
                  ],
                },
              ],
            },
          ],
        },
      }),
      meta("foreign-cash-balances"),
    );
    expect(dated.issues).toHaveLength(1);
    expect(dated.issues![0]!.message).not.toContain("SENTINEL");
    expect(classifySbiCashIssue(dated.issues![0]!)).toEqual({
      reason: "row_unreadable",
      label: `${root}[].currencyCashBalances[].foreignScheduleCashBalances[]`,
      field: "businessDate",
    });
    for (const locator of [
      "SENTINEL",
      `${row}.SENTINEL`,
      `${row}.usd`,
      `${row}.20990101`,
      `${row}.keepCash SENTINEL`,
    ])
      expect(classifySbiCashIssue({ code: "row_unreadable", locator })).toEqual({
        reason: "unclassified",
      });
  });

  test("unrecognized labels and text never reach the output", () => {
    for (const message of [
      "SENTINEL must be a string",
      `${rowLabel}.SENTINEL must be a string`,
      `${rowLabel}.amount is not exactly representable in SENTINEL minor units`,
      `${rowLabel} unsupported SENTINEL`,
    ])
      expect(classifyParserRejection(sbiForeignTradeRecords.name, new Error(message))).toEqual({
        reason: "unclassified",
      });
  });
});

const T = `${TOP}`;
const OVERVIEW_ROWS = "json:$.responseParam.overview.responseParam.savingsDetails[]";
const ACTIVITY_ROWS = "json:$.responseParam.activity.responseParam.activityDetails[]";
function top(mutate: (root: Json) => void): RejectionCategory {
  const root = fixture(TOP);
  mutate(root);
  return refusal(sbiShinseiTopBalancesAndActivity, TOP, encode(root));
}
const activity = (root: Json): Json => root["responseParam"].activity.responseParam;
const overview = (root: Json): Json => root["responseParam"].overview.responseParam;
const rows = (root: Json): Json["activityDetails"] => activity(root)["activityDetails"];

// [case, mutation, expected category]
const TOP_CASES: [string, (root: Json) => void, RejectionCategory][] = [
  [
    "root key",
    (r) => (r["unexpectedKey"] = 1),
    { reason: "unknown field", label: T, field: "unexpectedKey" },
  ],
  [
    "root header missing",
    (r) => delete r["header"],
    { reason: "missing field", label: T, field: "header" },
  ],
  [
    "root header token",
    (r) => (r["header"].newToken = "SENTINEL"),
    { reason: "unknown field", label: `${T}.header`, field: "newToken" },
  ],
  [
    "result code",
    (r) => (r["header"].adapterResultCode = "SENTINEL"),
    { reason: "response was not successful", label: T },
  ],
  [
    "responseParam type",
    (r) => (r["responseParam"] = ["SENTINEL"]),
    { reason: "expected an object", label: `${T}.responseParam` },
  ],
  [
    "responseParam key",
    (r) => (r["responseParam"].extra = 1),
    { reason: "unknown field", label: `${T}.responseParam`, field: "extra" },
  ],
  [
    "responseParam scalar",
    (r) => (r["responseParam"].sbiHyperYokinFlg = ["SENTINEL"]),
    { reason: "expected a scalar", label: `${T}.responseParam`, field: "sbiHyperYokinFlg" },
  ],
  [
    "timestamp number",
    (r) => (r["responseParam"].systemResponseTime = 20260907090000),
    { reason: "provider timestamp must be a string" },
  ],
  [
    "timestamp format",
    (r) => (r["responseParam"].systemResponseTime = "2026-09-07T09:00:00"),
    { reason: "provider timestamp format is not recognized" },
  ],
  [
    "timestamp calendar",
    (r) => (r["responseParam"].systemResponseTime = "20260231090000"),
    { reason: "provider timestamp is invalid" },
  ],
  [
    "overview wrapper missing",
    (r) => (r["responseParam"].overview = {}),
    { reason: "missing field", label: `${T}.overview`, field: "responseParam" },
  ],
  [
    "overview requestParam",
    (r) => (r["responseParam"].overview.requestParam = "SENTINEL"),
    { reason: "expected an object", label: `${T}.overview.requestParam` },
  ],
  [
    "overview header key",
    (r) => (r["responseParam"].overview.header = { unexpectedKey: 1 }),
    { reason: "unknown field", label: `${T}.overview.header`, field: "unexpectedKey" },
  ],
  [
    "overview errorInfo code",
    (r) => (r["responseParam"].overview.errorInfo = { statusID: "SENTINEL" }),
    { reason: "successful wrapper contains an error", label: `${T}.overview.errorInfo.statusID` },
  ],
  [
    "overview errorInfo message",
    (r) => (r["responseParam"].overview.errorInfo = { statusID: "", statusMessage: "SENTINEL" }),
    {
      reason: "successful wrapper contains an error",
      label: `${T}.overview.errorInfo.statusMessage`,
    },
  ],
  [
    "overview key",
    (r) => (overview(r)["extra"] = "SENTINEL"),
    { reason: "unknown field", label: `${T}.overview.responseParam`, field: "extra" },
  ],
  [
    "overview scalar",
    (r) => (overview(r)["savingsBalance"] = { SENTINEL: 1 }),
    { reason: "expected a scalar", label: `${T}.overview.responseParam`, field: "savingsBalance" },
  ],
  [
    "savings type",
    (r) => (overview(r)["savingsDetails"] = "SENTINEL"),
    { reason: "expected an array", label: `${T}.overview.responseParam.savingsDetails` },
  ],
  [
    "savings bound",
    (r) => (overview(r)["savingsDetails"] = Array.from({ length: 101 }, () => ({}))),
    {
      reason: "cardinality exceeds audited bound",
      label: `${T}.overview.responseParam.savingsDetails`,
    },
  ],
  [
    "savings row type",
    (r) => (overview(r)["savingsDetails"][1] = "SENTINEL"),
    { reason: "expected an object", label: OVERVIEW_ROWS },
  ],
  [
    "savings row missing",
    (r) => delete overview(r)["savingsDetails"][0].productCode,
    { reason: "missing field", label: OVERVIEW_ROWS, field: "productCode" },
  ],
  [
    "savings row scalar",
    (r) => (overview(r)["savingsDetails"][0].yenEqui = ["SENTINEL"]),
    { reason: "expected a scalar", label: OVERVIEW_ROWS, field: "yenEqui" },
  ],
  [
    "savings accountNo",
    (r) => (overview(r)["savingsDetails"][0].accountNo = 12345),
    { reason: "expected a non-empty string", label: `${OVERVIEW_ROWS}.accountNo` },
  ],
  [
    "savings duplicate",
    (r) =>
      (overview(r)["savingsDetails"][1].accountNo = overview(r)["savingsDetails"][0].accountNo),
    { reason: "duplicate provider account identity", label: OVERVIEW_ROWS },
  ],
  [
    "savings currency",
    (r) => (overview(r)["savingsDetails"][0].currency = "jpy"),
    { reason: "invalid provider currency", label: `${OVERVIEW_ROWS}.currency` },
  ],
  [
    "savings productCode",
    (r) => (overview(r)["savingsDetails"][0].productCode = ""),
    { reason: "expected a non-empty string", label: `${OVERVIEW_ROWS}.productCode` },
  ],
  [
    "savings balance",
    (r) => (overview(r)["savingsDetails"][0].balance = "1,23"),
    { reason: "expected an exact decimal", label: `${OVERVIEW_ROWS}.balance` },
  ],
  [
    "savings balance scale",
    (r) => (overview(r)["savingsDetails"][0].balance = "10.5"),
    { reason: "not exactly representable in the currency", label: `${OVERVIEW_ROWS}.balance` },
  ],
  [
    "savings yen equivalent scale",
    (r) => (overview(r)["savingsDetails"][1].yenEqui = "9876.54"),
    { reason: "not exactly representable in the currency", label: `${OVERVIEW_ROWS}.yenEqui` },
  ],
  [
    "activity errorInfo",
    (r) =>
      (r["responseParam"].activity.errorInfo = { statusID: "SENTINEL", statusMessage: "SENTINEL" }),
    { reason: "successful wrapper contains an error", label: `${T}.activity.errorInfo.statusID` },
  ],
  [
    "activity key",
    (r) => (activity(r)["unexpectedKey"] = 1),
    { reason: "unknown field", label: `${T}.activity.responseParam`, field: "unexpectedKey" },
  ],
  [
    "activity missing details",
    (r) => delete activity(r)["activityDetails"],
    { reason: "missing field", label: `${T}.activity.responseParam`, field: "activityDetails" },
  ],
  [
    "activity scalar",
    (r) => (activity(r)["purgeflag"] = {}),
    { reason: "expected a scalar", label: `${T}.activity.responseParam`, field: "purgeflag" },
  ],
  [
    "activity bound",
    (r) => (activity(r)["activityDetails"] = Array.from({ length: 1001 }, () => ({}))),
    {
      reason: "cardinality exceeds audited bound",
      label: `${T}.activity.responseParam.activityDetails`,
    },
  ],
  [
    "window half",
    (r) => delete activity(r)["toDate"],
    { reason: "incomplete activity window", label: `${T}.activity.responseParam` },
  ],
  [
    "window absent with rows",
    (r) => {
      delete activity(r)["toDate"];
      delete activity(r)["fromDate"];
    },
    { reason: "incomplete activity window", label: `${T}.activity.responseParam` },
  ],
  [
    "window date format",
    (r) => (activity(r)["fromDate"] = "SENTINEL"),
    { reason: "invalid date", label: `${T}.activity.responseParam.fromDate` },
  ],
  [
    "window date calendar",
    (r) => (activity(r)["toDate"] = "20260931"),
    { reason: "invalid date", label: `${T}.activity.responseParam.toDate` },
  ],
  [
    "window date number",
    (r) => (activity(r)["fromDate"] = 20260901),
    { reason: "expected a non-empty string", label: `${T}.activity.responseParam.fromDate` },
  ],
  [
    "window reversed",
    (r) => (activity(r)["fromDate"] = "20260930"),
    { reason: "activity window is reversed", label: `${T}.activity.responseParam` },
  ],
  [
    "activity accountNo",
    (r) => delete activity(r)["accountNo"],
    { reason: "expected a non-empty string", label: `${T}.activity.responseParam.accountNo` },
  ],
  [
    "activity currency missing",
    (r) => delete activity(r)["currency"],
    { reason: "expected a non-empty string", label: `${T}.activity.responseParam.currency` },
  ],
  [
    "activity currency",
    (r) => (activity(r)["currency"] = "SENTINEL"),
    { reason: "invalid provider currency", label: `${T}.activity.responseParam.currency` },
  ],
  [
    "current balance",
    (r) => (activity(r)["currentBalance"] = "SENTINEL"),
    {
      reason: "expected an exact decimal",
      label: "json:$.responseParam.activity.responseParam.currentBalance",
    },
  ],
  [
    "row type",
    (r) => (rows(r)[0] = "SENTINEL"),
    { reason: "expected an object", label: ACTIVITY_ROWS },
  ],
  [
    "row key",
    (r) => (rows(r)[0].unexpectedKey = 1),
    { reason: "unknown field", label: ACTIVITY_ROWS, field: "unexpectedKey" },
  ],
  [
    "row missing",
    (r) => delete rows(r)[1].balance,
    { reason: "missing field", label: ACTIVITY_ROWS, field: "balance" },
  ],
  [
    "row scalar",
    (r) => (rows(r)[0].tradeTypeCode = { SENTINEL: 1 }),
    { reason: "expected a scalar", label: ACTIVITY_ROWS, field: "tradeTypeCode" },
  ],
  [
    "row reference",
    (r) => (rows(r)[0].txnReferenceNo = ""),
    { reason: "expected a non-empty string", label: `${ACTIVITY_ROWS}.txnReferenceNo` },
  ],
  [
    "row duplicate",
    (r) => (rows(r)[1].txnReferenceNo = rows(r)[0].txnReferenceNo),
    { reason: "duplicate transaction identity", label: ACTIVITY_ROWS },
  ],
  [
    "row description",
    (r) => (rows(r)[0].description = null),
    { reason: "expected a non-empty string", label: `${ACTIVITY_ROWS}.description` },
  ],
  [
    "row both sides, one zero",
    (r) => (rows(r)[0].credit = "0"),
    { reason: "expected exactly one debit or credit", label: ACTIVITY_ROWS },
  ],
  [
    "row neither side",
    (r) => delete rows(r)[1].credit,
    { reason: "expected exactly one debit or credit", label: ACTIVITY_ROWS },
  ],
  [
    "row signed side",
    (r) => (rows(r)[0].debit = "-1200"),
    { reason: "expected an unsigned side amount", label: `${ACTIVITY_ROWS}.debit` },
  ],
  [
    "row side decimal",
    (r) => (rows(r)[1].credit = "SENTINEL"),
    { reason: "expected an exact decimal", label: `${ACTIVITY_ROWS}.credit` },
  ],
  [
    "row side scale",
    (r) => (rows(r)[0].debit = "1200.5"),
    { reason: "not exactly representable in the currency", label: `${ACTIVITY_ROWS}.debit` },
  ],
  [
    "row side fractional number",
    (r) => (rows(r)[0].debit = 1200.5),
    { reason: "expected an exact decimal", label: `${ACTIVITY_ROWS}.debit` },
  ],
  [
    "row balance",
    (r) => (rows(r)[0].balance = "SENTINEL"),
    { reason: "expected an exact decimal", label: `${ACTIVITY_ROWS}.balance` },
  ],
  [
    "row posting date",
    (r) => (rows(r)[0].postingDate = "SENTINEL"),
    { reason: "invalid date", label: `${ACTIVITY_ROWS}.postingDate` },
  ],
  [
    "row posting date window",
    (r) => (rows(r)[0].postingDate = "20260831"),
    { reason: "outside declared activity window", label: `${ACTIVITY_ROWS}.postingDate` },
  ],
];

describe("SBI Shinsei top balances and activity: one closed category per throw site", () => {
  test("the synthetic fixture itself parses, so every case below isolates one check", () => {
    expect(
      sbiShinseiTopBalancesAndActivity.parse(encode(fixture(TOP)), artifact(TOP)).observations
        .length,
    ).toBeGreaterThan(0);
  });
  for (const [name, mutate, expected] of TOP_CASES)
    test(name, () => expect(top(mutate)).toEqual(expected));
  test("parent run and JSON syntax", () => {
    expect(
      refusal(sbiShinseiTopBalancesAndActivity, TOP, encode(fixture(TOP)), {
        ...artifact(TOP),
        runStatus: "partial",
        runFailureCount: 1,
      }),
    ).toEqual({ reason: "SBI Shinsei observations require a successful failure-free parent run" });
    expect(
      refusal(sbiShinseiTopBalancesAndActivity, TOP, new TextEncoder().encode("{SENTINEL")),
    ).toEqual({ reason: "invalid JSON", label: T });
    // The shared UTF-8 decoder (parsers/util.ts) runs before the parser's own
    // checks, so its refusal is a site of every SBI Shinsei parser.
    for (const [parser, dataset] of [
      [sbiShinseiTopBalancesAndActivity, TOP],
      [sbiShinseiYenDepositAccount, "yen-deposit-account"],
      [sbiShinseiExchangeRate, "exchange-rate"],
    ] as const)
      expect(refusal(parser, dataset, new Uint8Array([0x7b, 0xff, 0x7d]))).toEqual({
        reason: "artifact bytes are not valid UTF-8",
      });
  });
});

describe("SBI Shinsei yen deposit and exchange-rate throw sites", () => {
  const Y = "yen-deposit-account";
  const yen = (mutate: (root: Json) => void) => {
    const root = fixture(Y);
    mutate(root);
    return refusal(sbiShinseiYenDepositAccount, Y, encode(root));
  };
  test("yen deposit", () => {
    expect(
      yen(
        (r) =>
          (r["responseParam"].debitAccountDetails[1] = r["responseParam"].debitAccountDetails[0]),
      ),
    ).toEqual({
      reason: "duplicate provider account identity",
      label: "json:$.responseParam.debitAccountDetails[]",
    });
    expect(yen((r) => (r["responseParam"].tdDetails = [{}]))).toEqual({
      reason: "cardinality exceeds audited bound",
      label: `${Y}.responseParam.tdDetails`,
    });
    expect(
      yen(
        (r) =>
          (r["responseParam"].productDetails[0].tdProductDetail = {
            customerCategoryDetails: [{ customerCategory: ["SENTINEL"], term: [] }],
          }),
      ),
    ).toEqual({
      reason: "expected a scalar",
      label: `${Y}.responseParam.productDetails[].tdProductDetail.customerCategoryDetails[]`,
      field: "customerCategory",
    });
    expect(yen((r) => (r["responseParam"].transactionTime = "SENTINEL"))).toEqual({
      reason: "provider timestamp format is not recognized",
    });
  });
  const X = "exchange-rate";
  const board = (mutate: (root: Json) => void) => {
    const root = fixture(X);
    mutate(root);
    return refusal(sbiShinseiExchangeRate, X, encode(root));
  };
  const RATES = "json:$.responseParam.exchangeRateInformation.responseParam.exchangeRates";
  test("exchange-rate board", () => {
    const info = (r: Json): Json => r["responseParam"].exchangeRateInformation.responseParam;
    expect(board((r) => (info(r)["exchangeRates"] = []))).toEqual({
      reason: "the exchange-rate board is empty",
      label: X,
    });
    // A JPY row is skipped with an issue (1.0.1, ADR 0028); a board left with
    // no quote row is refused, without naming the currency.
    expect(
      board((r) => {
        for (const row of info(r)["exchangeRates"]) row.currency = "JPY";
      }),
    ).toEqual({ reason: "the exchange-rate board has no quote row", label: X });
    // The pair (currency, customerCategory) listed twice; the code is dropped.
    expect(board((r) => (info(r)["exchangeRates"][1].currency = "USD"))).toEqual({
      reason: "the board lists a currency twice in one customerCategory",
      label: `${RATES}[].currency`,
    });
    // The two-digit suffix 1.0.1 assumed is refused by 1.0.2 (ADR 0028,
    // amended) under the category the stored boards showed, without the value.
    expect(board((r) => (info(r)["transactionTime"] = "2099/01/01 00:00:00 01"))).toEqual({
      reason: "provider timestamp format is not recognized",
    });
    expect(board((r) => (r["header"].adapterResultCode = "1"))).toEqual({
      reason: "response was not successful",
      label: X,
    });
    expect(refusal(sbiShinseiExchangeRate, X, new TextEncoder().encode("["))).toEqual({
      reason: "invalid JSON",
      label: X,
    });
  });
});

describe("classifier closure", () => {
  // Every `throw new Error(...)` in the SBI Shinsei parser sources, with each
  // interpolation replaced by a schema-shaped token, must land on a named
  // category: a new throw site without a category fails here.
  const sources = [
    "sbi-shinsei-common.ts",
    "sbi-shinsei-top-balances-and-activity.ts",
    "sbi-shinsei-yen-deposit-account.ts",
    "sbi-shinsei-exchange-rate.ts",
    "sbi-shinsei-balance-summary-and-stage.ts",
    // The shared helpers they import; its one throw is `decodeUtf8`.
    "util.ts",
  ].map((name) =>
    readFileSync(new URL(`../../../packages/parsers/src/parsers/${name}`, import.meta.url), "utf8"),
  );
  const templates = sources.flatMap((source) =>
    [...source.matchAll(/throw new Error\(\s*(`[^`]*`|"[^"]*")/gu)].map((match) => match[1]!),
  );
  test("the parser sources have the throw sites the PR table lists", () => {
    // 19 in common, 8 in the activity parser, 2 in yen deposit, 5 in the
    // board, 2 in the balance summary (ADR 0031), 1 in the shared UTF-8
    // decoder.
    expect(templates).toHaveLength(37);
  });
  test("each throw site maps to a named category, never unclassified", () => {
    for (const template of templates) {
      // A label interpolation becomes a dotted schema path, a text one a word.
      const body = template.slice(1, -1);
      const cut = body.indexOf(": ");
      const message =
        cut < 0
          ? body
          : body.slice(0, cut).replaceAll(/\$\{[^}]+\}/gu, "abc.abc") +
            body.slice(cut).replaceAll(/\$\{[^}]+\}/gu, "abc");
      const category = classifySbiShinseiMessage(message);
      expect(category.reason, template).not.toBe("unclassified");
      expect(category.reason, template).not.toBe("label_unrecognized");
    }
  });
  test("text outside the closed set is refused as a whole", () => {
    expect(classifySbiShinseiMessage("abc: SENTINEL")).toEqual({ reason: "unclassified" });
    expect(classifySbiShinseiMessage("SENTINEL 12,345: invalid date")).toEqual({
      reason: "label_unrecognized",
    });
    expect(classifySbiShinseiMessage("abc: unknown field SENTINEL value")).toEqual({
      reason: "unknown field (field name unrecognized)",
      label: "abc",
    });
    // A provider-chosen key that could carry a value never becomes a field or
    // a label segment: a digit (date, account number, hash) or a currency code.
    for (const key of ["USD", "a20260901", "acct1234567", `k${"0f".repeat(32)}`])
      expect(classifySbiShinseiMessage(`${T}: unknown field ${key}`)).toEqual({
        reason: "unknown field (field name unrecognized)",
        label: T,
      });
    for (const label of [`${T}.USD`, "json:$.a.b1234567", "json:$.rows[1234567].x", "2026-09-01"])
      expect(classifySbiShinseiMessage(`${label}: invalid date`)).toEqual({
        reason: "label_unrecognized",
      });
    expect(
      classifyParserRejection(
        "sony-bank-gross-balance",
        new Error("12,345 JPY: unknown field acct20260901"),
      ),
    ).toEqual({ reason: "unknown field" });
    expect(
      classifyParserRejection("sbi-shinsei-top-balances-and-activity", new TypeError("x")),
    ).toEqual({
      reason: "runtime_TypeError",
    });
    expect(classifyParserRejection("sbi-shinsei-top-balances-and-activity", "SENTINEL")).toEqual({
      reason: "non_error_throw",
    });
    // Other parsers keep the coarse reasons diagnose.ts printed before.
    expect(
      classifyParserRejection("sony-bank-gross-balance", new Error("x: unknown field y")),
    ).toEqual({
      reason: "unknown field",
      field: "y",
    });
  });
});

describe("myjcb-skip-payment-schedule: every throw site is its own closed code (ADR 0005 amendment e)", () => {
  test("each refusal of a synthetic page classifies as the code it threw, and nothing else", () => {
    for (const entry of SKIP_PAYMENT_REFUSAL_CASES) {
      let thrown: unknown;
      try {
        myJcbSkipPaymentSchedule.parse(new TextEncoder().encode(entry.html), entry.meta);
      } catch (error) {
        thrown = error;
      }
      expect(classifyParserRejection("myjcb-skip-payment-schedule", thrown)).toEqual({
        reason: entry.code,
      });
    }
  });
  test("a message that is not one of its codes is not printed", () => {
    expect(
      classifyParserRejection("myjcb-skip-payment-schedule", new Error("架空スキップ店 12,000円")),
    ).toEqual({ reason: "parser_rejected_other" });
    expect(
      classifyParserRejection("myjcb-skip-payment-schedule", new TypeError("x is undefined")),
    ).toEqual({ reason: "runtime_TypeError" });
  });
});

describe("myjcb-skip-payment-schedule: the page's structure in counts and closed names (ADR 0005 amendment i)", () => {
  const shapeOf = (html: string) => skipScheduleShape(new TextEncoder().encode(html));

  test("the stored empty shape reads as the reader expects it", () => {
    const shape = shapeOf(skipPage({ ledgers: [skipLedger(SPAN_SKIP_HEAD, [EMPTY_ROW])] }));
    expect(shape).toEqual({
      utf8: true,
      h1: 2,
      skipH1: 1,
      asOfLikeHeadings: 1,
      ledgers: [
        {
          children: ["div.head", "div.content"],
          headElements: 1,
          head: {
            children: ["div.cell×3"],
            cellsAsExpected: true,
            textAsExpected: true,
          },
          rows: { "item-cell>div.cell.w-100per emptyLabel=true": 1 },
        },
      ],
    });
  });

  test("rows show their structure and never their text", () => {
    const shape = shapeOf(skipPage());
    expect(shape.ledgers[0]!.rows).toEqual({
      "item-cell>div.cell×3 middleBr=1 middle>br": 2,
    });
    const printed = JSON.stringify(shape);
    for (const value of ["架空", "12,000", "3,400", "2026", "ご利用", "スキップ"])
      expect(printed).not.toContain(value);
  });

  test("a head whose cells sit one level down, and a ledger child the reader does not admit, are visible", () => {
    const wrappedHead = SPAN_SKIP_HEAD.replace(
      '<div class="head">',
      '<div class="head"><div class="item-cell">',
    ).replace(/<\/div>$/u, "</div></div>");
    const shape = shapeOf(
      skipPage({
        ledgers: [
          `<div class="detail-list-01">${wrappedHead}${EMPTY_ROW}<div class="provider-chosen-name">x</div></div>`,
        ],
      }),
    );
    expect(shape.ledgers[0]).toEqual({
      children: ["div.head", "div.content", "div"],
      headElements: 1,
      head: { children: ["div.item-cell"], cellsAsExpected: false, textAsExpected: true },
      rows: { "item-cell>div.cell.w-100per emptyLabel=true": 1 },
    });
    expect(JSON.stringify(shape)).not.toContain("provider-chosen-name");
  });

  test("provider text, attribute values, ids, provider classes and unknown tags never reach the line", () => {
    // Synthetic, sensitive-looking values in every place a page can carry them.
    const secrets = [
      "架空商店",
      "12,345",
      "2026/09/30",
      "4980-12",
      "https://shop.example/merchant",
      "acct-9876",
      "data-amount",
      "merchant-name",
      "x-provider",
      "山田",
    ];
    const row = (inner: string) =>
      `<div class="content" id="acct-9876"><div class="item-cell" data-amount="12,345">${inner}</div></div>`;
    const html = skipPage({
      h1: ["ショッピングスキップ払いご利用明細(未確定分)", "架空商店 12,345"],
      asOf: ["2026/09/30時点のショッピングスキップ払いご利用明細 山田"],
      ledgers: [
        `<div class="detail-list-01 merchant-name" title="架空商店">${SPAN_SKIP_HEAD}${row(
          `<div class="cell" title="2026/09/30">2026/09/30</div><div class="cell merchant-name"><a href="https://shop.example/merchant">架空商店</a><br><x-provider data-amount="12,345">4980-12</x-provider></div><div class="cell"><input value="12,345">12,345円</div>`,
        )}${row(`<div class="cell w-100per" data-amount="12,345">山田 架空商店</div>`)}<x-provider class="merchant-name">12,345</x-provider><!-- 架空商店 12,345 --></div>`,
      ],
    });
    const shape = shapeOf(html);
    const printed = JSON.stringify(shape);
    for (const secret of secrets) expect(printed).not.toContain(secret);
    // Every word in the line is a field name, a closed tag or reader class,
    // a closed row label, a boolean or a count.
    const closed = new Set([
      ...["utf8", "h1", "skipH1", "asOfLikeHeadings", "ledgers", "children"],
      ...["headElements", "head", "cellsAsExpected", "textAsExpected", "rows"],
      ...["item-cell", "emptyLabel", "middleBr", "middle", "true", "false", "other"],
      ...["div", "span", "p", "ul", "ol", "li", "dl", "dt", "dd", "br", "a", "button"],
      ...["table", "tr", "td", "th", "form", "input", "h1", "h2", "h3", "h4", "h5", "h6"],
      ...["detail-list-01", "content", "cell", "w-100per", "row", "item-more"],
    ]);
    const words = printed.split(/[{}[\]":,.>×=\s]+/u).filter((word) => word !== "");
    expect(words.filter((word) => !closed.has(word) && !/^\d+$/u.test(word))).toEqual([]);
    // The structure is still visible.
    expect(shape.ledgers[0]!.children).toEqual(["div.head", "div.content×2", "other"]);
    expect(shape.ledgers[0]!.rows).toEqual({
      "item-cell>div.cell×3 middleBr=1 middle>a,br,other": 1,
      "item-cell>div.cell.w-100per emptyLabel=false": 1,
    });
  });

  test("bytes that are not UTF-8 are only that", () => {
    expect(skipScheduleShape(new Uint8Array([0xff, 0xfe]))).toEqual({
      utf8: false,
      h1: 0,
      skipH1: 0,
      asOfLikeHeadings: 0,
      ledgers: [],
    });
  });

  test("a replay hands a MyJCB parser the projection's metadata, and other sources the row's", () => {
    const row = { statement_state: null, period: null };
    const projection = '{"period":"detailMonth-8","statementState":"unknown"}';
    expect(
      replayStatementMetadata({ ...row, source_id: "myjcb", metadata_projection_json: projection }),
    ).toEqual({ statementState: "unknown", period: "detailMonth-8" });
    expect(
      replayStatementMetadata({
        ...row,
        source_id: "sony-bank",
        metadata_projection_json: projection,
      }),
    ).toEqual({ statementState: null, period: null });
    expect(
      replayStatementMetadata({
        source_id: "myjcb",
        statement_state: "unknown",
        period: "detailMonth-8",
        metadata_projection_json: '{"errorCode":"manifest_artifact_ambiguous","period":null}',
      }),
    ).toEqual({ statementState: "unknown", period: "detailMonth-8" });
    expect(
      replayStatementMetadata({ ...row, source_id: "myjcb", metadata_projection_json: null }),
    ).toEqual({ statementState: null, period: null });
  });
});

describe("throw sites", () => {
  test("stack frames only: a frame-shaped provider key in the message is not printed", () => {
    const root = fixture(TOP);
    root["parsers/k.ts:12345:678"] = 1;
    let thrown: unknown;
    try {
      sbiShinseiTopBalancesAndActivity.parse(encode(root), artifact(TOP));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const sites = throwSites(thrown);
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) expect(site).toMatch(/^sbi-shinsei-[a-z-]+\.ts:\d+:\d+$/u);
    expect(sites.join()).not.toContain("12345");
    expect(throwSites("SENTINEL")).toEqual([]);
  });

  test("Windows backslash stack frames name the same parser site", () => {
    const error = new Error("synthetic");
    error.stack =
      "Error: synthetic\n    at parse (C:\\repo\\packages\\parsers\\src\\parsers\\sbi-cash-history-schema.ts:271:20)";
    expect(throwSites(error)).toEqual(["sbi-cash-history-schema.ts:271:20"]);
  });
});

describe("top activity shape summary", () => {
  test("counts shape classes and never carries a value", () => {
    const root = fixture(TOP);
    rows(root)[0].credit = "0";
    rows(root)[1].txnReferenceNo = rows(root)[0].txnReferenceNo;
    overview(root)["savingsDetails"][1].accountNo = overview(root)["savingsDetails"][0].accountNo;
    overview(root)["savingsDetails"][1].balance = "1,234.50";
    root["responseParam"].overview.errorInfo = { statusID: "00000", statusMessage: "Success" };
    const shape = topActivityShape(encode(root));
    expect(shape).toEqual({
      json: true,
      systemResponseTime: "digits14",
      overviewErrorInfo: "explicit_success",
      activityErrorInfo: "absent",
      savings: {
        rows: 2,
        repeatedAccountNo: 1,
        repeatedAccountNoAndCurrency: 0,
        accountNo: { non_empty_string: 2 },
        currency: { iso3: 2 },
        productCode: { non_empty_string: 2 },
        balance: { plain_integer: 1, grouped: 1 },
        yenEqui: { plain_integer: 2 },
      },
      activity: {
        rows: 2,
        fromDate: "compact8",
        toDate: "compact8",
        currentBalance: "plain_integer",
        accountNo: "non_empty_string",
        currency: "iso3",
        sides: { both: 1, credit_only: 1 },
        bothSidesOneZero: 1,
        txnReferenceNo: { non_empty_string: 2 },
        repeatedTxnReferenceNo: 1,
        description: { non_empty_string: 2 },
        postingDate: { compact8: 2 },
        debit: { plain_integer: 1, absent: 1 },
        credit: { plain_integer: 2 },
        balance: { plain_integer: 2 },
      },
    });
    expect(JSON.stringify(shape)).not.toMatch(/SYNTHETIC|JPY|USD|\d{3}/u);
    expect(topActivityShape(new TextEncoder().encode("{"))).toEqual({ json: false });
  });
});

describe("replay selection against the migrated CORE schema", () => {
  let db: D1Database;
  beforeAll(async () => {
    const binding: unknown = await mf.getD1Database("DB");
    if (!binding || typeof binding !== "object" || !("prepare" in binding))
      throw new Error("missing DB");
    db = binding as D1Database;
    await db.exec(LAYER_A_SQL);
    for (const name of layerBMigrations()) await applyMigration(db, name);
    // id, source, dataset, sha (and a key other than `k<id>`): a sealed
    // successful run with one artifact each.
    const artifacts: [number, string, string, string, string?][] = [
      [1, "sbi-shinsei-bank", TOP, "a".repeat(64)],
      [2, "sbi-shinsei-bank", "yen-deposit-account", "b".repeat(64)],
      [3, "sbi-shinsei-bank", TOP, "a".repeat(64)], // the same bytes as 1
      [4, "sony-bank", "balance", "c".repeat(64)],
      [5, "smbc-bank", "balance", "d".repeat(64)],
      [6, "sbi-shinsei-bank", TOP, "e".repeat(64)],
      [7, "myjcb", "credit-schedule", "f".repeat(64)],
      // GLOBAL PASS activity pages (globalPassReplaySelectionSql).
      [8, "global-pass", "globalpass-activity", "1".repeat(64)],
      [9, "global-pass", "globalpass-activity", "2".repeat(64)],
      [10, "global-pass", "globalpass-activity", "3".repeat(64)],
      [11, "global-pass", "globalpass-activity", "1".repeat(64)], // the same bytes as 8
      [12, "global-pass", "globalpass-activity", "4".repeat(64)],
      // Captures of one month for globalPassLatestOkSql: 13 and 15 published,
      // 14 another month published, 16 parsed `ok` but never published.
      [13, "global-pass", "globalpass-activity", "5".repeat(64), "activity-2099-02.html"],
      [14, "global-pass", "globalpass-activity", "6".repeat(64), "activity-2099-01.html"],
      [15, "global-pass", "globalpass-activity", "7".repeat(64), "activity-2099-02.html"],
      [16, "global-pass", "globalpass-activity", "8".repeat(64), "activity-2099-02.html"],
      [17, "sbi-securities", "foreign-cash-balances", "9".repeat(64)],
      [18, "sbi-securities", "foreign-cash-balances", "0".repeat(64)],
      [19, "sbi-securities", "foreign-cash-balances", "9".repeat(64)], // same bytes as 17
      [20, "sbi-securities", "foreign-cash-balances", "a0".repeat(32)],
      [21, "sbi-securities", "foreign-cash-balances", "b0".repeat(32)],
      [22, "sbi-securities", "foreign-trade-records", "c0".repeat(32)],
      [23, "sbi-securities", "foreign-cash-balances", "d0".repeat(32)],
      [24, "sbi-securities", "foreign-cash-balances", "e0".repeat(32)],
    ];
    for (const [id, source, dataset, sha, key] of artifacts)
      await db.batch([
        db.prepare("INSERT OR IGNORE INTO sources (id,provider) VALUES(?,?)").bind(source, source),
        db
          .prepare("INSERT INTO acquisition_sessions(id,external_session_id) VALUES(?,?)")
          .bind(id, `run-${id}`),
        db
          .prepare(
            "INSERT INTO fetch_runs(id,source_id,acquisition_session_id,producer_id,first_recorded_at_ms) VALUES(?,?,?,'collector-r2-importer',1)",
          )
          .bind(id, source, id),
        db.prepare("INSERT INTO fetch_run_reports VALUES(?,'terminal','success',1,1)").bind(id),
        db.prepare("INSERT OR IGNORE INTO raw_objects VALUES(?,10,?)").bind(sha, sha),
        db
          .prepare(
            "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,fetch_unit_id,declared_media_type,fetched_at_ms,recorded_at_ms,sha256,artifact_role) VALUES(?,?,?,?,?,NULL,'application/json',1,1,?,'sanitized_provider_capture')",
          )
          .bind(id, id, source, dataset, key ?? `k${id}`, sha),
        db.prepare("INSERT INTO fetch_run_seals(fetch_run_id,sealed_at_ms) VALUES(?,1)").bind(id),
      ]);
    const run = (
      id: number,
      parser: string,
      version: string,
      status: string,
      error = status === "error" ? "parser_rejected" : null,
    ) =>
      db
        .prepare(
          "INSERT INTO parse_runs(fetch_artifact_id,parser_name,parser_version,parsed_at,status,error) VALUES(?,?,?,'2026-09-10T00:00:00Z',?,?)",
        )
        .bind(id, parser, version, status, error)
        .run();
    await run(1, "sbi-shinsei-top-balances-and-activity", "0.1.0", "error");
    await run(1, "sbi-shinsei-top-balances-and-activity", "0.1.1", "error");
    await run(3, "sbi-shinsei-top-balances-and-activity", "0.1.1", "error");
    await run(6, "sbi-shinsei-top-balances-and-activity", "0.1.1", "error");
    await run(2, "sbi-shinsei-yen-deposit-account", "0.1.0", "error");
    const ok = await run(2, "sbi-shinsei-yen-deposit-account", "0.1.1", "ok");
    await publishParse(db, Number(ok.meta.last_row_id));
    await run(4, "sony-bank-gross-balance", "1.0.0", "error");
    await run(5, "smbc-direct-balance", "1.0.0", "error");
    // A MyJCB skip page: the newest completed projection under the release
    // the processor reads (no `active_releases` row: `legacy-metadata-v1`) is
    // what the replay reads. A newer `error` row and a newer row of another
    // extractor release (a bounded re-extraction) are not the parser's input.
    for (const [id, release, json, status] of [
      [1, "legacy-metadata-v1", '{"period":null,"statementState":null}', "absent"],
      [2, "legacy-metadata-v1", '{"period":"detailMonth-8","statementState":"unknown"}', "ok"],
      [
        3,
        "manifest-metadata-v2",
        '{"mime":null,"period":"detailMonth-9","statementState":"unknown"}',
        "ok",
      ],
      [
        4,
        "legacy-metadata-v1",
        '{"errorCode":"metadata_extraction_failed","mime":null,"period":null,"statementState":null}',
        "error",
      ],
    ] as const)
      await db
        .prepare(
          "INSERT INTO metadata_projections(id,fetch_artifact_id,extractor_release,input_digest,output_json,output_digest,status,created_at) VALUES(?,7,?,?,?,'d',?,'2026-09-10T00:00:00Z')",
        )
        .bind(id, release, `i${id}`, json, status)
        .run();
    await run(7, "myjcb-skip-payment-schedule", "0.1.1", "error");
    // GLOBAL PASS: 8 refused by both versions; 9 refused by 1.0.0 and accepted
    // by 1.1.0; 10 refused by 1.1.0; 11 the bytes of 8 in a newer run, refused;
    // 12 failed for a reason that is not the parser's.
    const gp = "global-pass-activity";
    await run(8, gp, "1.0.0", "error");
    await run(8, gp, "1.1.0", "error");
    await run(9, gp, "1.0.0", "error");
    const accepted = await run(9, gp, "1.1.0", "ok");
    await publishParse(db, Number(accepted.meta.last_row_id));
    await run(10, gp, "1.1.0", "error");
    await run(11, gp, "1.1.0", "error");
    await run(12, gp, "1.1.0", "error", "raw_object_missing");
    for (const id of [13, 14, 15]) {
      if (id === 15) await run(id, gp, "1.1.0", "error");
      const published = await run(id, gp, "1.2.0", "ok");
      await publishParse(db, Number(published.meta.last_row_id));
    }
    await run(16, gp, "1.2.0", "ok");
    const cash = "sbi-foreign-cash-balances";
    for (const id of [17, 18, 19, 20, 21, 23, 24]) {
      const parsed = await run(id, cash, "0.2.1", "ok");
      const parseId = Number(parsed.meta.last_row_id);
      if (id !== 20) await publishParse(db, parseId);
      if (id !== 23)
        await db
          .prepare(
            "INSERT INTO parse_issues(parse_run_id,code,locator,severity,impact,message) VALUES(?,?,?,'error',?,'SENTINEL')",
          )
          .bind(
            parseId,
            id === 24 ? "container_unreadable" : "row_unreadable",
            "json:$.SENTINEL",
            id === 21 ? "none" : "membership",
          )
          .run();
      if (id === 18) {
        const complete = await run(id, cash, "0.2.2", "ok");
        await publishParse(db, Number(complete.meta.last_row_id));
      }
    }
    await run(22, "sbi-foreign-trade-records", "1.0.1", "error");
    // Applying every CORE migration in order is a one-time cost that grows
    // with each migration and crossed the 5 s default hook budget; the budget
    // matches every other schema hook in this suite.
  }, 30_000);
  const select = async (filter: Parameters<typeof replaySelectionSql>[0]) =>
    (await db.prepare(replaySelectionSql(filter)).all<Record<string, unknown>>()).results;

  test("an exact parser name finds its unpublished failures, one per raw object, newest first", async () => {
    const found = await select({ parser: "sbi-shinsei-top-balances-and-activity" });
    expect(found.map((row) => row["id"])).toEqual([6, 3]);
    expect(found[0]).toMatchObject({
      source_id: "sbi-shinsei-bank",
      dataset: TOP,
      parser_name: "sbi-shinsei-top-balances-and-activity",
      mime: "application/json",
      run_status: "success",
      run_failure_count: 0,
      blob_key: "e".repeat(64),
      byte_size: 10,
    });
  });
  test("a published parse removes its failures; other sources stay out", async () => {
    expect(await select({ parser: "sbi-shinsei-yen-deposit-account" })).toEqual([]);
    expect((await select({})).map((row) => [row["id"], row["parser_name"]])).toEqual([
      [22, "sbi-foreign-trade-records"],
      [7, "myjcb-skip-payment-schedule"],
      [6, "sbi-shinsei-top-balances-and-activity"],
      [4, "sony-bank-gross-balance"],
      [3, "sbi-shinsei-top-balances-and-activity"],
    ]);
    expect((await select({ substring: "sony" })).map((row) => row["id"])).toEqual([4]);
  });
  test("an exact cash parser selection includes published membership issues, newest distinct bytes first", async () => {
    const found = await select({ parser: "sbi-foreign-cash-balances" });
    // A later complete publication (18), unpublished parse (20), informational
    // issue (21), complete parse (23), and repeated older raw object (17) stay out.
    expect(found.map((row) => row["id"])).toEqual([24, 19]);
    expect(found[0]).toMatchObject({
      source_id: "sbi-securities",
      dataset: "foreign-cash-balances",
      parser_name: "sbi-foreign-cash-balances",
      byte_size: 10,
    });
    expect(await select({ substring: "sbi-foreign-cash" })).toEqual([]);
    expect((await select({ parser: "sbi-foreign-trade-records" })).map((row) => row["id"])).toEqual(
      [22],
    );
  });
  test("a MyJCB failure is selected with the newest completed projection of the release the processor reads (ADR 0005 amendment i)", async () => {
    const [row] = await select({ parser: "myjcb-skip-payment-schedule" });
    expect(row).toMatchObject({ id: 7, source_id: "myjcb", dataset: "credit-schedule" });
    expect(row!["metadata_projection_json"]).toBe(
      '{"period":"detailMonth-8","statementState":"unknown"}',
    );
    expect(replayStatementMetadata(row as Parameters<typeof replayStatementMetadata>[0])).toEqual({
      statementState: "unknown",
      period: "detailMonth-8",
    });
    // Once the dataset's active release reads another extractor release, the
    // replay reads that release's projection, as the worker's
    // `extractorRelease(active?.metadata_extractor_release)` does.
    await db.batch([
      db.prepare(
        "INSERT INTO parser_releases(release_id,parser_name,semantic_version,code_digest,input_contract_version,output_contract_version,metadata_extractor_release,dependency_digests_json,registered_at) VALUES('r-skip','myjcb-skip-payment-schedule','0.1.1','c','i','o','manifest-metadata-v2','{}','2026-09-10T00:00:00Z')",
      ),
      db.prepare(
        "INSERT INTO active_releases(source_id,dataset,parser_name,release_id,metadata_extractor_release,activated_at) VALUES('myjcb','credit-schedule','myjcb-skip-payment-schedule','r-skip','manifest-metadata-v2','2026-09-10T00:00:00Z')",
      ),
    ]);
    const [active] = await select({ parser: "myjcb-skip-payment-schedule" });
    expect(
      replayStatementMetadata(active as Parameters<typeof replayStatementMetadata>[0]),
    ).toEqual({ statementState: "unknown", period: "detailMonth-9" });
  });
  test("globalpass-activity selects pages whose latest parse was rejected, one per raw object, newest run first", async () => {
    const all = async (filter: Parameters<typeof globalPassReplaySelectionSql>[0]) =>
      (await db.prepare(globalPassReplaySelectionSql(filter)).all<Record<string, unknown>>())
        .results;
    const found = await all({});
    expect(found.map((row) => [row["id"], row["failed_parser_version"]])).toEqual([
      [11, "1.1.0"],
      [10, "1.1.0"],
    ]);
    expect(found[0]).toMatchObject({
      source_id: "global-pass",
      dataset: "globalpass-activity",
      parser_name: "global-pass-activity",
      run_status: "success",
      run_failure_count: 0,
      artifact_key: "k11",
      blob_key: "1".repeat(64),
      byte_size: 10,
      metadata_projection_json: null,
    });
    // A version argument reads that version's latest parse of each artifact.
    expect((await all({ version: "1.0.0" })).map((row) => row["id"])).toEqual([9, 8]);
    expect(await all({ version: "9.9.9" })).toEqual([]);
    // The generic selection still leaves GLOBAL PASS out (REPLAY_SOURCES).
    expect((await select({})).some((row) => row["source_id"] === "global-pass")).toBe(false);
  });
  test("the capture compared with a refused page is the newest other one of its key with a published parse", async () => {
    const lookup = async (id: number, artifactKey: string) =>
      (await db.prepare(globalPassLatestOkSql({ id, artifactKey })!).all<Record<string, unknown>>())
        .results;
    // 16 is the newest of the month but its `ok` parse is unpublished; 14 is another month.
    expect(await lookup(679, "activity-2099-02.html")).toEqual([
      { id: 15, sha256: "7".repeat(64), blob_key: "7".repeat(64), byte_size: 10 },
    ]);
    // The refused artifact itself is never its own comparison.
    expect((await lookup(15, "activity-2099-02.html")).map((row) => row["id"])).toEqual([13]);
    expect(await lookup(679, "activity-2098-12.html")).toEqual([]);
    // The new captures leave the failure selections as they were.
    expect(
      (await db.prepare(globalPassReplaySelectionSql()).all<Record<string, unknown>>()).results.map(
        (row) => row["id"],
      ),
    ).toEqual([11, 10]);
  });
  test("the filter refuses anything but parser-name characters", () => {
    expect(() => replaySelectionSql({ parser: "x' OR '1'='1" })).toThrow(/parser name/u);
    expect(() => replaySelectionSql({ substring: "" })).toThrow(/parser name/u);
  });
});
