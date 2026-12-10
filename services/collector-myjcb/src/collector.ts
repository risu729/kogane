import type { DocumentBudget } from "./documents";
import { collectCredit, collectionStage, type CreditStop } from "./credit";
import { connectionStopCode } from "./credit";
export { collectCredit, connectionStopCode, validateCreditCsvText } from "./credit";
export type { CreditReadClient, CreditExportMode, CreditStop } from "./credit";
import { collectJPoint, isObservedJPointProduct } from "./jpoint";
import { collectJPointHistory } from "./jpoint-history";
import { collectDebit, collectDebitOther } from "./debit";
import { safeErrorDetails } from "../../../packages/collector-diagnostics/src/index";
import type { createTrace } from "../../../packages/collector-diagnostics/src/trace";
import { decodeMyJcbHtml, type MyJcbFetch, MyJcbReadClient } from "./client";
import { CookieJar, responseCookieValues } from "./cookie-jar";
import {
  loginWithBitwardenPasskey,
  loginWithOfficialProtection,
  type LoginTrace,
} from "./login-protection";
import { extractCreditMenuLinkId, parseCardInventory } from "./parsers";
import { allowedUrl, MYJCB_ORIGIN } from "./policy";
import {
  currentCardKey,
  switchedConnectionId,
  switchToCard,
  type CardSwitchPlan,
} from "./card-switch";
import type {
  CardSwitchSummary,
  ConnectionStopCode,
  ConnectionSummary,
  ExportOffer,
  MyJcbCredential,
  RawArtifact,
  SchedulePage,
  SessionCredential,
  UnreadMonth,
} from "./types";
import { HumanRequiredError, StopConditionError } from "./types";

export interface ConnectionCollection {
  readonly summary: ConnectionSummary;
  readonly artifacts: readonly RawArtifact[];
  /**
   * The cards the run reached by switching this connection's login (ADR
   * 0137), each its own connection; absent when the connection has no
   * switch plan.
   */
  readonly switched?: readonly ConnectionCollection[];
}

type Op = <T>(name: string, action: () => Promise<T>) => Promise<T>;

export async function collectConnection(options: {
  diagnostic?: ReturnType<
    typeof import("../../../packages/collector-diagnostics/src/index").createDiagnostics
  >;
  browserBinding: BrowserRun;
  credential: MyJcbCredential;
  documentBudget?: DocumentBudget;
  /** The run's `collector-trace` emitter (ADR 0135); without it nothing is traced. */
  trace?: CollectorTrace;
  /** The cards this login switches to after its own (ADR 0137). */
  cardSwitch?: CardSwitchPlan;
  /** No switch starts at or after this time (epoch ms), so the run persists in time. */
  switchDeadline?: number;
  now?: () => number;
}): Promise<ConnectionCollection> {
  const trace = options.trace;
  const op: Op = (name, action) => (trace ? trace.op(name, action) : action());
  const fetcher = trace ? tracedFetch(trace) : undefined;
  const login = await loginStage(() =>
    op("login", async () =>
      options.credential.bootstrapMode === "password"
        ? await loginWithOfficialProtection(options.browserBinding, options.credential, trace)
        : options.credential.bootstrapMode === "passkey"
          ? await loginWithBitwardenPasskey(options.browserBinding, options.credential, trace)
          : await restoreSession(options.credential, fetcher, trace),
    ),
  );
  try {
    const plan = options.cardSwitch;
    // The login lands on whichever card the provider shows first; a switch
    // plan names that card, so a different one stops before anything is
    // stored under the wrong connection (ADR 0137).
    if (plan !== undefined && currentCardKey(login.mypageHtml) !== plan.root)
      throw new StopConditionError(
        "MyJCB login does not show the configured root card",
        "card-switch-root",
      );
    const client = new MyJcbReadClient(login.jar, login.userAgent, fetcher);
    const card = {
      bootstrapMode: options.credential.bootstrapMode,
      cookieCount: () => login.jar.count(),
      op,
      ...(options.documentBudget === undefined ? {} : { documentBudget: options.documentBudget }),
    };
    const root = await collectCard(client, login.mypageHtml, {
      ...card,
      connectionId: options.credential.connectionId,
    });
    if (plan === undefined) return root;
    const switched = await collectSwitchedCards(client, plan, {
      ...card,
      rootConnectionId: options.credential.connectionId,
      now: options.now ?? Date.now,
      ...(options.switchDeadline === undefined ? {} : { deadline: options.switchDeadline }),
      ...(trace === undefined ? {} : { secret: (value: string) => trace.secret(value) }),
    });
    return {
      summary: { ...root.summary, cardSwitch: switched.outcome },
      artifacts: root.artifacts,
      switched: switched.cards,
    };
  } finally {
    if (options.diagnostic) await options.diagnostic.step("browser-close", () => login.close());
    else await login.close();
  }
}

