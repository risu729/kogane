// Fumi's exclusive owner for provider login notices (ADR 0140).
//
// A notice is `handled` only when Fumi verified the provider's DKIM domain
// and either a collector login, an explicit service report or a matching
// reviewed MoneyForward refresh explains the notice. In other cases Fumi's
// own rules decide how the owner hears of it. The owner reads the mail text in memory
// only: what it stores and logs is the provider, closed codes, digests and
// instants.

export const LOGIN_NOTICE_PLUGIN_ID = "kogane-login-notice";
export const LOGIN_NOTICE_MANIFEST_VERSION = "1.2.0";

type Precision = "seconds" | "minute" | "none";
interface Reading {
  /** The stated login instant (epoch ms), absent when the notice states none. */
  at?: number;
  precision: Precision;
  /** The collector channel the notice names, when it names one. */
  channel?: string;
  /** Set only for the exact, provider-stated combination of service and channel. */
  reportedService?: "moneyforward";
}
interface Provider {
  source: string;
  from: string;
  subject: { equals: string } | { prefix: string };
  domain: string;
  /**
   * null: the body contradicts Kogane or cannot be read. `receivedAt` (epoch
   * ms, Fumi's receipt) dates a notice that states no year.
   */
  read(subject: string, text: string | undefined, receivedAt: number): Reading | null;
}

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
function jst(
  year: string,
  month: string,
  day: string,
  hour: string,
  minute: string,
  second = "0",
): number | null {
  const parts = [year, month, day, hour, minute, second].map(Number);
  const [y, mo, d, h, mi, s] = parts as [number, number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const at = Date.UTC(y, mo - 1, d, h, mi, s) - JST_OFFSET_MS;
  const check = new Date(at + JST_OFFSET_MS);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return at;
}
/**
 * A JST instant stated without a year: the year of Fumi's receipt in JST, or the
 * year before when that would put the login more than a day after the receipt
 * (a notice sent across New Year).
 */
function jstWithoutYear(
  receivedAt: number,
  month: string,
  day: string,
  hour: string,
  minute: string,
  second: string,
): number | null {
  const year = new Date(receivedAt + JST_OFFSET_MS).getUTCFullYear();
  const same = jst(String(year), month, day, hour, minute, second);
  if (same !== null && same <= receivedAt + 24 * 60 * 60 * 1000) return same;
  return jst(String(year - 1), month, day, hour, minute, second);
}
function lines(text: string): string[] {
  return text.split(/\r?\n/u).map((line) => line.trim());
}
/** The line after a `■heading` line, if exactly one such heading exists. */
function after(all: readonly string[], heading: string): string | undefined {
  const found = all.flatMap((line, index) => (line === heading ? [index] : []));
  if (found.length !== 1) return undefined;
  return all[found[0]! + 1];
}

/** SBI証券's notice channel → the collector channel that causes it (only the observed one). */
const SBI_CHANNELS: Readonly<Record<string, string>> = { 米国株アプリ: "foreign-kabu-app" };
/** PRESTIA's sign-on channel → the collector channel that causes it (only the observed one). */
const PRESTIA_CHANNELS: Readonly<Record<string, string>> = { スマホアプリ: "mobile-app" };
const PRESTIA_SIGN_ON =
  /(\d{1,2})月(\d{1,2})日(\d{1,2})時(\d{1,2})分(\d{1,2})秒頃（日本標準時）、([^\n、]+?)へのサインオンがございました/gu;

export const LOGIN_NOTICE_PROVIDERS: readonly Provider[] = [
  {
    source: "sbi-securities",
    from: "info@sbisec.co.jp",
    subject: { equals: "ログイン通知" },
    domain: "sbisec.co.jp",
    read(_subject, text) {
      if (text === undefined) return null;
      const all = lines(text);
      const when = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2})$/u.exec(
        after(all, "■ログイン日時") ?? "",
      );
      const stated = after(all, "■ログインチャネル");
      const service = after(all, "■他社提供の資産管理サービス");
      if (!when || !stated) return null;
      const at = jst(when[1]!, when[2]!, when[3]!, when[4]!, when[5]!);
      if (at === null) return null;
      if (service === "マネーフォワード" && stated === "メインサイト")
        return { at, precision: "minute", reportedService: "moneyforward" };
      if (service !== "-" || !Object.hasOwn(SBI_CHANNELS, stated)) return null;
      return { at, precision: "minute", channel: SBI_CHANNELS[stated]! };
    },
  },
  {
    source: "epos",
    from: "info@01epos.jp",
    subject: { equals: "エポスＮｅｔより「ログインのお知らせ」" },
    domain: "01epos.jp",
    read(_subject, text) {
      if (text === undefined) return null;
      const stated = lines(text).filter((line) => line.startsWith("ログイン日時"));
      if (stated.length !== 1) return null;
      const when = /^ログイン日時：(\d{4})年(\d{1,2})月(\d{1,2})日 (\d{1,2}):(\d{2})$/u.exec(
        stated[0]!,
      );
      if (!when) return null;
      const at = jst(when[1]!, when[2]!, when[3]!, when[4]!, when[5]!);
      return at === null ? null : { at, precision: "minute", channel: "epos-net" };
    },
  },
  {
    source: "sbi-vc-trade",
    from: "no-reply@sbivc.co.jp",
    subject: { equals: "【SBI VCトレード】ログインのお知らせ" },
    domain: "sbivc.co.jp",
    read: () => ({ precision: "none" }),
  },
  {
    source: "mobile-suica",
    from: "noreply@id.jreast.co.jp",
    subject: { equals: "[JRE ID]ログイン通知" },
    domain: "id.jreast.co.jp",
    read: () => ({ precision: "none" }),
  },
  {
    source: "moneyforward-me",
    from: "do_not_reply@moneyforward.com",
    subject: { equals: "マネーフォワード ID 新しい環境からログインがありました" },
    domain: "moneyforward.com",
    read(_subject, text) {
      if (text === undefined) return null;
      const all = lines(text);
      const stated = all.filter((line) => line.startsWith("ログイン日時："));
      const methods = all.filter((line) => line.startsWith("認証方式："));
      if (stated.length !== 1 || methods.length !== 1) return null;
      if (methods[0]!.slice("認証方式：".length).trim() !== "パスキー") return null;
      const when = /^(\d{4})年(\d{1,2})月(\d{1,2})日 (\d{1,2})時(\d{1,2})分(\d{1,2})秒$/u.exec(
        stated[0]!.slice("ログイン日時：".length).trim(),
      );
      if (!when) return null;
      const at = jst(when[1]!, when[2]!, when[3]!, when[4]!, when[5]!, when[6]!);
      return at === null ? null : { at, precision: "seconds" };
    },
  },
  {
    source: "prestia-bank",
    from: "service@smbctb.co.jp",
    subject: { equals: "[SMBC信託銀行] サインオン認証成功のお知らせ" },
    domain: "smbctb.co.jp",
    read(_subject, text, receivedAt) {
      if (text === undefined) return null;
      const stated = [...text.matchAll(PRESTIA_SIGN_ON)];
      if (stated.length !== 1) return null;
      const when = stated[0]!;
      const channel = PRESTIA_CHANNELS[when[6]!.trim()];
      if (!channel) return null;
      const at = jstWithoutYear(receivedAt, when[1]!, when[2]!, when[3]!, when[4]!, when[5]!);
      return at === null ? null : { at, precision: "seconds", channel };
    },
  },
  {
    source: "vpoint",
    from: "mytc@tsite.jp",
    subject: { prefix: "Vポイントサイトログインのお知らせ" },
    domain: "tsite.jp",
    read(subject) {
      const when =
        /^Vポイントサイトログインのお知らせ\s+(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u.exec(
          subject.trim(),
        );
      if (!when) return null;
      const at = jst(when[1]!, when[2]!, when[3]!, when[4]!, when[5]!, when[6]!);
      return at === null ? null : { at, precision: "seconds" };
    },
  },
];

