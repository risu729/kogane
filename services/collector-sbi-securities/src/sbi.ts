import { kebab, transportOf, type Transport } from "./transport";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import { requestPasskeyAccessToken } from "./auth";
import {
  addDays,
  collectHistoryArtifacts,
  foreignHistoryRange,
  jstDate,
  SbiHistoryError,
  type HistoryWindow,
} from "./history-windows";
import type {
  Artifact,
  DomesticSession,
  ForeignSession,
  SbiEndpoints,
  SbiHandshakeKey,
} from "./types";

const MTS_HEADER_BYTES = 70;
const FOREIGN_USER_AGENT = "SBIFStockAndroid/1.6.10(kogane/0)";

export async function collectDomesticArtifacts(options: {
  endpoints: SbiEndpoints;
  sign: SignPasskey;
  handshakeKey: SbiHandshakeKey;
  transport?: Transport;
  /** Records the login before it is submitted (ADR 0140); never throws. */
  recordLogin?: (channel: "kabu-app" | "foreign-kabu-app") => Promise<void>;
}): Promise<{ session: DomesticSession; artifacts: Artifact[] }> {
  const transport = transportOf(options);
  const accessToken = await transport.op("passkey-login", () =>
    requestPasskeyAccessToken({
      authEntryUrl: options.endpoints.authEntryUrl,
      sign: options.sign,
      handshakeKey: options.handshakeKey,
      channel: "kabu-app",
      transport,
      beforeLogin: async () => options.recordLogin?.("kabu-app"),
    }),
  );
  transport.secret(accessToken);
  const session = await transport.op("mts-login", () =>
    loginDomestic(accessToken, options.endpoints.mtsBaseUrl, transport),
  );
  const positions = await callMts(
    session,
    "F2631",
    fixedAscii("0", 3) +
      fixedAscii("999", 3) +
      fixedAscii(session.branchCode, 3) +
      fixedAscii(session.accountNumber, 7),
  );
  return {
    session,
    artifacts: [
      {
        dataset: "domestic-cash-positions",
        mediaType: "application/json",
        body: {
          format: "sbi-mts-fixed-width-shift-jis",
          trCode: positions.trCode,
          resultCode: positions.resultCode,
          httpStatus: positions.httpStatus,
          accountHash: session.accountHash,
          payloadBase64: positions.payload.toString("base64"),
        },
      },
    ],
  };
}

export async function collectForeignArtifacts(options: {
  endpoints: SbiEndpoints;
  sign: SignPasskey;
  handshakeKey: SbiHandshakeKey;
  from?: string;
  to?: string;
  onHistoryError?: (error: SbiHistoryError) => void;
  transport?: Transport;
  /** Records the login before it is submitted (ADR 0140); never throws. */
  recordLogin?: (channel: "kabu-app" | "foreign-kabu-app") => Promise<void>;
}): Promise<Artifact[]> {
  const transport = transportOf(options);
  const accessToken = await transport.op("passkey-login", () =>
    requestPasskeyAccessToken({
      authEntryUrl: options.endpoints.authEntryUrl,
      sign: options.sign,
      handshakeKey: options.handshakeKey,
      channel: "foreign-kabu-app",
      transport,
      beforeLogin: async () => options.recordLogin?.("foreign-kabu-app"),
    }),
  );
  transport.secret(accessToken);
  const session = await transport.op("foreign-login", () =>
    loginForeign(accessToken, options.endpoints.foreignStockBaseUrl, transport),
  );
  const to = options.to ?? jstDate(new Date());

  const positions = await foreignGraphql(session, "GetSecuritiesBalanceList", SECURITIES_BALANCES, {
    input: {
      countryCode: "US",
      page: { pageNum: 1, pageSize: 999 },
    },
  });
  const foreignCash = await foreignGraphql(
    session,
    "GetForeignCashBalance",
    FOREIGN_CASH_BALANCES,
    {
      input: { currencyCode: "USD", days: 5 },
    },
  );
  const history = await collectForeignHistoryArtifacts(session, {
    to,
    ...(options.from === undefined ? {} : { from: options.from }),
    ...(options.onHistoryError === undefined ? {} : { onHistoryError: options.onHistoryError }),
  });
  return [
    { dataset: "foreign-cash-positions", mediaType: "application/json", body: positions },
    { dataset: "foreign-cash-balances", mediaType: "application/json", body: foreignCash },
    ...history,
  ];
}

