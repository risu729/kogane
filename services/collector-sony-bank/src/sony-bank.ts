import { normalizedDate } from "../../../packages/parsers/src/parsers/sbi-strict";
import { contiguousWalletMonths } from "./wallet-months";
import { decodeSonyCsv, SonyCsvDecodeError } from "../../../packages/parsers/src/parsers/sony-csv";
import { decodeUtf8, parseCsv, type CsvWarning } from "../../../packages/parsers/src/parsers/util";
import { failure, SonyBankDiagnostics, SonyBankError } from "./diagnostics";
import type {
  CollectionFailure,
  CoreStep,
  CoreStepOutcome,
  JsonObject,
  RawArtifact,
  SonyBankCredential,
} from "./types";

const ORIGIN = "https://sonybank.jp";
const LOGIN_PAGE = `${ORIGIN}/pages/db/dbca0100/input/`;
const DASHBOARD_PAGE = `${ORIGIN}/pages/da/daya010a/`;
const HISTORY_PAGE = `${ORIGIN}/pages/ea/eaba0600/search/`;
const WALLET_CONFIRM_PAGE = `${ORIGIN}/pages/ja/jada160a/confirm1/`;
const LOGIN_PATH = "/custom-web00/dbca/cust-web/to-customers/login";
const CSRF_PATH = "/custom-web00/dbca/csrf-token/get";
const GROSS_BALANCE_PATH = "/custom-web00/dcba/cust-web/gross-balance/acq";
const HISTORY_PATH = "/custom-web00/eaba/cust-web/ordinary-deposit-transaction-histories";
const HISTORY_PAGER_PATH =
  "/custom-web00/eaba/cust-web/ordinary-deposit-transaction-histories-pager";
const HISTORY_CSV_PATH = "/custom-web00/eaba/ordinary-deposit-transaction-histories/csv/load";
const WALLET_SSO_PATH = "/custom-web00/jada/debit-sso/login-usage-dtl-inq";
/**
 * The first posting date the document query asks for: observed to be accepted,
 * and before the account's first foreign-deposit entry
 * (docs/sources/sony-bank.md, "Document pages and query range").
 */
const DOCUMENT_HISTORY_START = "2001-12-24";
/** The document page's own page size. */
const DOCUMENT_PAGE_SIZE = 10;
/** A bound on this collector, which holds every PDF in memory until it is stored. */
const MAX_DOCUMENTS = 100;
const WALLET_GATEWAY_URL = "https://igw.sonybank.jp/vcfb/vcfb02001";
const WALLET_CARD_ORIGIN = "https://dc.sonybank.jp";
const PAGE_SIZE = 3;
const MAX_HISTORY_PAGES = 1_000;
const WALLET_MONTH_INTERVAL_MS = 10_250;
const FOREIGN_CURRENCY_CODES = [
  "USD",
  "EUR",
  "GBP",
  "AUD",
  "NZD",
  "CAD",
  "CHF",
  "HKD",
  "ZAR",
  "SEK",
] as const;

interface RawJsonResponse {
  rawText: string;
  json: JsonObject;
}

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RequestContext {
  area: "db" | "da" | "ea" | "ja" | "aa";
  revision: string;
  pageUrl: string;
  screenId: string;
  eventId: string;
  providerKey?: string;
  currency?: string;
  page?: number;
}

export interface SonyBankCollection {
  artifacts: RawArtifact[];
  transactionCount: number;
  supplements: Supplement[];
}

export interface Supplement {
  kind: "realised-gains" | "documents";
  window: { from: string | null; to: string | null };
  artifacts: RawArtifact[];
  failures: CollectionFailure[];
}

/**
 * The core steps of one session, in the order they run (ADR 0099, amendment
 * 2026-11-18). `retained-history` runs only when retained history is requested.
 * Each step is all-or-nothing: its artifacts exist only once every request of
 * the step, across all eleven currencies, has been validated.
 */
const CORE_STEPS: readonly CoreStep[] = [
  "login",
  "gross-balance",
  "monthly-history",
  "retained-history",
  "wallet",
];

/**
 * What a core collection had finished when it stopped. A caller passes an
 * empty one in; `collectSonyBank` appends each step's artifacts only after that
 * step completed, named exactly as a complete run names them, and on a throw
 * records the step that was running and the planned steps it never reached.
 * The thrown error itself is unchanged.
 */
export interface CoreProgress {
  readonly completed: CoreStep[];
  readonly artifacts: RawArtifact[];
  /** Set only when a core step threw. */
  stopped?: CoreStepOutcome;
  /** The canonical history's yen total, known once the step owning it finished. */
  transactionCount: number | null;
}

export function coreProgress(): CoreProgress {
  return { completed: [], artifacts: [], transactionCount: null };
}

interface HistoryCollection {
  pages: RawJsonResponse[];
  transactionCount: number;
}

interface WalletMonth {
  value: string;
  label: string;
  submitName: string;
}

export class CookieBag {
  readonly #values = new Map<string, string>();

  absorb(headers: Headers): void {
    const extended = headers as Headers & { getSetCookie?: () => string[] };
    const sources = (extended.getSetCookie?.() ?? [headers.get("set-cookie")]).flatMap((value) =>
      splitSetCookie(value),
    );
    for (const source of sources) {
      const pair = source.split(";", 1)[0]?.trim();
      const separator = pair?.indexOf("=") ?? -1;
      if (!pair || separator <= 0) continue;
      this.#values.set(pair.slice(0, separator), pair.slice(separator + 1));
    }
  }