function subjectClause(provider: Provider): string {
  return "equals" in provider.subject
    ? `subject == ${JSON.stringify(provider.subject.equals)}`
    : `subject.startsWith(${JSON.stringify(provider.subject.prefix)})`;
}

export const LOGIN_NOTICE_MANIFEST_JSON = JSON.stringify({
  schemaVersion: 1,
  pluginId: LOGIN_NOTICE_PLUGIN_ID,
  version: LOGIN_NOTICE_MANIFEST_VERSION,
  protocol: "fumi-offer-v1",
  mode: "exclusive",
  inputFields: ["subject", "from"],
  offerInputFields: ["from", "subject", "text", "authenticatedDomain"],
  capabilities: ["offer"],
  match: LOGIN_NOTICE_PROVIDERS.map(
    (provider) => `(from == ${JSON.stringify(provider.from)} && ${subjectClause(provider)})`,
  ).join(" || "),
});

export type OwnerResult =
  | "handled"
  | "not_applicable"
  | "retryable_error"
  | "rejected"
  | "uncertain"
  | "not_found";
export interface OwnerReceipt {
  schemaVersion: 1;
  operationId: string;
  requestSha256: string;
  result: OwnerResult;
}
interface ReceiptRequest {
  schemaVersion: 1;
  operationId: string;
  requestSha256: string;
}
export interface LoginNoticeOffer extends ReceiptRequest {
  kind: "owner";
  attempt: { generation: number; expiresAt: number };
  source: { eventId: string; rawSha256: string; receivedAt: string };
  pluginId: string;
  manifestVersion: string;
  manifestSha256: string;
  input: {
    from?: string;
    subject?: string;
    text?: string;
    authenticatedDomain?: string | null;
    [key: string]: unknown;
  };
}

