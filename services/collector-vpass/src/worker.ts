import { persistCreditRun } from "./shared-collection";
import {
  CollectionLeaseAbort,
  withCollectionLease,
} from "../../../packages/collection/src/schedule-lease";
import {
  LoginReadFailure,
  type LoginReadCode,
  readPasswordLogin,
  type RecludatVault,
  type WorkerIdentity,
} from "../../../packages/collection/src/recludat-login";
import {
  scheduledCompletion,
  scheduledFailure,
  type ScheduledResult,
} from "../../../packages/collection/src/schedule-result";
import { createDiagnostics } from "../../../packages/collector-diagnostics/src/index";
import { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import {
  AUTH_KEY_SHA256,
  CONFIG_KEY_SHA256,
  assertPublicKeyHash,
  buildConfigAuth,
  buildFirstLoginAuth,
} from "./mobile-auth";
import {
  persistCardRun,
  persistFailedRun,
  sharedBucket,
  sharedRunDiagnostic,
  sharedRunPersisted,
  type VpassBenefitFailure,
  type VpassMonthCapture,
} from "./shared-collection";
import { collectMonth } from "./statement-walk";
import { logVpassDiagnostic } from "./log-diagnostic";
const AUTH_URL = "https://spap.smbc-card.com/api/v3/Fauth";
const CONFIG_URL = "https://spap.smbc-card.com/api/v3/common/Config";
const MEMBER_BASE_URL = "https://www.smbc-card.com";
const CARD_LIST_PATH = "/memapi/jaxrs/multicard/dropdownlist_init/v1";
const CARD_SELECT_PATH = "/memapi/jaxrs/multicard/operation_card_update/v1";
const MEISAI_TOP_PATH = "/memapi/jaxrs/web_meisai/web_meisai_top/v1";
const APP_VERSION = "5.12.0";
const MOBILE_UA =
  `com.smbc_card.vpass.android_v${APP_VERSION} ` +
  "Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A.241105.008; wv) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/142.0.0.0 Mobile Safari/537.36";
export interface Env {
  /** The central bucket; written only when COLLECTION_TARGET is `shared`. */
  DATA: R2Bucket;
  /** The vault finds the login by the binding's address (ADR 0160). */
  LOGIN: RecludatVault;
  IDENTITY: WorkerIdentity;
  VPASS_DEVICE_ID: string;
  VPASS_AUTH_PUBLIC_KEY_B64: string;
  VPASS_CONFIG_PUBLIC_KEY_B64: string;
  SCHEDULE_DB?: D1Database;
}
type JsonObject = Record<string, unknown>;
interface RawJsonResponse {
  rawText: string;
  json: JsonObject;
}
interface RunSummary {
  runId: string;
  startedAt: string;
  completedAt: string;
  cardCount: number;
  selectedCardIndex: number;
  monthCount: number;
  pageCount: number;
  transactionCount: number;
}
interface AllCardsRunSummary {
  runId: string;
  startedAt: string;
  completedAt: string;
  cardCount: number;
  successCount: number;
  failureCount: number;
  monthCount: number;
  pageCount: number;
  transactionCount: number;
  /** The objects the terminals of every run this collection persisted list. */
  objectCount: number;
}
/**
 * Told of each run whose terminal was written, with the number of objects its
 * terminal lists (0 for a failed run, which stores none).
 */
type OnPersisted = (runId: string, objectCount: number) => void;
interface VpassSession {
  cookies: CookieBag;
  cardList: RawJsonResponse;
  cards: string[];
}
/** The captures a card collected, in the shape the shared plan reads. */
type SharedMonths = Record<string, VpassMonthCapture>;
type Trace = ReturnType<typeof createTrace>;
/**
 * The session's cookies and the run's traced transport (ADR 0135): every
 * Vpass request is sent with `send`, and every cookie value it receives is
 * registered so no trace line can carry it.
 */
class CookieBag {
  readonly #values = new Map<string, string>();
  readonly send: (input: string, init: RequestInit) => Promise<Response>;
  constructor(readonly trace: Trace) {
    // Cookies are absorbed inside the traced transport, so a value is
    // registered before the line for the response that set it is written
    // (its redirect target may echo it). Call sites absorb again; a second
    // absorb of the same headers changes nothing.
    this.send = trace.fetch(async (input, init) => {
      const response = await fetch(input, init);
      this.absorb(response.headers);
      return response;
    });
  }
  /** Registers a held value, skipping ones too common to be secret (`001`, `true`). */
  secret(value: unknown): void {
    if (typeof value !== "string" || /^(?:[0-9]{1,3}|true|false)$/u.test(value)) return;
    this.trace.secret(value);
  }
  absorb(headers: Headers): void {
    const extended = headers as Headers & {
      getSetCookie?: () => string[];
    };
    const sources = extended.getSetCookie?.() ?? splitSetCookie(headers.get("set-cookie"));
    for (const source of sources) {
      const pair = source.split(";", 1)[0]?.trim();
      const separator = pair?.indexOf("=") ?? -1;
      if (!pair || separator <= 0) continue;
      this.#values.set(pair.slice(0, separator), pair.slice(separator + 1));
      this.secret(pair.slice(separator + 1));
    }
  }
  header(): string {
    return [...this.#values].map(([name, value]) => `${name}=${value}`).join("; ");
  }
  get size(): number {
    return this.#values.size;
  }
}
function splitSetCookie(value: string | null): string[] {
  if (!value) return [];
  // Expires contains a comma, while the next cookie begins after a comma followed
  // by a token and '='. Modern Workers exposes getSetCookie(); this is a fallback.
  return value.split(/,(?=\s*[^;,=\s]+=[^;,]*)/g);
}
function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function objectAt(value: unknown, ...path: string[]): JsonObject | null {
  let current: unknown = value;
  for (const key of path) {
    if (!isObject(current)) return null;
    current = current[key];
  }
  return isObject(current) ? current : null;
}
function pairMonths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isObject(item)) return [];
    const month = item["value"];
    return typeof month === "string" && /^\d{6}$/.test(month) ? [month] : [];
  });
}
function cardKeys(response: unknown): string[] {
  const list = objectAt(response, "body", "content", "DropdownListInitDisplayServiceBean")?.[
    "multiCardInfoList"
  ];
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    if (!isObject(item)) return [];
    const value = item["value"];
    return typeof value === "string" && value.length > 0 ? [value] : [];
  });
}
function availableMonths(response: unknown): string[] {
  const content = objectAt(response, "body", "content");
  if (!content) return [];
  const sources = [
    objectAt(content, "WebMeisaiTopDisplayServiceBean")?.["seikyuYMList"],
    objectAt(content, "WebMeisaiCommonDisplayServiceBean")?.["comSeikyuYMList"],
    objectAt(content, "CustomizedMeisaiAnsDisplayServiceBean")?.["seikyuYMList"],
  ];
  return [...new Set(sources.flatMap(pairMonths))].sort().reverse();
}
function adler32(value: string): number {
  let a = 1;
  let b = 0;
  for (const byte of new TextEncoder().encode(value)) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}