  header(): string {
    return [...this.#values].map(([name, value]) => `${name}=${value}`).join("; ");
  }

  names(): string[] {
    return [...this.#values.keys()].sort();
  }
}

export function splitSetCookie(value: string | null): string[] {
  if (!value) return [];
  return value.split(/,(?=\s*[^;,=\s]+=[^;,]*)/gu);
}

export function parseCredential(value: string): SonyBankCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("SONY_BANK_CREDENTIAL_JSON must be valid JSON");
  }
  if (!isObject(parsed)) {
    throw new Error("SONY_BANK_CREDENTIAL_JSON must be an object");
  }
  const branchNum = parsed.branchNum;
  const accountNum = parsed.accountNum;
  const loginPwd = parsed.loginPwd;
  if (
    typeof branchNum !== "string" ||
    !/^\d{3}$/u.test(branchNum) ||
    typeof accountNum !== "string" ||
    !/^\d{7}$/u.test(accountNum) ||
    typeof loginPwd !== "string" ||
    loginPwd.length === 0
  ) {
    throw new Error("Sony Bank credential fields are invalid");
  }
  return { branchNum, accountNum, loginPwd };
}

export async function collectSonyBank(options: {
  credential: SonyBankCredential;
  from: string;
  to: string;
  fetcher?: Fetcher;
  runId?: string;
  /** Told each stage as it starts and ends (`trace.setStage`, ADR 0135). */
  onStage?: (stage: string | undefined) => void;
  includeRetainedHistory?: boolean;
  includeSupplementaryData?: boolean;
  /** Receives each finished core step's artifacts; see {@link CoreProgress}. */
  progress?: CoreProgress;
}): Promise<SonyBankCollection> {
  const fetcher = options.fetcher ?? fetch;
  const diagnostics = new SonyBankDiagnostics(options.runId, options.onStage);
  const client = new SonyBankClient(fetcher, options.credential, diagnostics);
  const progress = options.progress ?? coreProgress();
  let step: CoreStep = "login";
  const finish = (artifacts: readonly RawArtifact[]) => {
    progress.completed.push(step);
    progress.artifacts.push(...artifacts);
  };
  let core: { artifacts: RawArtifact[]; transactionCount: number };
  try {
    await diagnostics.stage("login", () => client.login());
    finish([]);

    step = "gross-balance";
    const gross = await diagnostics.stage("gross-balance", async () =>
      client.requestJson(
        GROSS_BALANCE_PATH,
        { branchNum: options.credential.branchNum, accountNum: options.credential.accountNum },
        {
          area: "da",
          revision: await client.revision("da"),
          pageUrl: DASHBOARD_PAGE,
          screenId: "DAYA010AM1f",
          eventId: "DAYA010AM1fE13",
        },
      ),
    );
    const grossArtifact: RawArtifact = {
      dataset: "gross-balance",
      filename: "gross-balance.json",
      mediaType: "application/json",
      body: gross.rawText,
    };
    finish([grossArtifact]);

    step = "monthly-history";
    const monthly = await collectHistoryRange(client, diagnostics, options.from, options.to);
    // With retained history requested, the month window's files carry the
    // `monthly-` prefix, which no parser dataset selects, whether or not the
    // retained step later finishes: a canonical history name always means the
    // retained range (ADR 0099).
    const monthlyArtifacts = options.includeRetainedHistory
      ? monthly.artifacts.map((artifact) => ({
          ...artifact,
          filename: `monthly-${artifact.filename}`,
        }))
      : monthly.artifacts;
    finish(monthlyArtifacts);
    if (!options.includeRetainedHistory) progress.transactionCount = monthly.transactionCount;

    let retained: Awaited<ReturnType<typeof collectHistoryRange>> | null = null;
    if (options.includeRetainedHistory) {
      step = "retained-history";
      retained = await collectHistoryRange(client, diagnostics, undefined, options.to);
      finish(retained.artifacts);
      progress.transactionCount = retained.transactionCount;
    }
    const history = retained ?? monthly;

    step = "wallet";
    const wallet = await diagnostics.stage("wallet", () => client.walletHistory());
    const walletArtifacts: RawArtifact[] = wallet.months.map((month) => ({
      dataset: `wallet-history-${month.value.slice(0, 6)}`,
      filename: `wallet-history-${month.value.slice(0, 4)}-${month.value.slice(4, 6)}.html`,
      mediaType: "text/html; charset=UTF-8",
      body: month.html,
    }));
    // WALLET is the last step: once it returns, the core run is complete and
    // `progress` is no longer read.
    core = {
      artifacts: [
        grossArtifact,
        ...history.artifacts,
        ...(retained ? monthlyArtifacts : []),
        ...walletArtifacts,
        {
          dataset: "collection-summary",
          filename: "collection-summary.json",
          mediaType: "application/json",
          body: JSON.stringify({
            schemaVersion: "sony-bank-collection-summary-v2",
            window: { from: retained ? null : options.from, to: options.to },
            monthlyWindow: { from: options.from, to: options.to },
            transactionCount: history.transactionCount,
            pageCount: history.pageCount,
            foreignCurrencyCount: FOREIGN_CURRENCY_CODES.length,
            foreignTransactionCount: history.foreignTransactionCount,
            foreignPageCount: history.foreignPageCount,
            walletMonthCount: wallet.months.length,
            cookieNames: client.cookieNames(),
          }),
        },
      ],
      transactionCount: history.transactionCount,
    };
  } catch (error) {
    const planned = CORE_STEPS.filter(
      (entry) => entry !== "retained-history" || options.includeRetainedHistory === true,
    );
    progress.stopped = {
      completed: [...progress.completed],
      failed: step,
      notAttempted: planned.slice(planned.indexOf(step) + 1),
    };
    throw error;
  }
  const { artifacts } = core;
  const supplements: Supplement[] = [];
  if (options.includeSupplementaryData) {
    for (const kind of ["realised-gains", "documents"] as const) {
      const supplementaryArtifacts: RawArtifact[] = [];
      const failures: CollectionFailure[] = [];
      tellStage(options.onStage, kind);
      try {
        if (kind === "realised-gains") await client.realisedGains(supplementaryArtifacts);
        else await client.deliveredDocuments(options.to, supplementaryArtifacts);
      } catch (error) {
        failures.push(failure(kind, error));
      }
      supplements.push({
        kind,
        window:
          kind === "documents"
            ? { from: DOCUMENT_HISTORY_START, to: options.to }
            : { from: null, to: null },
        artifacts: supplementaryArtifacts,
        failures,
      });
    }
    tellStage(options.onStage, undefined);
  }
  return { artifacts, transactionCount: core.transactionCount, supplements };
}