const encoder = new TextEncoder();
const DIGEST = /^[a-f0-9]{64}$/u;
const VERSION = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const PLUGIN = /^[a-z][a-z0-9-]{0,63}$/u;

function invalid(): Error {
  return new Error("invalid_fumi_owner_request");
}
function object(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  if (keys && Object.keys(value).some((key) => !keys.includes(key))) throw invalid();
  return value as Record<string, unknown>;
}
function bounded(value: unknown, maximum: number): value is string {
  return typeof value === "string" && encoder.encode(value).byteLength <= maximum;
}
function isoTime(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
export function canonicalJson(value: unknown): string {
  const canonical = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object")
      return Object.fromEntries(
        Object.keys(item)
          .sort()
          .map((key) => [key, canonical((item as Record<string, unknown>)[key])]),
      );
    return item;
  };
  return JSON.stringify(canonical(value));
}
export async function sha256Hex(value: string): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
}
/** Fumi's request digest: the canonical request without `attempt` and the digest itself. */
export async function ownerRequestSha256(request: Record<string, unknown>): Promise<string> {
  const body = Object.fromEntries(
    Object.entries(request).filter(([key]) => key !== "attempt" && key !== "requestSha256"),
  );
  return sha256Hex(canonicalJson(body));
}

export function parseReceiptRequest(value: unknown): ReceiptRequest {
  const item = object(value, ["schemaVersion", "operationId", "requestSha256"]);
  if (
    item["schemaVersion"] !== 1 ||
    typeof item["operationId"] !== "string" ||
    !DIGEST.test(item["operationId"]) ||
    typeof item["requestSha256"] !== "string" ||
    !DIGEST.test(item["requestSha256"])
  )
    throw invalid();
  return item as unknown as ReceiptRequest;
}

/**
 * The envelope is strict; `input` keeps keys it does not know (ADR 0140
 * decision 3), so a field Fumi adds cannot turn every notice into an owner
 * failure. The digest covers whatever was sent.
 */