interface CardOptions {
  readonly connectionId: string;
  readonly bootstrapMode: MyJcbCredential["bootstrapMode"];
  readonly cookieCount: () => number;
  readonly op: Op;
  readonly documentBudget?: DocumentBudget;
  readonly rootConnectionId?: string;
}

/**
 * One card's collection from the mypage that shows it: credit months and
 * exports, debit statements, J-POINT and its history, and the discovery
 * record. Throws a stop condition when the card stopped before anything was
 * kept; a stop after that is recorded on its summary.
 */
async function collectCard(
  client: MyJcbReadClient,
  mypageHtml: string,
  options: CardOptions,
): Promise<ConnectionCollection> {
  const { op } = options;
  const cards = await collectionStage("collect-discovery", async () =>
    parseCardInventory(mypageHtml),
  );
  const artifacts: RawArtifact[] = [];
  let periodCount = 0;
  let unreadMonths: readonly UnreadMonth[] = [];
  let exportOffers: readonly ExportOffer[] = [];
  let documentResults: ConnectionSummary["documentResults"];
  let documentCode: ConnectionSummary["documentCode"];
  let schedulePages: readonly SchedulePage[] = [];
  let stop: CreditStop | undefined;
  let debitOtherCode: ConnectionSummary["debitOtherCode"];

  const creditLinkId = extractCreditMenuLinkId(mypageHtml);
  if (creditLinkId) {
    const credit = await collectionStage("collect-credit", () =>
      op("collect-credit", () =>
        collectCredit(client, creditLinkId, {
          exports: "fetch",
          ...(options.documentBudget === undefined
            ? {}
            : { documentBudget: options.documentBudget }),
        }),
      ),
    );
    artifacts.push(...credit.artifacts);
    periodCount += credit.periodCount;
    unreadMonths = credit.unreadMonths;
    exportOffers = credit.exportOffers;
    documentResults = credit.documentResults;
    documentCode = credit.documentCode;
    schedulePages = credit.schedulePages;
    stop = credit.stop;
  }
  // A connection stops where its credit months stopped: nothing further is
  // read (ADR 0005's amendment).
  if (
    stop === undefined &&
    mypageHtml.includes("/iss-pc/member/debit/details/debitDetailMenu.html")
  ) {
    const debit = await collectionStage("collect-debit", () =>
      op("collect-debit", () => collectDebit(client, options.documentBudget)),
    );
    artifacts.push(...debit.artifacts);
    periodCount += debit.periodCount;
    unreadMonths = [...unreadMonths, ...debit.unreadMonths];
    stop = debit.stop;
    if (stop === undefined) {
      const other = await op("collect-debit-other", () => collectDebitOther(client));
      artifacts.push(...other.artifacts);
      debitOtherCode = other.code;
    }
  }
  if (artifacts.length === 0) {
    throw new StopConditionError(
      "MyJCB mypage exposed neither an allowlisted credit nor debit route",
      "collect-route",
    );
  }

  const point =
    stop === undefined
      ? await op("collect-jpoint", () => collectJPoint(client, mypageHtml))
      : {
          code: isObservedJPointProduct(mypageHtml)
            ? ("stopped" as const)
            : ("unsupported" as const),
          artifacts: [],
        };
  artifacts.push(...point.artifacts);
  const pointHistory =
    stop === undefined
      ? await op("collect-jpoint-history", () =>
          collectJPointHistory(client, mypageHtml, point.artifacts),
        )
      : {
          code: isObservedJPointProduct(mypageHtml)
            ? ("stopped" as const)
            : ("unsupported" as const),
          artifacts: [],
        };
  artifacts.push(...pointHistory.artifacts);

  const discovery = {
    schemaVersion: 1,
    bootstrapMode: options.bootstrapMode,
    cards,
    periodCount,
    cookieCount: options.cookieCount(),
    // The keys the Processor's discovery validator admits, and no others: a
    // switched card says so in the manifest, not here.
    limitations: [
      options.bootstrapMode === "passkey"
        ? "Passkey bootstrap uses an imported Bitwarden credential with a zero signature counter."
        : "Passkey renewal remains human-operated; session bootstrap is short-lived.",
    ],
  };
  artifacts.push({
    dataset: "discovery",
    filename: "discovery.json",
    body: JSON.stringify(discovery),
    mediaType: "application/json",
  });
  return {
    summary: {
      ...(debitOtherCode === undefined ? {} : { debitOtherCode }),
      jpointCode: point.code,
      ...(pointHistory.code === "unsupported" ? {} : { jpointHistoryCode: pointHistory.code }),
      connectionId: options.connectionId,
      bootstrapMode: options.bootstrapMode,
      ...(options.rootConnectionId === undefined
        ? {}
        : { reachedBy: "switch" as const, rootConnectionId: options.rootConnectionId }),
      // A month whose rows are kept unread, or a stop that left months
      // unread, is missing from what this connection set out to collect,
      // so it is `partial`, never `success` (ADR 0026, INV05). Schedule
      // pages are not months: their outcome is recorded beside the months
      // and never decides the status (ADR 0005's amendment (c)).
      status: unreadMonths.length === 0 && stop === undefined ? "success" : "partial",
      cardCount: Math.max(cards.length, 1),
      periodCount,
      artifactCount: artifacts.length,
      ...(stop === undefined
        ? {}
        : {
            stopCode: stop.code,
            stopPosition: stop.position,
            capturedMonthCount: stop.capturedMonthCount,
          }),
      ...(unreadMonths.length === 0 ? {} : { unreadMonths }),
      ...(exportOffers.length === 0 ? {} : { exportOffers }),
      ...(documentResults === undefined || documentResults.length === 0 ? {} : { documentResults }),
      ...(documentCode === undefined ? {} : { documentCode }),
      ...(schedulePages.length === 0
        ? {}
        : {
            schedulePages,
            schedulePageCount: schedulePages.filter(
              (page) => page.code === "scheduled_payments_page",
            ).length,
          }),
    },
    artifacts,
  };
}