/** Names the supplement a trace line belongs to; observability never throws into a run. */
function tellStage(
  onStage: ((stage: string | undefined) => void) | undefined,
  stage: string | undefined,
): void {
  try {
    onStage?.(stage);
  } catch {
    /* Observability must not change the run's result. */
  }
}

async function collectHistoryRange(
  client: SonyBankClient,
  diagnostics: SonyBankDiagnostics,
  from: string | undefined,
  to: string,
) {
  const history = await diagnostics.stage("history", () => client.history("JPY", from, to), {
    currency: "JPY",
  });
  const csv =
    history.transactionCount > 0
      ? await diagnostics.stage(
          "history-csv",
          () => client.historyCsv("JPY", from, to, history.transactionCount),
          { currency: "JPY", transactionCount: history.transactionCount },
        )
      : null;
  if (!csv)
    diagnostics.record("EABA0600S1fE12:JPY", "skipped", {
      transactionCount: 0,
      reason: "zero_transactions",
    });
  const foreign = [];
  let foreignTransactionCount = 0;
  for (const currency of FOREIGN_CURRENCY_CODES) {
    const currencyHistory = await diagnostics.stage(
      "history",
      () => client.history(currency, from, to),
      { currency },
    );
    const currencyCsv =
      currencyHistory.transactionCount > 0
        ? await diagnostics.stage(
            "history-csv",
            () => client.historyCsv(currency, from, to, currencyHistory.transactionCount),
            { currency, transactionCount: currencyHistory.transactionCount },
          )
        : null;
    if (!currencyCsv)
      diagnostics.record(`EABA0600S1fE12:${currency}`, "skipped", {
        transactionCount: 0,
        reason: "zero_transactions",
      });
    foreignTransactionCount += currencyHistory.transactionCount;
    foreign.push({ currency, history: currencyHistory, csv: currencyCsv });
  }
  const artifacts: RawArtifact[] = [
    ...history.pages.map((page, index) => ({
      dataset: `yen-history-page-${String(index + 1).padStart(4, "0")}`,
      filename: `yen-history-page-${String(index + 1).padStart(4, "0")}.json`,
      mediaType: "application/json",
      body: page.rawText,
    })),
    ...(csv
      ? [
          {
            dataset: "yen-history-csv",
            filename: "yen-history.csv",
            mediaType: csv.mediaType,
            body: csv.body,
          },
        ]
      : []),
    ...foreign.flatMap(({ currency, history: currencyHistory, csv: currencyCsv }) => [
      ...currencyHistory.pages.map((page, index) => ({
        dataset: `foreign-history-${currency.toLowerCase()}-page-${String(index + 1).padStart(4, "0")}`,
        filename: `foreign-history-${currency.toLowerCase()}-page-${String(index + 1).padStart(4, "0")}.json`,
        mediaType: "application/json",
        body: page.rawText,
      })),
      ...(currencyCsv
        ? [
            {
              dataset: `foreign-history-${currency.toLowerCase()}-csv`,
              filename: `foreign-history-${currency.toLowerCase()}.csv`,
              mediaType: currencyCsv.mediaType,
              body: currencyCsv.body,
            },
          ]
        : []),
    ]),
  ];
  return {
    artifacts,
    transactionCount: history.transactionCount,
    pageCount: history.pages.length,
    foreignTransactionCount,
    foreignPageCount: foreign.reduce((count, entry) => count + entry.history.pages.length, 0),
  };
}

class SonyBankClient {
  readonly #cookies = new CookieBag();
  #csrf = "";
  readonly #revisions = new Map<string, string>();
  private readonly fetcher: Fetcher;

  constructor(
    fetcher: Fetcher,
    private readonly credential: SonyBankCredential,
    private readonly diagnostics: SonyBankDiagnostics,
  ) {
    this.fetcher = (input, init) => fetcher(input, init);
  }

  private async request(
    operation: string,
    input: string | URL | Request,
    init?: RequestInit,
    metadata: { currency?: string; page?: number } = {},
  ): Promise<Response> {
    const started = Date.now();
    this.diagnostics.record(operation, "started", { ...metadata, phase: "request" });
    let response: Response;
    try {
      response = await this.fetcher(input, init);
    } catch {
      this.diagnostics.record(operation, "failed", {
        ...metadata,
        phase: "request",
        reason: "network_error",
        durationMs: Date.now() - started,
      });
      throw new SonyBankError(operation, undefined, 0, "network_error");
    }
    this.diagnostics.record(operation, response.ok ? "completed" : "failed", {
      ...metadata,
      phase: "request",
      httpStatus: response.status,
      durationMs: Date.now() - started,
      ...(response.ok ? {} : { reason: "http_error" }),
    });
    return response;
  }