export async function collectForeignHistoryArtifacts(
  session: ForeignSession,
  options: {
    to: string;
    from?: string;
    onHistoryError?: (error: SbiHistoryError) => void;
  },
): Promise<Artifact[]> {
  let range = { from: options.from ?? addDays(options.to, -89), to: options.to };
  if (options.from === undefined) {
    try {
      range = await fetchForeignHistoryRange(session, options.to);
    } catch (cause) {
      const error = new SbiHistoryError("sbi_foreign_history_retention_unavailable", { cause });
      if (options.onHistoryError === undefined) throw error;
      options.onHistoryError(error);
    }
  }
  return collectHistoryArtifacts({
    dataset: "foreign-trade-records",
    range,
    collect: (window) => collectForeignTradeRecords(session, window),
    ...(options.onHistoryError === undefined ? {} : { onError: options.onHistoryError }),
  });
}

export async function fetchForeignHistoryRange(
  session: ForeignSession,
  today: string,
): Promise<HistoryWindow> {
  const data = await foreignGraphql(
    session,
    "GetSearchingDuration",
    SEARCHING_DURATION,
    {
      input: {
        countryCode: "US",
        searchFunction: "EXECUTION_HISTORY",
        searchDateType: "TRADE_DATE_BASE",
        dateType: "MONTH",
        quantity: 1,
      },
    },
    "bff",
  );
  const duration = objectOrUndefined(data["getSearchingDuration"]);
  if (
    duration === undefined ||
    Object.keys(duration).sort().join(",") !== "pastYears,searchDateFrom,searchDateTo" ||
    typeof duration["searchDateFrom"] !== "string" ||
    typeof duration["searchDateTo"] !== "string"
  )
    throw new SbiHistoryError("sbi_foreign_history_retention_unavailable");
  return foreignHistoryRange(duration["pastYears"], today);
}

export async function collectForeignTradeRecords(
  session: ForeignSession,
  window: HistoryWindow,
): Promise<{ pages: unknown[] }> {
  assertDateRange(window.from, window.to);
  const historyPages: unknown[] = [];
  for (let pageNum = 1; pageNum <= 20; pageNum += 1) {
    const page = await foreignGraphql(session, "GetTradeRecordList", TRADE_RECORD_LIST, {
      input: {
        productCode: "FOREIGN_STOCK",
        countryCode: "US",
        specificAccountCode: null,
        tradeHistoryType: "TRADE_RECORD",
        searchDateType: "TRADE_DATE_BASE",
        searchDateFrom: window.from,
        searchDateTo: window.to,
        page: { pageNum, pageSize: 999 },
      },
    });
    historyPages.push(page);
    if (!hasNextTradeRecordPage(page)) break;
    if (pageNum === 20) {
      throw new SbiHistoryError("sbi_foreign_history_page_limit");
    }
  }

  return { pages: historyPages };
}

export async function callMts(
  session: DomesticSession,
  trCode: string,
  trin = "",
): Promise<{
  httpStatus: number;
  trCode: string;
  resultCode: string;
  payload: Buffer;
}> {
  const transport = transportOf(session);
  return transport.op(`mts-${kebab(trCode)}`, () => callMtsOnce(session, transport, trCode, trin));
}