/**
 * The plan's cards, in order, each reached by switching the login's display
 * and collected as its own connection (ADR 0137). A card the switch could not
 * reach, or one whose collection stopped before anything was kept, is a
 * failed connection with its closed code; the next card is still tried. Once
 * a response says the session is unusable, or the deadline has passed, no
 * further card is switched to and each one left is failed with that reason.
 * The display is switched back to the root card at the end.
 */
async function collectSwitchedCards(
  client: MyJcbReadClient,
  plan: CardSwitchPlan,
  options: Omit<CardOptions, "connectionId" | "rootConnectionId"> & {
    readonly rootConnectionId: string;
    readonly now: () => number;
    readonly deadline?: number;
    readonly secret?: (value: string) => void;
  },
): Promise<{
  readonly cards: readonly ConnectionCollection[];
  readonly outcome: CardSwitchSummary;
}> {
  const cards: ConnectionCollection[] = [];
  let blocked: ConnectionStopCode | undefined =
    client.sessionStopStatus === undefined ? undefined : "card_switch_stopped";
  let reachedCount = 0;
  // Whether the display may show another card than the root now: a reached
  // card, or a switch that landed on the wrong one.
  let moved = false;
  for (const key of plan.cards) {
    const connectionId = switchedConnectionId(options.rootConnectionId, key);
    if (
      blocked === undefined &&
      options.deadline !== undefined &&
      options.now() >= options.deadline
    )
      blocked = "card_switch_deadline";
    if (blocked !== undefined) {
      cards.push(failedSwitchedCard(connectionId, options, blocked));
      continue;
    }
    let mypageHtml: string;
    try {
      mypageHtml = await options.op("card-switch", () => switchToCard(client, key, options.secret));
    } catch (error) {
      cards.push(failedSwitchedCard(connectionId, options, connectionStopCode(error)));
      if (error instanceof StopConditionError && error.code === "card-switch-mismatch")
        moved = true;
      if (client.sessionStopStatus !== undefined) blocked = "card_switch_stopped";
      continue;
    }
    reachedCount += 1;
    moved = true;
    try {
      cards.push(await collectCard(client, mypageHtml, { ...options, connectionId }));
    } catch (error) {
      cards.push(failedSwitchedCard(connectionId, options, connectionStopCode(error)));
    }
    if (client.sessionStopStatus !== undefined) blocked = "card_switch_stopped";
  }
  // The next login should land where this one did; the switch back is best
  // effort and decides nothing about what was collected.
  if (moved && blocked === undefined) {
    try {
      await options.op("card-switch-back", () => switchToCard(client, plan.root, options.secret));
    } catch {
      /* The next run's root check stops a login that lands elsewhere. */
    }
  }
  return {
    cards,
    outcome: {
      code: reachedCount === plan.cards.length ? "complete" : "partial",
      cardCount: plan.cards.length,
      reachedCount,
    },
  };
}