  async login(): Promise<void> {
    const page = await this.request("login-page", LOGIN_PAGE, { redirect: "follow" });
    if (!page.ok) {
      throw new SonyBankError("login-page", page.status);
    }
    this.#cookies.absorb(page.headers);

    const dbRevision = await this.revision("db");
    const csrfResponse = await this.requestJson(
      CSRF_PATH,
      {},
      {
        area: "db",
        revision: dbRevision,
        pageUrl: LOGIN_PAGE,
        screenId: "DBCA0100I1f",
        eventId: "DBCA5700C1fE99",
      },
      false,
    );
    assertNoErrors("csrf", csrfResponse.json);
    if (!this.#csrf || !this.#cookies.names().includes("FSID")) {
      throw new Error("Sony Bank did not issue CSRF and FSID");
    }

    const login = await this.requestJson(LOGIN_PATH, this.credential, {
      area: "db",
      revision: dbRevision,
      pageUrl: LOGIN_PAGE,
      screenId: "DBCA0100I1f",
      eventId: "DBCA0100I1fE15",
      providerKey: "CustomAuth",
    });
    assertNoErrors("login", login.json);
    if (!Array.isArray(login.json.accountInfo) || login.json.accountInfo.length === 0) {
      throw new Error("Sony Bank login returned no account information");
    }
  }

  async revision(area: "db" | "da" | "ea" | "ja" | "aa"): Promise<string> {
    const cached = this.#revisions.get(area);
    if (cached) return cached;
    const response = await this.request(
      `revision-${area}`,
      `${ORIGIN}/pages/config/revisions/${area}/revision.json`,
      { headers: { accept: "application/json" } },
    );
    if (!response.ok) {
      throw new SonyBankError(`revision-${area}`, response.status);
    }
    const value = (await response.text()).trim();
    if (!/^\d+$/u.test(value)) {
      throw new Error(`Sony Bank ${area} revision is invalid`);
    }
    const revision = `revision-${value}`;
    this.#revisions.set(area, revision);
    return revision;
  }