async function callMtsOnce(
  session: DomesticSession,
  transport: Transport,
  trCode: string,
  trin: string,
): Promise<{
  httpStatus: number;
  trCode: string;
  resultCode: string;
  payload: Buffer;
}> {
  const response = await transport.fetch(new URL("/mtsmobile/commgate", session.mtsBaseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "okhttp/4.12.0",
    },
    body: new URLSearchParams({
      SID: session.sessionId,
      TRCODE: trCode,
      FSTIME: "         ",
      TRIN: trin,
    }),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  const header = parseMtsHeader(buffer);
  if (header.sessionId) {
    transport.secret(header.sessionId);
    session.sessionId = header.sessionId;
  }
  if (header.trCode && header.trCode !== trCode) {
    throw new Error("SBI MTS response returned an unexpected TR code");
  }
  if (header.resultCode && header.resultCode !== "000000") {
    throw new Error(`SBI MTS ${trCode} failed with result ${header.resultCode}`);
  }
  if (!response.ok) {
    throw Object.assign(new Error(`SBI MTS ${trCode} failed with HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  return {
    httpStatus: response.status,
    trCode: header.trCode || trCode,
    resultCode: header.resultCode,
    payload: buffer.subarray(Math.min(MTS_HEADER_BYTES, buffer.length)),
  };
}

async function loginDomestic(
  accessToken: string,
  mtsBaseUrl: string,
  transport: Transport,
): Promise<DomesticSession> {
  const response = await transport.fetch(
    new URL("/mtsmobile/ssologingate", requiredHttpsBase(mtsBaseUrl, "SBI MTS base URL")),
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ KIND: "L", TOKEN: accessToken }),
    },
  );
  const buffer = Buffer.from(await response.arrayBuffer());
  const header = parseMtsHeader(buffer);
  if (!response.ok) {
    throw Object.assign(new Error(`SBI MTS login failed with HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  if (header.resultCode && header.resultCode !== "000000") {
    throw new Error(`SBI MTS login failed with result ${header.resultCode}`);
  }
  const loginStatus = asciiField(buffer, 70, 1);
  if (loginStatus !== "0") {
    throw new Error(`SBI MTS login returned status ${loginStatus || "missing"}`);
  }
  const branchCode = asciiField(buffer, 71, 3);
  const accountNumber = asciiField(buffer, 74, 7);
  if (!header.sessionId || !branchCode || !accountNumber) {
    throw new Error("SBI MTS login response omitted session or account routing fields");
  }
  transport.secret(header.sessionId);
  transport.secret(accountNumber);
  return {
    sessionId: header.sessionId,
    branchCode,
    accountNumber,
    accountHash: createHash("sha256")
      .update(`${branchCode}:${accountNumber}`)
      .digest("hex")
      .slice(0, 20),
    mtsBaseUrl: requiredHttpsBase(mtsBaseUrl, "SBI MTS base URL"),
    transport,
  };
}

async function loginForeign(
  accessToken: string,
  baseUrl: string,
  transport: Transport,
): Promise<ForeignSession> {
  const normalizedBase = requiredHttpsBase(baseUrl, "SBI foreign stock base URL");
  const restUrl = new URL("/rest/", normalizedBase).toString();
  const graphqlBffUrl = new URL("/graphql/bff", normalizedBase).toString();
  const graphqlIntUrl = new URL("/graphql/int", normalizedBase).toString();
  const response = await transport.fetch(new URL("account/authentication:ssoLogin", restUrl), {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "user-agent": FOREIGN_USER_AGENT,
    },
    body: JSON.stringify({ ssoToken: accessToken }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error(`SBI foreign SSO failed with HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  const body = parseJsonObject(text, "SBI foreign SSO");
  const sessionId = response.headers.get("Set-Session") ?? optionalString(body["sessionId"]);
  const accountId = response.headers.get("Account-Id") ?? optionalString(body["accountId"]);
  if (!sessionId || !accountId) {
    throw new Error("SBI foreign SSO omitted session headers");
  }
  transport.secret(sessionId);
  transport.secret(accountId);
  const marketPriceHash = await fetchForeignHash({
    path: "information/market_price/countries/US/price_hashes",
    restUrl,
    sessionId,
    accountId,
    transport,
  });
  return {
    sessionId,
    accountId,
    restUrl,
    graphqlBffUrl,
    graphqlIntUrl,
    userAgent: FOREIGN_USER_AGENT,
    marketPriceHash,
    transport,
  };
}

async function fetchForeignHash(options: {
  path: string;
  restUrl: string;
  sessionId: string;
  accountId: string;
  transport: Transport;
}): Promise<string> {
  const response = await options.transport.fetch(new URL(options.path, options.restUrl), {
    headers: foreignHeaders(options),
  });
  const text = await response.text();
  if (!response.ok) {
    throw Object.assign(new Error(`SBI foreign hash request failed with HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  }
  const body = parseJsonObject(text, "SBI foreign hash");
  const hash = optionalString(body["hashValue"]);
  if (!hash) throw new Error("SBI foreign hash response omitted hashValue");
  return hash;
}

async function foreignGraphql(
  session: ForeignSession,
  operationName: string,
  query: string,
  variables: Record<string, unknown>,
  endpoint: "bff" | "int" = "int",
): Promise<Record<string, unknown>> {
  const transport = transportOf(session);
  return transport.op(`graphql-${kebab(operationName)}`, () =>
    foreignGraphqlOnce(session, transport, operationName, query, variables, endpoint),
  );
}

async function foreignGraphqlOnce(
  session: ForeignSession,
  transport: Transport,
  operationName: string,
  query: string,
  variables: Record<string, unknown>,
  endpoint: "bff" | "int",
): Promise<Record<string, unknown>> {
  const response = await transport.fetch(
    endpoint === "bff" ? session.graphqlBffUrl : session.graphqlIntUrl,
    {
      method: "POST",
      headers: {
        ...foreignHeaders(session),
        "content-type": "application/json",
        ...(endpoint === "int" ? { hash_token: session.marketPriceHash } : {}),
      },
      body: JSON.stringify({ operationName, query, variables }),
    },
  );
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`SBI foreign GraphQL ${operationName} failed with HTTP ${response.status}`);
  }
  const body = parseJsonObject(text, `SBI foreign GraphQL ${operationName}`);
  if (Array.isArray(body["errors"]) && body["errors"].length > 0) {
    throw new Error(`SBI foreign GraphQL ${operationName} returned errors`);
  }
  const data = body["data"];
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`SBI foreign GraphQL ${operationName} omitted data`);
  }
  return data as Record<string, unknown>;
}

function foreignHeaders(options: {
  sessionId: string;
  accountId: string;
  userAgent?: string;
}): Record<string, string> {
  return {
    accept: "application/json",
    authorization: `Bearer ${options.sessionId}`,
    "account-id": options.accountId,
    "user-agent": options.userAgent ?? FOREIGN_USER_AGENT,
  };
}

function hasNextTradeRecordPage(data: Record<string, unknown>): boolean {
  const list = objectOrUndefined(data["listTradeRecords"]);
  const page = objectOrUndefined(list?.["page"]);
  if (typeof page?.["hasNextPage"] !== "boolean" || !Array.isArray(list?.["tradeRecords"]))
    throw new SbiHistoryError("sbi_foreign_history_page_invalid");
  return page["hasNextPage"];
}

function parseMtsHeader(buffer: Buffer): {
  sessionId: string;
  trCode: string;
  resultCode: string;
} {
  if (buffer.length < MTS_HEADER_BYTES) {
    throw new Error("SBI MTS response was shorter than its fixed header");
  }
  return {
    sessionId: asciiField(buffer, 6, 28),
    trCode: asciiField(buffer, 34, 5),
    resultCode: asciiField(buffer, 45, 6),
  };
}

function asciiField(buffer: Buffer, offset: number, width: number): string {
  return buffer
    .subarray(offset, Math.min(offset + width, buffer.length))
    .toString("ascii")
    .replaceAll("\u0000", "")
    .trim();
}

function fixedAscii(value: string, width: number): string {
  if (!/^[\x20-\x7e]*$/u.test(value)) {
    throw new Error("SBI MTS fixed field must contain ASCII only");
  }
  return value.slice(0, width).padEnd(width, " ");
}

function requiredHttpsBase(value: string, label: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error(`${label} must use HTTPS`);
  return url.toString();
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} returned non-object JSON`);
  }
  return parsed as Record<string, unknown>;
}

function objectOrUndefined(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function assertDateRange(from: string, to: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(from) || !/^\d{4}-\d{2}-\d{2}$/u.test(to) || from > to) {
    throw new Error("SBI history window must be a valid YYYY-MM-DD range");
  }
  const fromDate = Date.parse(`${from}T00:00:00.000Z`);
  const toDate = Date.parse(`${to}T00:00:00.000Z`);
  const days = Math.floor((toDate - fromDate) / 86_400_000) + 1;
  if (days > 90) throw new Error("SBI history window must not exceed 90 days");
}

const SECURITIES_BALANCES = `
query GetSecuritiesBalanceList($input: Input_account_balance_ListSecuritiesBalancesRequest) {
  listSecuritiesBalances(input: $input) {
    securitiesBalances {
      specificAccountCode securitiesQuantity frnAcquisitionPrice acquisitionPrice currencyCode countryCode
      securities { countryCode securitiesCode securitiesName securitiesShortName ric }
      market { marketCode marketName marketShortName timeZone }
      evaluationProfitLoss {
        frnEvaluationAmount frnEvaluationProfitLoss evaluationAmount evaluationProfitLoss
        evaluationProfitLossPercent frnEvaluationProfitLossPercent
      }
      stockPrice { last tickArrow }
    }
    page { hasNextPage pageNum pageSize }
  }
}`;

const FOREIGN_CASH_BALANCES = `
query GetForeignCashBalance($input: Input_account_balance_ListForeignScheduleCashBalancesRequest) {
  listForeignScheduleCashBalances(input: $input) {
    foreignCashBalances {
      accountKind
      currencyCashBalances {
        currencyCode
        foreignScheduleCashBalances {
          businessDate daysLater buyPossibleAmount keepCash transferPossibleAmount
          remainingBuyPossibleAmount amountPayValue
        }
      }
    }
  }
}`;

// Retained observation: 5fb143e0:poc/sbi-securities/scripts/
// verify-sbi-bitwarden-cli-passkey.ts, fetchUsHistorySearchDuration.
const SEARCHING_DURATION = `
query GetSearchingDuration($input: GetSearchingDurationRequest!) {
  getSearchingDuration(input: $input) {
    pastYears searchDateFrom searchDateTo
  }
}`;

const TRADE_RECORD_LIST = `
query GetTradeRecordList($input: Input_account_ListTradeRecordsRequest) {
  listTradeRecords(input: $input) {
    tradeRecords {
      securities { countryCode securitiesCode securitiesName securitiesShortName ric }
      tradeRecordTypeCode tradeCurrencyCode listedSecuritiesStatus orderPriceKindCode
      specificAccountCode settlementCurrencyCode amount quantity price tradeDate valueDate
      marginCloseLimitType
    }
    page { hasNextPage }
  }
  checkJrNisaOpen { opened }
}`;