/** A switched card that kept nothing: its own failed unit with a closed code. */
export function failedSwitchedCard(
  connectionId: string,
  options: {
    readonly bootstrapMode: MyJcbCredential["bootstrapMode"];
    readonly rootConnectionId: string;
  },
  code: ConnectionStopCode,
): ConnectionCollection {
  return {
    summary: {
      connectionId,
      bootstrapMode: options.bootstrapMode,
      reachedBy: "switch",
      rootConnectionId: options.rootConnectionId,
      status: code === "human_required" ? "human-required" : "failed",
      cardCount: 0,
      periodCount: 0,
      artifactCount: 0,
      stopCode: code,
      capturedMonthCount: 0,
    },
    artifacts: [],
  };
}

/**
 * Login and session restore: a person being needed stays
 * `HumanRequiredError`, a passkey stage keeps its own condition, and anything
 * else becomes the `login` condition, so every error that leaves
 * `collectConnection` names its stage.
 */
async function loginStage<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof HumanRequiredError) throw error;
    if (error instanceof StopConditionError && error.code !== "unknown-upstream-state") throw error;
    throw Object.assign(new StopConditionError("MyJCB login stopped", "login"), {
      httpStatus: safeErrorDetails(error).httpStatus,
    });
  }
}

export function parseCredentials(value: string): MyJcbCredential[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) {
    throw new Error("MYJCB_CONNECTIONS_JSON must be a JSON array");
  }
  return parseCredentialItems(parsed);
}

export function parseCredentialSecrets(values: readonly string[]): MyJcbCredential[] {
  const items: unknown[] = [];
  for (const value of values) {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) items.push(...parsed);
    else items.push(parsed);
  }
  return parseCredentialItems(items);
}