export async function parseLoginNoticeOffer(value: unknown): Promise<LoginNoticeOffer> {
  const item = object(value, [
    "schemaVersion",
    "kind",
    "operationId",
    "requestSha256",
    "attempt",
    "source",
    "pluginId",
    "manifestVersion",
    "manifestSha256",
    "input",
  ]);
  parseReceiptRequest({
    schemaVersion: item["schemaVersion"],
    operationId: item["operationId"],
    requestSha256: item["requestSha256"],
  });
  const source = object(item["source"], ["eventId", "rawSha256", "receivedAt"]);
  const attempt = object(item["attempt"], ["generation", "expiresAt"]);
  const input = object(item["input"]);
  if (
    item["kind"] !== "owner" ||
    typeof item["pluginId"] !== "string" ||
    !PLUGIN.test(item["pluginId"]) ||
    typeof item["manifestVersion"] !== "string" ||
    !VERSION.test(item["manifestVersion"]) ||
    typeof item["manifestSha256"] !== "string" ||
    !DIGEST.test(item["manifestSha256"]) ||
    typeof source["eventId"] !== "string" ||
    !DIGEST.test(source["eventId"]) ||
    typeof source["rawSha256"] !== "string" ||
    !DIGEST.test(source["rawSha256"]) ||
    !isoTime(source["receivedAt"]) ||
    !Number.isSafeInteger(attempt["generation"]) ||
    (attempt["generation"] as number) < 0 ||
    !Number.isSafeInteger(attempt["expiresAt"])
  )
    throw invalid();
  for (const field of ["from", "subject"] as const)
    if (input[field] !== undefined && !bounded(input[field], 4096)) throw invalid();
  if (input["text"] !== undefined && !bounded(input["text"], 16 * 1024)) throw invalid();
  const domain = input["authenticatedDomain"];
  if (domain !== undefined && domain !== null && !bounded(domain, 255)) throw invalid();
  if ((await ownerRequestSha256(item)) !== item["requestSha256"]) throw invalid();
  return item as unknown as LoginNoticeOffer;
}

export function receiptOf(request: ReceiptRequest, result: OwnerResult): OwnerReceipt {
  return {
    schemaVersion: 1,
    operationId: request.operationId,
    requestSha256: request.requestSha256,
    result,
  };
}

/** What the notice asks of the login records, or why it asks nothing. */
export type NoticeVerdict =
  | { kind: "decline"; source: string | null; reason: string }
  | { kind: "reported"; source: string; loginAt: number }
  | {
      kind: "match";
      source: string;
      channel?: string;
      /** The instant the notice is matched against (stated, else Fumi's receipt). */
      loginAt: number;
      /**
       * The latest instant the notice's login can be at: the stated instant,
       * the end of a stated minute, or Fumi's receipt. Records not after it are
       * preferred, the latest first.
       */
      latest: number;
      /** Inclusive window bounds (epoch ms). */
      from: number;
      to: number;
    };

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** How long before the stated minute the press that caused the login may be recorded. */
const REFRESH_LEAD = 4 * MINUTE;

export function judgeNotice(offer: LoginNoticeOffer): NoticeVerdict {
  const from = offer.input.from?.trim().toLowerCase();
  const subject = offer.input.subject;
  const provider = LOGIN_NOTICE_PROVIDERS.find(
    (candidate) =>
      candidate.from === from &&
      subject !== undefined &&
      ("equals" in candidate.subject
        ? subject === candidate.subject.equals
        : subject.startsWith(candidate.subject.prefix)),
  );
  if (!provider || subject === undefined)
    return { kind: "decline", source: null, reason: "unknown_notice" };
  const source = provider.source;
  if (offer.input.authenticatedDomain?.toLowerCase() !== provider.domain)
    return { kind: "decline", source, reason: "domain_unverified" };
  const received = Date.parse(offer.source.receivedAt);
  const reading = provider.read(subject, offer.input.text, received);
  if (!reading) return { kind: "decline", source, reason: "body_unsupported" };
  if (reading.reportedService === "moneyforward") {
    // A reported minute must be current at receipt. Do not retrospectively
    // explain old mail, future instants or a service inferred from timing.
    if (reading.at === undefined || reading.at > received || received - reading.at > 5 * MINUTE)
      return { kind: "decline", source, reason: "report_outside_window" };
    return { kind: "reported", source, loginAt: reading.at };
  }
  if (source === "epos") {
    // No app or service is identified in this template. Never borrow the
    // neighbouring minutes or claim a submission made after receipt.
    if (reading.at === undefined || reading.at > received || received - reading.at > 5 * MINUTE)
      return { kind: "decline", source, reason: "report_outside_window" };
    const latest = Math.min(received, reading.at + MINUTE - 1);
    return {
      kind: "match",
      source,
      channel: "epos-net",
      loginAt: reading.at,
      from: reading.at,
      to: latest,
      latest,
    };
  }
  const channel = reading.channel === undefined ? {} : { channel: reading.channel };
  if (reading.precision === "none" || reading.at === undefined) {
    return {
      kind: "match",
      source,
      ...channel,
      loginAt: received,
      latest: received,
      from: received - 5 * MINUTE,
      to: received + 30 * SECOND,
    };
  }
  if (reading.precision === "minute")
    return {
      kind: "match",
      source,
      ...channel,
      loginAt: reading.at,
      latest: reading.at + MINUTE - 1,
      from: reading.at - 2 * MINUTE,
      to: reading.at + MINUTE - 1,
    };
  return {
    kind: "match",
    source,
    ...channel,
    loginAt: reading.at,
    latest: reading.at,
    from: reading.at - 2 * MINUTE,
    to: reading.at + 30 * SECOND,
  };
}