  async requestJson(
    path: string,
    body: JsonObject | SonyBankCredential,
    context: RequestContext,
    includeCsrf = true,
  ): Promise<RawJsonResponse> {
    const headers = this.headers(context, includeCsrf);
    const response = await this.request(
      context.eventId,
      `${ORIGIN}${path}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "manual",
      },
      context,
    );
    this.#cookies.absorb(response.headers);
    const nextCsrf = response.headers.get("bff-csrf");
    if (nextCsrf) this.#csrf = nextCsrf;
    const rawText = await response.text();
    if (!response.ok) {
      throw new SonyBankError(context.eventId, response.status, errorCodeCount(rawText));
    }
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new SonyBankError(context.eventId, response.status, 0, "response_invalid");
    }
    if (!isObject(json)) {
      throw new SonyBankError(context.eventId, response.status, 0, "response_invalid");
    }
    assertNoErrors(context.eventId, json);
    return { rawText, json };
  }

  async history(
    currency: string,
    from: string | undefined,
    to: string,
  ): Promise<HistoryCollection> {
    const revision = await this.revision("ea");
    const pages: RawJsonResponse[] = [];
    let acquisitionStart = 1;
    let declaredTotal: number | null = null;

    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex += 1) {
      const first = pageIndex === 0;
      const page = await this.requestJson(
        first ? HISTORY_PATH : HISTORY_PAGER_PATH,
        {
          branchNum: this.credential.branchNum,
          accountNum: this.credential.accountNum,
          ...(first
            ? { currencyCdInq: currency }
            : { ...(from === undefined ? {} : { currencyCdInq: "" }), currencyCd: currency }),
          ...(from === undefined ? {} : { inquiryStrtdtCat: from }),
          inquiryEnddtCat: to,
          maximumAcqCnt: PAGE_SIZE,
          acquisitionStrtCnt: acquisitionStart,
          sortSelect: from === undefined ? "00002" : "00001",
          detailDispSg: "1",
        },
        {
          area: "ea",
          revision,
          pageUrl: HISTORY_PAGE,
          screenId: "EABA0600S1f",
          eventId: first ? "EABA0600S1fE10" : "EABA0600S1fE11",
          currency,
          page: pageIndex + 1,
        },
      );
      pages.push(page);
      const pageInfo = validateHistoryPage(page.json, pageIndex, declaredTotal);
      this.diagnostics.record(first ? "EABA0600S1fE10" : "EABA0600S1fE11", "completed", {
        currency,
        page: pageIndex + 1,
        rowCount: pageInfo.rowCount,
        transactionCount: pageInfo.total,
      });
      declaredTotal = pageInfo.total;
      if (pageInfo.terminal) {
        this.diagnostics.record("history", "completed", {
          currency,
          transactionCount: declaredTotal,
          pageCount: pages.length,
        });
        return {
          pages,
          transactionCount: declaredTotal,
        };
      }
      acquisitionStart += PAGE_SIZE;
    }
    throw new SonyBankError("EABA0600S1fE10", undefined, 0, "history_page_limit_exceeded");
  }

  async historyCsv(
    currency: string,
    from: string | undefined,
    to: string,
    expectedCount: number,
  ): Promise<{ body: ArrayBuffer; mediaType: string }> {
    const context: RequestContext = {
      area: "ea",
      revision: await this.revision("ea"),
      pageUrl: HISTORY_PAGE,
      screenId: "EABA0600S1f",
      eventId: "EABA0600S1fE12",
    };
    const response = await this.request(
      `${context.eventId}:${currency}`,
      `${ORIGIN}${HISTORY_CSV_PATH}`,
      {
        method: "POST",
        headers: this.headers(context, true),
        body: JSON.stringify({
          branchNum: this.credential.branchNum,
          accountNum: this.credential.accountNum,
          currencyCd: currency,
          ...(from === undefined ? {} : { inquiryStrtdtCat: from }),
          inquiryEnddtCat: to,
          sortSelect: from === undefined ? "00002" : "00001",
          detailDispSg: "1",
        }),
        redirect: "manual",
      },
    ).catch((error: unknown) => {
      throw new SonyBankError(
        `${context.eventId}:${currency}`,
        error instanceof SonyBankError ? error.httpStatus : undefined,
        0,
        "history_csv_missing_with_transactions",
      );
    });
    this.#cookies.absorb(response.headers);
    const nextCsrf = response.headers.get("bff-csrf");
    if (nextCsrf) this.#csrf = nextCsrf;
    if (!response.ok) {
      const body = await response.text();
      throw new SonyBankError(
        `${context.eventId}:${currency}`,
        response.status,
        errorCodeCount(body),
        "history_csv_missing_with_transactions",
      );
    }
    const body = await response.arrayBuffer();
    const mediaType = response.headers.get("content-type") ?? "application/octet-stream";
    assertHistoryCsvCount(body, mediaType, currency, expectedCount);
    return {
      body,
      mediaType,
    };
  }

  async realisedGains(artifacts: RawArtifact[]): Promise<void> {
    const context: RequestContext = {
      area: "ea",
      revision: await this.revision("ea"),
      pageUrl: `${ORIGIN}/pages/ea/eada110a/`,
      screenId: "EADA110AS1f",
      eventId: "EADA110AS1fE01",
    };
    const summary = await this.requestJson(
      "/custom-web00/eada/eada110as1g/e10",
      {
        branchNum: this.credential.branchNum,
        accountNum: this.credential.accountNum,
      },
      context,
    );
    artifacts.push({
      dataset: "realised-gains-response",
      filename: "realised-gains-response.json",
      mediaType: "application/json",
      body: summary.rawText,
      unitKey: "realised-evidence",
    });
    const years = [summary.json.rliztnPrftLsCy, summary.json.rliztnPrftLsLy];
    if (
      years.some((year) => typeof year !== "string" || !/^\d{4}$/u.test(year)) ||
      Number(years[0]) !== Number(years[1]) + 1
    )
      throw new SonyBankError("realised-gains", undefined, 0, "realised_gains_invalid");
    const expected = countValue(summary.json.totalDtlGrsCnt);
    if (
      expected === null ||
      summary.json.totalDtlStartYr !== years[1] ||
      summary.json.totalDtlEndYr !== years[0]
    )
      throw new SonyBankError("realised-gains", undefined, 0, "realised_gains_invalid");
    const csv = await this.binary(
      "/custom-web00/eada/cust-web/foreign-currency-profit-loss/situation-inquiry/download",
      {
        branchNum: this.credential.branchNum,
        accountNum: this.credential.accountNum,
        totalDtlStartYr: years[1],
        totalDtlEndYr: years[0],
      },
      { ...context, eventId: "EADA110AS1fE12" },
    );
    let rows: string[][];
    try {
      let text: string;
      try {
        text = decodeUtf8(new Uint8Array(csv.body));
      } catch {
        text = new TextDecoder("shift-jis", { fatal: true }).decode(csv.body);
      }
      const warnings: CsvWarning[] = [];
      rows = parseCsv(text, warnings);
      if (warnings.length > 0) throw new Error("csv_shape");
    } catch {
      throw new SonyBankError("realised-gains", undefined, 0, "realised_gains_csv_invalid");
    }
    const header = [
      "お取り引き日",
      "商品",
      "契約番号",
      "明細番号",
      "通貨",
      "摘要",
      "入金額",
      "出金額",
      "残高",
      "適用レート",
      "取引円換算額",
      "特約レート",
      "為替差損益",
      "平均購入レート",
      "利息円貨額",
    ];
    if (
      rows.length - 1 !== expected ||
      rows.some((row) => row.length !== 15) ||
      header.some((cell, i) => rows[0]?.[i] !== cell)
    )
      throw new SonyBankError("realised-gains", undefined, 0, "realised_gains_csv_invalid");
    artifacts.push({
      dataset: "realised-gains-csv",
      filename: "realised-gains.csv",
      mediaType: csv.mediaType,
      body: csv.body,
      unitKey: "realised-evidence",
    });
    for (const year of years)
      artifacts.push({
        dataset: "realised-gains",
        filename: `realised-gains-${String(year)}.json`,
        mediaType: "application/json",
        body: summary.rawText,
        unitKey: `realised-year-${String(year)}`,
      });
  }

  async deliveredDocuments(to: string, artifacts: RawArtifact[]): Promise<void> {
    const context: RequestContext = {
      area: "aa",
      revision: await this.revision("aa"),
      pageUrl: `${ORIGIN}/pages/aa/dbba1800/`,
      screenId: "DBBA1800S1f",
      eventId: "DBBA1800S1fE11",
    };
    const rows: unknown[] = [];
    let total: number | undefined;
    for (let page = 1; total === undefined || rows.length < total; page += 1) {
      const list = await this.requestJson(
        "/custom-web00/dbba/delive-doc/inquiry/cust",
        {
          branchNum: this.credential.branchNum,
          accountNum: this.credential.accountNum,
          productTyp: "01",
          browseTyp: "0",
          searchStartDt: DOCUMENT_HISTORY_START,
          searchEndDt: to,
          maxCnt: DOCUMENT_PAGE_SIZE,
          startCnt: rows.length + 1,
        },
        page === 1 ? context : { ...context, eventId: "DBBA1800S1fE13" },
      );
      artifacts.push({
        dataset: "delivered-documents",
        filename:
          page === 1
            ? "delivered-documents.json"
            : `delivered-documents-${String(page).padStart(4, "0")}.json`,
        mediaType: "application/json",
        body: list.rawText,
      });
      const pageRows = list.json.deliveryDocInfo;
      const count = countValue(list.json.extractionAgrCnt);
      total ??= count ?? undefined;
      // Every page states the same total and holds exactly the rows it should:
      // a full page, or what is left on the last one.
      if (
        !Array.isArray(pageRows) ||
        total === undefined ||
        count !== total ||
        total > MAX_DOCUMENTS ||
        pageRows.length !== countValue(list.json.returnCnt) ||
        pageRows.length !== Math.min(DOCUMENT_PAGE_SIZE, total - rows.length)
      )
        throw new SonyBankError("delivered-documents", undefined, 0, "document_list_incomplete");
      rows.push(...(pageRows as unknown[]));
    }
    // Validate the whole list before the first download. The set retains
    // the provider order used to name the artifacts and their fetch units.
    const documentNumbers = new Set<number>();
    for (const value of rows) {
      if (
        !isObject(value) ||
        value.deliveryDocTyp !== "20" ||
        !Number.isSafeInteger(value.deliveryDocNum) ||
        Number(value.deliveryDocNum) < 0 ||
        documentNumbers.has(Number(value.deliveryDocNum))
      )
        throw new SonyBankError("delivered-documents", undefined, 0, "document_list_invalid");
      documentNumbers.add(Number(value.deliveryDocNum));
    }
    for (const [index, deliveryDocNum] of [...documentNumbers].entries()) {
      const pdf = await this.binary(
        "/custom-web00/dbba/delivery-documents/pdf-download",
        {
          branchNumber: this.credential.branchNum,
          accountNumber: this.credential.accountNum,
          deliveryDocNum,
        },
        { ...context, eventId: "DBBA1800S1fE12" },
      );
      if (
        pdf.body.byteLength < 5 ||
        pdf.body.byteLength > 1024 * 1024 ||
        new TextDecoder().decode(new Uint8Array(pdf.body, 0, 5)) !== "%PDF-"
      )
        throw new SonyBankError("delivered-documents", undefined, 0, "document_pdf_invalid");
      artifacts.push({
        dataset: "delivered-document-pdf",
        filename: `delivered-document-${String(index + 1).padStart(4, "0")}.pdf`,
        unitKey: `delivered-document-${String(index + 1).padStart(4, "0")}`,
        mediaType: "application/pdf",
        body: pdf.body,
      });
    }
  }

  private async binary(
    path: string,
    body: JsonObject,
    context: RequestContext,
  ): Promise<{ body: ArrayBuffer; mediaType: string }> {
    const response = await this.request(context.eventId, `${ORIGIN}${path}`, {
      method: "POST",
      headers: this.headers(context, true),
      body: JSON.stringify(body),
      redirect: "manual",
    });
    this.#cookies.absorb(response.headers);
    const nextCsrf = response.headers.get("bff-csrf");
    if (nextCsrf) this.#csrf = nextCsrf;
    if (!response.ok) throw new SonyBankError(context.eventId, response.status);
    return {
      body: await response.arrayBuffer(),
      mediaType: response.headers.get("content-type") ?? "application/octet-stream",
    };
  }

  async walletHistory(): Promise<{
    months: Array<WalletMonth & { html: string }>;
  }> {
    const sso = await this.requestJson(
      WALLET_SSO_PATH,
      {
        branchNum: this.credential.branchNum,
        accountNum: this.credential.accountNum,
        debitSSOTransactionType: "10",
        serviceId: "DAYA070Ao",
        buttonId: "021",
      },
      {
        area: "ja",
        revision: await this.revision("ja"),
        pageUrl: WALLET_CONFIRM_PAGE,
        screenId: "JADA160AC5f",
        eventId: "JADA160AC5fE01",
      },
    );
    const messageCheck = sso.json.debitSsoBinDat;
    if (typeof messageCheck !== "string" || messageCheck.length === 0) {
      throw new Error("Sony Bank WALLET SSO returned no message");
    }

    const gatewayResponse = await this.request("wallet-gateway", WALLET_GATEWAY_URL, {
      method: "POST",
      headers: {
        accept: "text/html",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ MessageCheck: messageCheck }),
      redirect: "manual",
    });
    if (!gatewayResponse.ok) {
      throw new SonyBankError("wallet-gateway", gatewayResponse.status);
    }
    const gatewayHtml = await responseText(gatewayResponse);
    const r01 = hiddenInputValue(gatewayHtml, "r01");
    const cc = hiddenInputValue(gatewayHtml, "cc");
    const action = formAction(gatewayHtml, "tisdcform");
    if (!r01 || !cc || !action) {
      throw new Error("Sony Bank WALLET gateway response was invalid");
    }

    const walletCookies = new CookieBag();
    let page = await this.request("wallet-statement", new URL(action, WALLET_CARD_ORIGIN), {
      method: "POST",
      headers: {
        accept: "text/html",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ r01, cc }),
      redirect: "manual",
    });
    walletCookies.absorb(page.headers);
    let html = await responseText(page);
    assertWalletPage(page.status, html);
    let walletPageUrl = page.url || new URL(action, WALLET_CARD_ORIGIN).href;

    const months = walletMonths(html);
    if (months.length === 0) {
      throw new Error("Sony Bank WALLET returned an invalid month list");
    }
    const artifacts: Array<WalletMonth & { html: string }> = [];
    for (const month of months) {
      if (artifacts.length > 0) {
        await delay(WALLET_MONTH_INTERVAL_MS);
        const state = walletMonthRequest(html, month);
        const headers = new Headers({
          accept: "text/html",
          "content-type": "application/x-www-form-urlencoded",
          origin: WALLET_CARD_ORIGIN,
          referer: walletPageUrl,
        });
        const cookie = walletCookies.header();
        if (cookie) headers.set("cookie", cookie);
        page = await this.request("wallet-statement", new URL(state.action, WALLET_CARD_ORIGIN), {
          method: "POST",
          headers,
          body: state.body,
          redirect: "manual",
        });
        walletCookies.absorb(page.headers);
        if (!page.ok) {
          throw new SonyBankError("wallet-statement", page.status);
        }
        html = await responseText(page);
        walletPageUrl = page.url || new URL(state.action, WALLET_CARD_ORIGIN).href;
        assertWalletPage(page.status, html);
      }
      if (selectedWalletMonth(html, months) !== month.value) {
        throw new Error("Sony Bank WALLET selected month mismatch");
      }
      artifacts.push({ ...month, html: sanitizeWalletHtml(html) });
      this.diagnostics.record("wallet-statement", "completed", {
        page: artifacts.length,
        pageCount: months.length,
      });
    }
    return { months: artifacts };
  }

  cookieNames(): string[] {
    return this.#cookies.names();
  }

  private headers(context: RequestContext, includeCsrf: boolean): Headers {
    const headers = new Headers({
      accept: "application/json",
      "content-type": "application/json",
      "FBaaS-Message-Locale": "ja",
      "FBaaS-Request-Biz-Hd-Common": JSON.stringify({
        screenId: context.screenId,
        eventId: context.eventId,
      }),
      "FBaaS-Revision": context.revision,
      "FBaaS-SS": context.area,
      "FBaaS-URI": context.pageUrl,
    });
    const cookie = this.#cookies.header();
    if (cookie) headers.set("cookie", cookie);
    if (includeCsrf) {
      if (!this.#csrf) throw new Error("Sony Bank CSRF is missing");
      headers.set("BFF-CSRF", this.#csrf);
    }
    if (context.providerKey) {
      headers.set("FBaaS-Provider-Key", context.providerKey);
    }
    return headers;
  }
}

export function validateHistoryPage(
  json: JsonObject,
  pageIndex: number,
  expectedTotal: number | null,
): { rowCount: number; total: number; terminal: boolean } {
  const rowCount = Array.isArray(json.transactionHistInfo) ? json.transactionHistInfo.length : null;
  if (
    rowCount === null ||
    rowCount > PAGE_SIZE ||
    !Number.isSafeInteger(pageIndex) ||
    pageIndex < 0
  ) {
    throw new SonyBankError("EABA0600S1fE10", undefined, 0, "history_pagination_invalid");
  }
  if (json.returnCnt !== undefined && countValue(json.returnCnt) !== rowCount) {
    throw new SonyBankError("EABA0600S1fE10", undefined, 0, "history_pagination_length_mismatch");
  }
  const total = countValue(json.countCnt);
  if (total === null)
    throw new SonyBankError("EABA0600S1fE10", undefined, 0, "history_pagination_invalid");
  if (expectedTotal !== null && total !== expectedTotal) {
    throw new SonyBankError("EABA0600S1fE10", undefined, 0, "history_pagination_total_changed");
  }
  const expectedRows = Math.max(0, Math.min(PAGE_SIZE, total - pageIndex * PAGE_SIZE));
  if (rowCount !== expectedRows) {
    throw new SonyBankError("EABA0600S1fE10", undefined, 0, "history_pagination_length_mismatch");
  }
  return {
    rowCount,
    total,
    terminal: (pageIndex + 1) * PAGE_SIZE >= total,
  };
}

function assertNoErrors(operation: string, value: JsonObject): void {
  if (!Array.isArray(value.errors) || value.errors.length === 0) return;
  throw new SonyBankError(operation, 200, value.errors.length, "provider_business_error");
}

function errorCodeCount(rawText: string): number {
  try {
    const value: unknown = JSON.parse(rawText);
    return isObject(value) && Array.isArray(value.errors) ? value.errors.length : 0;
  } catch {
    return 0;
  }
}

function countValue(value: unknown): number | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/u.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export function sanitizeWalletHtml(html: string): string {
  return html.replace(/;jsessionid=[^?"'<>\s]+/giu, "").replace(/<input\b[^>]*>/giu, (tag) => {
    const type = attributeValue(tag, "type").toLowerCase();
    const name = attributeValue(tag, "name");
    if (type !== "hidden" && name !== "cc") return tag;
    return tag.replace(/\svalue\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/iu, ' value=""');
  });
}

// The month menu, or null when it does not state one selected month in an
// unbroken list. It refuses the menus the WALLET parser
// (`sonyBankWalletHistory`) refuses, and also a gap between months, a disabled
// month, an unclosed option and a placeholder a browser would select. The live
// menu starts with a disabled option that has no value (stored pages,
// 2026-12-23); that one placeholder is not a month.
function walletMenu(html: string): { months: WalletMonth[]; selected: string } | null {
  const selects = [
    ...formBlock(html, "nablarch_form3").matchAll(/<select\b([^>]*)>([\s\S]*?)<\/select>/giu),
  ].filter((match) => attributeValue(match[1]!, "name") === "W131301.referenceDate");
  if (selects.length !== 1) return null;
  const content = selects[0]![2]!;
  const tags = [...content.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/giu)];
  if (tags.length !== content.match(/<option\b/giu)?.length) return null;
  const options = tags.map((match) => ({
    value: decodeHtml(attributeValue(match[1]!, "value")),
    label: stripTags(decodeHtml(match[2]!)),
    selected: /\bselected(?:\s*=|\s|$)/iu.test(match[1]!),
    disabled: /\bdisabled(?:\s*=|\s|$)/iu.test(match[1]!),
  }));
  const months = options.filter((option) => option.value !== "");
  if (options.length - months.length > 1 || months.some((month) => month.disabled)) return null;
  for (const { value } of months) {
    if (!/^\d{8}$/u.test(value)) return null;
    try {
      normalizedDate(
        `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`,
        "Sony WALLET month option",
      );
    } catch {
      return null;
    }
  }
  if (!contiguousWalletMonths(months.map((month) => month.value.slice(0, 6)))) return null;
  // Without an explicit selection a browser shows the first enabled option.
  const explicit = options.filter((option) => option.selected);
  const selected = explicit[0] ?? options.find((option) => !option.disabled);
  if (explicit.length > 1 || !selected || selected.value === "") return null;
  return {
    // The provider numbers its month actions from the first month.
    months: months.map(({ value, label }, index) => ({
      value,
      label,
      submitName: `nablarch_form3_${index + 1}`,
    })),
    selected: selected.value,
  };
}

export function walletMonths(html: string): WalletMonth[] {
  return walletMenu(html)?.months ?? [];
}

export function selectedWalletMonth(
  html: string,
  expected?: readonly WalletMonth[],
): string | null {
  const menu = walletMenu(html);
  if (!menu) return null;
  // Each request names its month by position in the first menu, so a later
  // page must still offer the same months in the same order.
  if (
    expected &&
    (menu.months.length !== expected.length ||
      menu.months.some((month, index) => month.value !== expected[index]?.value))
  )
    return null;
  return menu.selected;
}

function walletMonthRequest(
  html: string,
  month: WalletMonth,
): { action: string; body: URLSearchParams } {
  const action = html.match(
    new RegExp(
      `"${escapeRegExp(month.submitName)}"\\s*:\\s*\\{\\s*"action"\\s*:\\s*"([^"]+)"`,
      "iu",
    ),
  )?.[1];
  if (!action) throw new Error("Sony Bank WALLET month action was missing");
  const form = formBlock(html, "nablarch_form3");
  const body = new URLSearchParams();
  for (const match of form.matchAll(/<input\b[^>]*>/giu)) {
    const name = attributeValue(match[0], "name");
    if (!name) continue;
    body.append(name, decodeHtml(attributeValue(match[0], "value")));
  }
  body.set("W131301.referenceDate", month.value);
  body.set("nablarch_submit", month.submitName);
  return { action: decodeHtml(action), body };
}