function requestBody(path: string, content: JsonObject): string {
  return JSON.stringify({
    header: { requestHash: adler32(path), requestTimestamp: Date.now(), corpCode: "" },
    body: { content },
  });
}
function safeRunId(now = new Date()): string {
  return now.toISOString().replaceAll(":", "-").replace(".", "-");
}
function requireSecret(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing Worker secret: ${name}`);
  return value;
}
async function jsonResponse(response: Response, label: string): Promise<RawJsonResponse> {
  const rawText = await response.text();
  if (!response.ok)
    throw Object.assign(new Error(`${label} failed with HTTP ${response.status}`), {
      httpStatus: response.status,
    });
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
  if (!isObject(parsed)) throw new Error(`${label} returned non-object JSON`);
  return { rawText, json: parsed };
}
async function authenticate(
  env: Env,
  cookies: CookieBag,
  login: { username: string; password: string },
): Promise<void> {
  const authKey = Buffer.from(
    requireSecret(env.VPASS_AUTH_PUBLIC_KEY_B64, "VPASS_AUTH_PUBLIC_KEY_B64"),
    "base64",
  );
  const configKey = Buffer.from(
    requireSecret(env.VPASS_CONFIG_PUBLIC_KEY_B64, "VPASS_CONFIG_PUBLIC_KEY_B64"),
    "base64",
  );
  assertPublicKeyHash(authKey, AUTH_KEY_SHA256, "auth public key");
  assertPublicKeyHash(configKey, CONFIG_KEY_SHA256, "Config public key");
  const deviceId = requireSecret(env.VPASS_DEVICE_ID, "VPASS_DEVICE_ID");
  const commonHeaders = {
    accept: "application/json",
    "cache-control": "no-cache",
    "content-type": "application/json",
    "user-agent": MOBILE_UA,
    "x-app-version": APP_VERSION,
    "x-os-version": "15",
  };
  cookies.secret(deviceId);
  const configResponse = await cookies.send(CONFIG_URL, {
    method: "POST",
    redirect: "manual",
    headers: commonHeaders,
    body: JSON.stringify({
      auth: buildConfigAuth({ deviceId }, configKey),
      appVersion: APP_VERSION,
      osType: "Android",
      osVersion: "35",
    }),
  });
  cookies.absorb(configResponse.headers);
  const config = await jsonResponse(configResponse, "Config");
  const configStatus = typeof config.json["status"] === "number" ? config.json["status"] : null;
  const sessionTime = configResponse.headers.get("x-vappsessiontime");
  cookies.secret(sessionTime);
  if (configStatus !== 200 || !sessionTime) {
    throw new Error(`Config rejected the session (application status ${String(configStatus)})`);
  }
  const authResponse = await cookies.send(AUTH_URL, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...commonHeaders,
      cookie: cookies.header(),
      "x-vappsessiontime": sessionTime,
    },
    body: JSON.stringify({
      auth: buildFirstLoginAuth(
        { loginId: login.username, password: login.password, deviceId, deviceToken: "" },
        authKey,
      ),
      is_first_login: 1,
      push: 0,
      auto_login: 0,
      os_type: 2,
      id_type: 2,
    }),
  });
  cookies.absorb(authResponse.headers);
  const auth = await jsonResponse(authResponse, "Fauth");
  const authStatus = typeof auth.json["status"] === "number" ? auth.json["status"] : null;
  const loginToken = objectAt(auth.json, "data")?.["login_token"];
  cookies.secret(loginToken);
  if (authStatus !== 200 || typeof loginToken !== "string" || cookies.size === 0) {
    throw new Error(`Fauth rejected the login (application status ${String(authStatus)})`);
  }
}
async function memberPost(
  cookies: CookieBag,
  path: string,
  content: JsonObject,
): Promise<RawJsonResponse> {
  const response = await cookies.send(MEMBER_BASE_URL + path, {
    method: "POST",
    headers: {
      accept: "application/json",
      "cache-control": "no-cache",
      "content-type": "application/json",
      cookie: cookies.header(),
      "user-agent": MOBILE_UA,
    },
    body: requestBody(path, content),
  });
  cookies.absorb(response.headers);
  const result = await jsonResponse(response, path);
  const resultCode = objectAt(result.json, "header")?.["resultCode"];
  if (resultCode !== 0 && resultCode !== "0" && resultCode !== "0000") {
    throw new Error(`${path} returned resultCode ${String(resultCode)}`);
  }
  return result;
}
async function openSession(env: Env, trace: Trace, signal: AbortSignal): Promise<VpassSession> {
  // Read before anything contacts Vpass (ADR 0160).
  const login = await readPasswordLogin({
    vault: env.LOGIN,
    identity: env.IDENTITY,
    trace,
    signal,
  });
  const cookies = new CookieBag(trace);
  await trace.op("login", () => authenticate(env, cookies, login));
  const cardList = await memberPost(cookies, CARD_LIST_PATH, {
    displayDropdownList: "enable",
  });
  const cards = cardKeys(cardList.json);
  for (const card of cards) cookies.secret(card);
  if (cards.length === 0) throw new Error("Vpass returned no selectable cards");
  return { cookies, cardList, cards };
}
async function captureCard(
  env: Env,
  session: VpassSession,
  selectedCardZeroBased: number,
  started: Date,
  runId: string,
  onPersisted?: OnPersisted,
): Promise<RunSummary> {
  const cardLabel = `card-${String(selectedCardZeroBased + 1).padStart(3, "0")}`;

  const { cookies, cardList, cards } = session;
  const { trace } = cookies;
  const diagnostic = createDiagnostics("vpass", runId);
  let stage = "card-selection";
  let creditFailed = false;
  let benefitFailure: VpassBenefitFailure | null = null;
  try {
    const selectedCard = cards[selectedCardZeroBased];
    if (!selectedCard) {
      throw new Error(
        `Requested card ${selectedCardZeroBased + 1}, but Vpass returned ${cards.length} cards`,
      );
    }
    const selection = await memberPost(cookies, CARD_SELECT_PATH, {
      cardIdentifyKey: selectedCard,
    });
    stage = "statement-discovery";
    const top = await memberPost(cookies, MEISAI_TOP_PATH, {});
    // Capture the independent daily credit snapshot while this card is selected.
    // A snapshot failure does not discard the card's statement evidence.
    try {
      await trace.op("credit-snapshot", async () => {
        await memberPost(cookies, "/memapi/jaxrs/authori/xt_authori_shokai/v1", {});
        await memberPost(cookies, "/memapi/jaxrs/authori/authori_shokai_cvv2_input/v1", {});
        const authori = await memberPost(cookies, "/memapi/jaxrs/authori/authori_shokai/v1", {});
        const revo = await memberPost(cookies, "/memapi/jaxrs/revo/xt_revo_shokai/v1", {});
        // Answers a usage check only (ADR 0152), so its failure keeps the snapshot.
        const cashback = await memberPost(
          cookies,
          "/memapi/jaxrs/vmvalue/vmvalue_shokai/v1",
          {},
        ).then(
          (response) => response.rawText,
          () => undefined,
        );
        // The yearly benefit progress. A failure keeps the credit snapshot and
        // fails the card after its statements are stored.
        const benefit = await memberPost(cookies, "/memapi/jaxrs/myset/v1", {}).then(
          (response) => response.rawText,
          () => undefined,
        );
        const { result: persisted, ...stored } = await persistCreditRun(
          sharedBucket(env.DATA),
          {
            sessionRunId: runId,
            cardLabel,
            startedAt: started.toISOString(),
            completedAt: new Date().toISOString(),
            cardListRawJson: cardList.rawText,
            selectCardRawJson: selection.rawText,
            webMeisaiTopRawJson: top.rawText,
            months: {},
          },
          { authori: authori.rawText, revo: revo.rawText, cashback, benefit },
        );
        benefitFailure = stored.benefitFailure;
        if (persisted.outcome !== "persisted" && persisted.outcome !== "already_persisted")
          throw new Error("credit_persist_incomplete");
        onPersisted?.(`${runId}-credit-${cardLabel}`, persisted.objects.length);
      });
    } catch (error) {
      creditFailed = true;
      const persisted = await persistFailedCard(env, runId, cardLabel, started, "credit").catch(
        () => false,
      );
      if (persisted) onPersisted?.(`${runId}-credit-${cardLabel}`, 0);
      if (
        typeof error === "object" &&
        error !== null &&
        "httpStatus" in error &&
        (error.httpStatus === 401 || error.httpStatus === 403)
      )
        throw error;
    }
    const months = availableMonths(top.json);
    if (months.length === 0) throw new Error(`${cardLabel} returned no available statement months`);
    let pageCount = 0;
    let transactionCount = 0;
    const monthResults: Record<
      string,
      {
        pages: number;
        transactions: number;
      }
    > = {};
    const captures: SharedMonths = {};
    for (const month of months) {
      stage = "statement-collection";
      const result = await trace.op("statement-month", () =>
        collectMonth((path, content) => memberPost(cookies, path, content), month),
      );
      trace.count("statement-pages", result.pages.length);
      captures[month] = result;
      monthResults[month] = {
        pages: result.pages.length,
        transactions: result.transactionCount,
      };
      pageCount += result.pages.length;
      transactionCount += result.transactionCount;
    }
    const summary: RunSummary = {
      runId,
      startedAt: started.toISOString(),
      completedAt: new Date().toISOString(),
      cardCount: cards.length,
      selectedCardIndex: selectedCardZeroBased + 1,
      monthCount: months.length,
      pageCount,
      transactionCount,
    };
    {
      // The shared target stores the sanitized artifact set directly and
      // writes the terminal last; nothing goes to the per-source bucket and
      // the importer is never called (G1-15).
      stage = "shared-persist";
      const outcome = await persistCardRun(sharedBucket(env.DATA), {
        sessionRunId: runId,
        cardLabel,
        startedAt: started.toISOString(),
        completedAt: summary.completedAt,
        cardListRawJson: cardList.rawText,
        selectCardRawJson: selection.rawText,
        webMeisaiTopRawJson: top.rawText,
        months: captures,
      });
      logVpassDiagnostic(sharedRunDiagnostic(runId, cardLabel, outcome));
      // A run whose terminal was not written is not a finished run (G1-01).
      if (!sharedRunPersisted(outcome)) throw new Error("shared_persist_incomplete");
      onPersisted?.(
        `${runId}-${cardLabel}`,
        outcome.result.outcome === "conflict" ? 0 : outcome.result.objects.length,
      );
      if (creditFailed) throw new Error("credit_snapshot_failed");
      if (benefitFailure !== null) throw new Error(`yearly benefit ${benefitFailure}`);
      return summary;
    }
  } catch (error) {
    diagnostic.failure(stage, error);
    {
      // A card that collected nothing is a failed run with no artifact, never
      // an empty success (G1-09). A persist failure here is reported as the
      // original failure: the terminal is simply absent.
      if (stage !== "shared-persist") {
        const persisted = await persistFailedCard(env, runId, cardLabel, started).catch(
          () => false,
        );
        if (persisted) onPersisted?.(`${runId}-${cardLabel}`, 0);
      }
      throw error;
    }
  }
}
/** The failed-run terminal for one card or, with `run`, for a session that
 * failed before a card was selected; with `credit`, for a card's credit
 * snapshot run. */
async function persistFailedCard(
  env: Env,
  runId: string,
  unitKey: string,
  started: Date,
  runKind: "statement" | "credit" = "statement",
  loginError?: LoginReadCode,
): Promise<boolean> {
  const outcome = await persistFailedRun(sharedBucket(env.DATA), {
    sessionRunId: runId,
    unitKey,
    runKind,
    startedAt: started.toISOString(),
    failedAt: new Date().toISOString(),
    ...(loginError ? { loginError } : {}),
  });
  logVpassDiagnostic(
    sharedRunDiagnostic(runKind === "credit" ? `${runId}-credit` : runId, unitKey, outcome),
  );
  return sharedRunPersisted(outcome);
}
async function collectAllCards(
  env: Env,
  scheduledTime: number,
  onPersisted?: (runId: string) => void,
): Promise<AllCardsRunSummary> {
  return withCollectionLease(env, "vpass", async (signal) => {
    const started = new Date(scheduledTime);
    const runId = safeRunId(started);
    let objectCount = 0;
    const recordPersisted: OnPersisted = (persistedRunId, objects) => {
      objectCount += objects;
      onPersisted?.(persistedRunId);
    };

    // Every Vpass request writes a `collector-trace` line (ADR 0135). Seven
    // cards of about fifteen months each write about 600 lines, so the cap
    // is raised.
    const trace = createTrace("vpass", runId, { maxLines: 2000 });
    const diagnostic = createDiagnostics("vpass", runId, { onStage: trace.setStage });
    let session: VpassSession;
    try {
      session = await diagnostic.step("session-open", () => openSession(env, trace, signal));
    } catch (error) {
      diagnostic.finish("failed");
      // The lease ended while the vault was read. Nothing was asked of Vpass.
      if (error instanceof CollectionLeaseAbort) throw error;
      const loginCode = error instanceof LoginReadFailure ? error.code : undefined;
      if (loginCode)
        logVpassDiagnostic({ event: "vpass-login-read-failed", runId, errorCode: loginCode });
      {
        const persisted = await persistFailedCard(
          env,
          runId,
          "run",
          started,
          "statement",
          loginCode,
        ).catch(() => false);
        if (persisted) onPersisted?.(`${runId}-run`);
        throw error;
      }
    }
    const summaries: RunSummary[] = [];
    const failures: number[] = [];
    for (let index = 0; index < session.cards.length; index += 1) {
      // A holder that stopped itself (ADR 0085) contacts the provider no more:
      // the abort leaves the loop instead of counting as one failed card.
      signal.throwIfAborted();
      try {
        summaries.push(
          await diagnostic.step("card-collection", () =>
            trace.op("card", () =>
              captureCard(env, session, index, started, runId, recordPersisted),
            ),
          ),
        );
      } catch {
        failures.push(index + 1);
      }
    }
    const summary: AllCardsRunSummary = {
      runId,
      startedAt: started.toISOString(),
      completedAt: new Date().toISOString(),
      cardCount: session.cards.length,
      successCount: summaries.length,
      failureCount: failures.length,
      monthCount: summaries.reduce((total, item) => total + item.monthCount, 0),
      pageCount: summaries.reduce((total, item) => total + item.pageCount, 0),
      transactionCount: summaries.reduce((total, item) => total + item.transactionCount, 0),
      objectCount,
    };
    logVpassDiagnostic({ event: "vpass-daily-collection-complete", ...summary });
    diagnostic.finish(
      failures.length === 0 ? "success" : summaries.length === 0 ? "failed" : "partial",
    );
    if (failures.length > 0) {
      throw new Error(`${failures.length} of ${session.cards.length} card collections failed`);
    }
    return summary;
  });
}
export default {
  async fetch(request: Request, _env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, service: "kogane-vpass-collector-poc" });
    }
    return Response.json({ error: "Not found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/**
 * Private service-binding collection; public HTTP cannot invoke collection.
 * One run per card: the shared helpers list each persisted run once and at
 * most `MAX_RUN_IDS` of them, and a collection with more runs than that is
 * `run_ids_over_limit` rather than a `completed` naming a subset.
 */
export async function alarmCollection(
  env: Env,
  _cron: string,
  scheduledTime: number,
): Promise<ScheduledResult> {
  const runIds: string[] = [];
  try {
    await collectAllCards(env, scheduledTime, (runId) => runIds.push(runId));
    return scheduledCompletion(runIds);
  } catch (error) {
    return scheduledFailure(error, runIds);
  }
}