interface StoredOffer {
  request_sha256: string;
  result: "handled" | "not_applicable";
  reason_code: string | null;
}

/** Fresh: Fumi's attempt is still open and no further than its own deadline ahead. */
function fresh(offer: LoginNoticeOffer, now: number): boolean {
  return offer.attempt.expiresAt > now && offer.attempt.expiresAt <= now + 10 * SECOND;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function previous(stored: StoredOffer, request: ReceiptRequest): OwnerReceipt {
  return stored.request_sha256 === request.requestSha256
    ? receiptOf(request, stored.result)
    : receiptOf(request, "rejected");
}

const READ_OFFER =
  "SELECT request_sha256, result, reason_code FROM login_notice_offers WHERE operation_id = ?";
// The latest unclaimed record not after the latest instant the notice's login
// can be at (?5: the stated second, the end of the stated minute, or Fumi's
// receipt), else the earliest after it (clock skew); one indexed range by
// source and time.
const FIND_LOGIN = `SELECT id FROM provider_logins
  WHERE source = ?1 AND attempted_at BETWEEN ?2 AND ?3 AND claimed_by IS NULL
    AND (?4 IS NULL OR channel = ?4)
  ORDER BY attempted_at <= ?5 DESC,
    CASE WHEN attempted_at <= ?5 THEN attempted_at END DESC,
    attempted_at ASC
  LIMIT 1`;
const CLAIM_LOGIN = "UPDATE provider_logins SET claimed_by = ? WHERE id = ? AND claimed_by IS NULL";
// The provider attests this login. Store it already claimed so no collector
// lookup can ever use it. A separate notice for the same provider minute
// loses the claim, including when two offers raced. Avoid REPLACE (0127).
const CLAIM_REPORT = `INSERT INTO provider_logins (id, source, channel, attempted_at, claimed_by)
  SELECT ?1, ?2, 'moneyforward-reported', ?3, ?4
  WHERE NOT EXISTS (SELECT 1 FROM provider_logins WHERE id = ?1)`;
// The newest registered MF run is authoritative here. Unlike the status
// screen, a failed run or a pending parse must never fall back to older
// evidence. Match only a fresh, published institution minute. The security
// notice itself is never evidence of a refresh.
//
// ?1 id, ?2 institution, ?3 UTC start of the reported minute, ?4 operation,
// ?5 decision instant, ?6 receipt, ?7 end of the reported minute, ?8 the
// earliest recorded press that could have caused this minute's login. That press
// explains its own notice above, so the index must not explain a second one.
const CLAIM_MF_REFRESH = `INSERT INTO provider_logins(id, source, channel, attempted_at, claimed_by)
WITH latest AS (
  SELECT id FROM fetch_runs WHERE source_id='moneyforward-me' ORDER BY id DESC LIMIT 1
), confirmed_index AS MATERIALIZED (
  SELECT a.fetch_run_id, pub.parse_run_id
    FROM latest
    JOIN observation_fetch_runs r ON r.id=latest.id
    JOIN observation_fetch_artifacts a ON a.fetch_run_id=r.id
    JOIN published_parse_runs pub ON pub.fetch_artifact_id=a.id
     AND pub.parser_name='moneyforward-link-status'
   WHERE r.status='success' AND r.failure_count=0
     AND a.dataset='accounts-index' AND a.artifact_key='accounts.html'
     AND strftime('%Y-%m-%dT%H:%M:%fZ',a.fetched_at) BETWEEN ?3 AND ?5
     AND ?5 <= strftime('%Y-%m-%dT%H:%M:%fZ',?3,'+5 minutes')
), matching AS MATERIALIZED (
  -- A correlated lookup by run and key. Joining the artifact view here would
  -- materialize every stored run.
  SELECT l.link_state, l.reason, l.provider_failed_at,
         (SELECT CASE WHEN count(*)=1 THEN max(d.fetch_unit_key) END
            FROM observation_fetch_artifacts d
           WHERE d.fetch_run_id=i.fetch_run_id
             AND d.artifact_key=printf('account-detail-%02d.html',l.ordinal)
             AND d.dataset='account-detail') AS connection_key
    FROM confirmed_index i
    CROSS JOIN aggregator_link_status_observations l ON l.parse_run_id=i.parse_run_id
   WHERE l.provider_last_fetched_at=?3
), attributable AS (
  SELECT m.connection_key
    FROM matching m
    CROSS JOIN current_account_connection_reviews c ON c.connection_key=m.connection_key
    LEFT JOIN account_connection_reviews_v2 proof ON proof.id=-c.id AND c.id<0
   WHERE m.link_state='ok' AND m.reason IS NULL AND m.provider_failed_at IS NULL
     AND length(m.connection_key)=88 AND substr(m.connection_key,1,24)='moneyforward-account-v2-'
     AND substr(m.connection_key,25) NOT GLOB '*[^a-f0-9]*'
   GROUP BY m.connection_key
  HAVING MIN(CASE WHEN c.evidence_eligible=1 AND c.related_source_id=?2
                   AND c.verifier_version='mf-connection-proof-v2'
                   AND (c.status='confirmed' OR
                     (c.status='unresolved' AND proof.reason_code IN ('no-direct-source','no-direct-number')))
                  THEN 1 ELSE 0 END)=1
)
SELECT ?1, ?2, 'moneyforward-refresh', ?3, ?4
 WHERE ?3 <= ?6 AND ?6 <= ?5
   AND (SELECT count(*) FROM confirmed_index)=1
   AND (SELECT count(*) FROM matching)=1
   AND EXISTS (SELECT 1 FROM attributable)
   AND NOT EXISTS (SELECT 1 FROM provider_logins WHERE id=?1)
   AND NOT EXISTS (SELECT 1 FROM provider_logins
                    WHERE source=?2 AND attempted_at BETWEEN ?3 AND ?7)
   AND NOT EXISTS (SELECT 1 FROM provider_logins
                    WHERE source=?2 AND channel='moneyforward-refresh'
                      AND attempted_at BETWEEN ?8 AND ?7)`;
// Handled only when the claim above took the row for this operation.
const RECORD_CLAIM = `INSERT INTO login_notice_offers
  (operation_id, request_sha256, source, result, login_at, login_id, reason_code, decided_at)
  SELECT ?1, ?2, ?3,
    CASE WHEN claimed THEN 'handled' ELSE 'not_applicable' END, ?4,
    CASE WHEN claimed THEN ?5 END,
    CASE WHEN claimed THEN NULL
      WHEN EXISTS(SELECT 1 FROM provider_logins WHERE id=?5) THEN 'claimed_elsewhere'
      ELSE 'no_recorded_login' END, ?6
  FROM (SELECT EXISTS(SELECT 1 FROM provider_logins WHERE id = ?5 AND claimed_by = ?1) AS claimed)`;
const RECORD_DECLINE = `INSERT INTO login_notice_offers
  (operation_id, request_sha256, source, result, login_at, login_id, reason_code, decided_at)
  VALUES (?, ?, ?, 'not_applicable', ?, NULL, ?, ?)`;

function log(source: string | null, result: OwnerResult, reason: string | null): void {
  console.log(JSON.stringify({ event: "login-notice-offer", source, result, reason }));
}

export async function loginNoticeReceipt(db: D1Database, value: unknown): Promise<OwnerReceipt> {
  const request = parseReceiptRequest(value);
  const stored = await db.prepare(READ_OFFER).bind(request.operationId).first<StoredOffer>();
  return stored ? previous(stored, request) : receiptOf(request, "not_found");
}

/**
 * Decides one offer. A D1 error before the claim batch is `retryable_error`
 * (nothing was written); an error from the batch itself is thrown, which Fumi
 * treats as uncertain and settles through `receipt()`.
 */
export async function loginNoticeOffer(
  db: D1Database,
  value: unknown,
  now: () => number = Date.now,
): Promise<OwnerReceipt> {
  const offer = await parseLoginNoticeOffer(value);
  const manifestSha256 = await sha256Hex(LOGIN_NOTICE_MANIFEST_JSON);
  let stored: StoredOffer | null;
  try {
    stored = await db.prepare(READ_OFFER).bind(offer.operationId).first<StoredOffer>();
  } catch {
    log(null, "retryable_error", "store_unavailable");
    return receiptOf(offer, "retryable_error");
  }
  if (stored) return previous(stored, offer);
  if (
    offer.pluginId !== LOGIN_NOTICE_PLUGIN_ID ||
    offer.manifestVersion !== LOGIN_NOTICE_MANIFEST_VERSION ||
    offer.manifestSha256 !== manifestSha256
  ) {
    log(null, "rejected", "manifest_mismatch");
    return receiptOf(offer, "rejected");
  }
  const verdict = judgeNotice(offer);
  let loginId: string | null = null;
  if (verdict.kind === "reported") {
    loginId = `mf-report:${verdict.source}:${verdict.loginAt}`;
  } else if (verdict.kind === "match") {
    try {
      const found = await db
        .prepare(FIND_LOGIN)
        .bind(
          verdict.source,
          iso(verdict.from),
          iso(verdict.to),
          verdict.channel ?? null,
          iso(verdict.latest),
        )
        .first<{ id: string }>();
      loginId = found?.id ?? null;
      // A press of MoneyForward's 更新 is recorded before it is sent, and
      // MoneyForward logs in a little later (ADR 0140, amendment 2026-12-24).
      if (loginId === null && verdict.source === "epos") {
        const pressed = await db
          .prepare(FIND_LOGIN)
          .bind(
            verdict.source,
            iso(verdict.from - REFRESH_LEAD),
            iso(verdict.to),
            "moneyforward-refresh",
            iso(verdict.latest),
          )
          .first<{ id: string }>();
        loginId = pressed?.id ?? null;
      }
    } catch {
      log(verdict.source, "retryable_error", "store_unavailable");
      return receiptOf(offer, "retryable_error");
    }
  }
  if (!fresh(offer, now())) {
    log(verdict.source, "retryable_error", "attempt_expired");
    return receiptOf(offer, "retryable_error");
  }
  const decidedAt = iso(now());
  const refresh = verdict.kind === "match" && verdict.source === "epos" && loginId === null;
  if (refresh) loginId = `mf-refresh:${verdict.source}:${verdict.loginAt}`;
  if (verdict.kind === "decline" || loginId === null) {
    const reason = verdict.kind === "decline" ? verdict.reason : "no_recorded_login";
    const loginAt = verdict.kind === "match" ? iso(verdict.loginAt) : null;
    await db
      .prepare(RECORD_DECLINE)
      .bind(offer.operationId, offer.requestSha256, verdict.source, loginAt, reason, decidedAt)
      .run();
    log(verdict.source, "not_applicable", reason);
    return receiptOf(offer, "not_applicable");
  }
  // The proof, one-use claim and decision share one transaction. In
  // particular a previously claimed direct attempt still blocks a second
  // notice from being explained as an MF refresh in the same minute.
  await db.batch([
    refresh
      ? db
          .prepare(CLAIM_MF_REFRESH)
          .bind(
            loginId,
            verdict.source,
            iso(verdict.loginAt),
            offer.operationId,
            decidedAt,
            iso(Date.parse(offer.source.receivedAt)),
            iso(verdict.loginAt + MINUTE - 1),
            iso(verdict.loginAt - REFRESH_LEAD),
          )
      : verdict.kind === "reported"
        ? db
            .prepare(CLAIM_REPORT)
            .bind(loginId, verdict.source, iso(verdict.loginAt), offer.operationId)
        : db.prepare(CLAIM_LOGIN).bind(offer.operationId, loginId),
    db
      .prepare(RECORD_CLAIM)
      .bind(
        offer.operationId,
        offer.requestSha256,
        verdict.source,
        iso(verdict.loginAt),
        loginId,
        decidedAt,
      ),
  ]);
  const after = await db.prepare(READ_OFFER).bind(offer.operationId).first<StoredOffer>();
  if (!after) throw new Error("login_notice_offer_unrecorded");
  log(verdict.source, after.result, after.reason_code);
  return previous(after, offer);
}