function hiddenInputValue(html: string, name: string): string {
  for (const match of html.matchAll(/<input\b[^>]*>/giu)) {
    if (attributeValue(match[0], "name") === name) {
      return decodeHtml(attributeValue(match[0], "value"));
    }
  }
  return "";
}

function formAction(html: string, name: string): string {
  const form = html.match(
    new RegExp(`<form\\b[^>]*\\bname\\s*=\\s*["']${escapeRegExp(name)}["'][^>]*>`, "iu"),
  )?.[0];
  return form ? decodeHtml(attributeValue(form, "action")) : "";
}

function formBlock(html: string, name: string): string {
  return (
    html.match(
      new RegExp(
        `<form\\b[^>]*\\bname\\s*=\\s*["']${escapeRegExp(name)}["'][^>]*>([\\s\\S]*?)<\\/form>`,
        "iu",
      ),
    )?.[1] ?? ""
  );
}

function attributeValue(tag: string, name: string): string {
  return (
    tag
      .match(
        new RegExp(`\\b${escapeRegExp(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "iu"),
      )
      ?.slice(1)
      .find((value) => value !== undefined) ?? ""
  );
}

function assertWalletPage(status: number, html: string): void {
  if (status < 200 || status >= 300) {
    throw new SonyBankError("wallet-statement", status);
  }
  if (
    !html.includes("W131301.referenceDate") ||
    /<title>\s*(?:システムエラー|ページが見つかりません)\s*<\/title>/iu.test(html)
  ) {
    throw new Error("Sony Bank WALLET statement page was invalid");
  }
}

async function responseText(response: Response): Promise<string> {
  const bytes = await response.arrayBuffer();
  const contentType = response.headers.get("content-type") ?? "";
  const decoder = /charset\s*=\s*(?:windows-31j|shift[_-]?jis)/iu.test(contentType)
    ? new TextDecoder("shift_jis")
    : new TextDecoder();
  return decoder.decode(bytes);
}

function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&amp;": "&",
    "&quot;": '"',
    "&#39;": "'",
    "&lt;": "<",
    "&gt;": ">",
  };
  return value.replace(/&(amp|quot|#39|lt|gt);/gu, (entity) => entities[entity] ?? entity);
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]+>/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** Count logical rows with the parser's quote recovery; retain provider bytes unchanged. */
function assertHistoryCsvCount(
  body: ArrayBuffer,
  mediaType: string,
  currency: string,
  expectedCount: number,
): void {
  const operation = `EABA0600S1fE12:${currency}`;
  if (body.byteLength === 0)
    throw new SonyBankError(operation, undefined, 0, "history_csv_missing_with_transactions");
  let rows: string[][];
  try {
    rows = parseCsv(decodeSonyCsv(new Uint8Array(body), mediaType));
  } catch (error) {
    throw new SonyBankError(operation, undefined, 0, "history_csv_invalid", {
      csvFailure: error instanceof SonyCsvDecodeError ? error.category : "parse",
    });
  }
  const header = ["取引日", "摘要", "参考情報", "通貨", "預入額", "引出額", "差引残高"];
  if (currency !== "JPY") header.push("為替レート");
  if (rows.length === 0)
    throw new SonyBankError(operation, undefined, 0, "history_csv_missing_with_transactions");
  const shape = {
    csvExpectedColumnCount: header.length,
    csvHeaderColumnCount: rows[0]!.length,
    csvMinColumnCount: rows.reduce((minimum, row) => Math.min(minimum, row.length), Infinity),
    csvMaxColumnCount: rows.reduce((maximum, row) => Math.max(maximum, row.length), 0),
    csvInvalidRowCount: rows.filter((row) => row.length !== header.length).length,
  };
  if (header.some((value, index) => rows[0]![index] !== value))
    throw new SonyBankError(operation, undefined, 0, "history_csv_invalid", {
      ...shape,
      csvFailure: "header",
    });
  if (shape.csvInvalidRowCount > 0)
    throw new SonyBankError(operation, undefined, 0, "history_csv_invalid", {
      ...shape,
      csvFailure: "columns",
    });
  if (rows.length - 1 !== expectedCount)
    throw new SonyBankError(operation, undefined, 0, "history_csv_count_mismatch");
}