function parseCredentialItems(parsed: readonly unknown[]): MyJcbCredential[] {
  if (parsed.length === 0 || parsed.length > 16) {
    throw new Error("MYJCB_CONNECTIONS_JSON must contain 1 to 16 connections");
  }
  const ids = new Set<string>();
  return parsed.map((item, index) => {
    if (!isRecord(item)) throw new Error(`MyJCB connection ${index + 1} is malformed`);
    const connectionId = item.connectionId;
    const bootstrapMode = item.bootstrapMode;
    if (typeof connectionId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(connectionId)) {
      throw new Error(`MyJCB connection ${index + 1} has an invalid connectionId`);
    }
    if (ids.has(connectionId)) throw new Error("MyJCB connection IDs must be unique");
    ids.add(connectionId);
    if (bootstrapMode === "password") {
      const userId = item.userId;
      const password = item.password;
      if (typeof userId !== "string" || userId.trim() === "") {
        throw new Error(`MyJCB connection ${index + 1} is missing userId`);
      }
      if (typeof password !== "string" || password === "") {
        throw new Error(`MyJCB connection ${index + 1} is missing password`);
      }
      return { connectionId, bootstrapMode, userId, password };
    }
    if (bootstrapMode === "session") {
      const userAgent = item.userAgent;
      const cookies = item.cookies;
      if (typeof userAgent !== "string" || userAgent.trim() === "") {
        throw new Error(`MyJCB connection ${index + 1} is missing userAgent`);
      }
      if (!Array.isArray(cookies) || cookies.length === 0 || cookies.length > 100) {
        throw new Error(`MyJCB connection ${index + 1} has invalid session cookies`);
      }
      const normalizedCookies = cookies.map((cookie, cookieIndex) => {
        if (
          !isRecord(cookie) ||
          typeof cookie.name !== "string" ||
          typeof cookie.value !== "string"
        ) {
          throw new Error(`MyJCB connection ${index + 1} cookie ${cookieIndex + 1} is malformed`);
        }
        if (cookie.domain !== undefined && typeof cookie.domain !== "string") {
          throw new Error(`MyJCB connection ${index + 1} cookie domain is malformed`);
        }
        if (cookie.path !== undefined && typeof cookie.path !== "string") {
          throw new Error(`MyJCB connection ${index + 1} cookie path is malformed`);
        }
        if (cookie.secure !== undefined && typeof cookie.secure !== "boolean") {
          throw new Error(`MyJCB connection ${index + 1} cookie secure flag is malformed`);
        }
        if (cookie.expires !== undefined && typeof cookie.expires !== "number") {
          throw new Error(`MyJCB connection ${index + 1} cookie expiry is malformed`);
        }
        return {
          name: cookie.name,
          value: cookie.value,
          ...(cookie.domain === undefined ? {} : { domain: cookie.domain }),
          ...(cookie.path === undefined ? {} : { path: cookie.path }),
          ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
          ...(cookie.expires === undefined ? {} : { expires: cookie.expires }),
        };
      });
      return { connectionId, bootstrapMode, userAgent, cookies: normalizedCookies };
    }
    if (bootstrapMode === "passkey") {
      const credentialId = item.credentialId;
      const privateKey = item.privateKey;
      const rpId = item.rpId;
      const userHandle = item.userHandle;
      const counter = item.counter;
      const discoverable = item.discoverable;
      const userName = item.userName;
      const userDisplayName = item.userDisplayName;
      if (typeof credentialId !== "string" || !isBitwardenCredentialId(credentialId)) {
        throw new Error(`MyJCB connection ${index + 1} has an invalid passkey credentialId`);
      }
      if (typeof privateKey !== "string" || !isBase64Url(privateKey)) {
        throw new Error(`MyJCB connection ${index + 1} has an invalid passkey privateKey`);
      }
      if (rpId !== "my.jcb.co.jp" && rpId !== "jcb.co.jp") {
        throw new Error(`MyJCB connection ${index + 1} has an unexpected passkey rpId`);
      }
      if (typeof userHandle !== "string" || !isBase64Url(userHandle)) {
        throw new Error(`MyJCB connection ${index + 1} has an invalid passkey userHandle`);
      }
      if (counter !== 0) {
        throw new Error(`MyJCB connection ${index + 1} has a stateful passkey counter`);
      }
      if (discoverable !== true) {
        throw new Error(`MyJCB connection ${index + 1} passkey is not discoverable`);
      }
      if (userName !== undefined && typeof userName !== "string") {
        throw new Error(`MyJCB connection ${index + 1} passkey userName is malformed`);
      }
      if (userDisplayName !== undefined && typeof userDisplayName !== "string") {
        throw new Error(`MyJCB connection ${index + 1} passkey userDisplayName is malformed`);
      }
      return {
        connectionId,
        bootstrapMode,
        credentialId,
        privateKey,
        rpId,
        userHandle,
        counter,
        discoverable,
        ...(userName === undefined ? {} : { userName }),
        ...(userDisplayName === undefined ? {} : { userDisplayName }),
      };
    }
    throw new Error(`MyJCB connection ${index + 1} has an unsupported bootstrapMode`);
  });
}

function isBitwardenCredentialId(value: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value) ||
    (value.startsWith("b64.") && isBase64Url(value.slice(4)))
  );
}

function isBase64Url(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return false;
  try {
    const standard = value.replace(/-/gu, "+").replace(/_/gu, "/");
    atob(standard.padEnd(Math.ceil(standard.length / 4) * 4, "="));
    return true;
  } catch {
    return false;
  }
}

async function restoreSession(
  credential: SessionCredential,
  fetcher: MyJcbFetch | undefined,
  trace: Pick<LoginTrace, "secret"> | undefined,
): Promise<{
  readonly jar: CookieJar;
  readonly userAgent: string;
  readonly mypageHtml: string;
  readonly close: () => Promise<void>;
}> {
  for (const cookie of credential.cookies) trace?.secret(cookie.value);
  const jar = new CookieJar();
  jar.importBrowserCookies(credential.cookies, new URL(MYJCB_ORIGIN));
  const client = new MyJcbReadClient(jar, credential.userAgent, fetcher);
  const response = await client.get("mypage");
  const html = decodeMyJcbHtml(response.body, response.contentType);
  if (!/(?:ログアウト|toHeaderUserLogout)/u.test(html)) {
    throw new Error(`Restored MyJCB session did not reach ${allowedUrl("mypage").pathname}`);
  }
  return { jar, userAgent: credential.userAgent, mypageHtml: html, close: async () => {} };
}

type CollectorTrace = ReturnType<typeof createTrace>;

/**
 * Each read request writes one `http` line. A cookie the response sets is
 * registered before that line is written, so its value can never appear in
 * one (ADR 0135).
 */
function tracedFetch(trace: CollectorTrace): MyJcbFetch {
  const send = trace.fetch(async (input, init) => {
    const response = await fetch(input, init);
    for (const value of responseCookieValues(response.headers)) trace.secret(value);
    return response;
  });
  return (input, init) => send(input, init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
