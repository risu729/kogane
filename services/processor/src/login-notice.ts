// Fumi's exclusive owner for provider login notices (ADR 0140).
//
// A notice is `handled` only when Fumi verified the provider's DKIM domain
// and either a collector login, an explicit service report or an update that
// MoneyForward had planned explains the notice. In other cases Fumi's own rules
// decide how the owner hears of it. The owner reads the mail text in memory
// only: what it stores and logs is the provider, closed codes, digests and
// instants.

import {
  parseFumiOffer,
  parseReceiptRequest,
  receiptOf,
  sameRequest,
  sha256Hex,
  type FumiOffer,
  type OwnerReceipt,
  type OwnerResult,
  type ReceiptRequest,
} from "./fumi-offer";
import { plannedUpdates } from "./moneyforward-plan";

export const LOGIN_NOTICE_PLUGIN_ID = "kogane-login-notice";
export const LOGIN_NOTICE_MANIFEST_VERSION = "1.3.0";

type Precision = "seconds" | "minute" | "none";
interface Reading {
  /** The stated login instant (epoch ms), absent when the notice states none. */
  at?: number;
  precision: Precision;
  /** The collector channel the notice names, when it names one. */
  channel?: string;
  /** The source the notice names, when its sender serves several. */
  source?: string;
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

/** The rest of the line starting with `label`, if exactly one such line exists. */
function value(text: string, label: string): string | undefined {
  const found = lines(text).filter((line) => line.startsWith(label));
  return found.length === 1 ? found[0]!.slice(label.length).trim() : undefined;
}

/** SBI証券's notice channel → the collector channel that causes it (only the observed one). */
const SBI_CHANNELS: Readonly<Record<string, string>> = { 米国株アプリ: "foreign-kabu-app" };
/** PRESTIA's sign-on channel → the collector channel that causes it (only the observed one). */
const PRESTIA_CHANNELS: Readonly<Record<string, string>> = { スマホアプリ: "mobile-app" };
/** The service a リクルートID notice names → the source whose collector signs in to it. */
const RECRUIT_SERVICES: Readonly<Record<string, string>> = {
  リクルートID: "recruit-point",
  PontaWeb: "ponta",
};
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
  {
    source: "wester",
    from: "admin@mail.auth.westjr.co.jp",
    subject: { equals: "【JR西日本 WESTERサービス】WESTERログイン通知" },
    domain: "mail.auth.westjr.co.jp",
    read(_subject, text) {
      if (text === undefined) return null;
      // The collector's sign-in reads this service; the member's own page, WESTERポータル.
      if (value(text, "ご利用サービス名：") !== "WESTER会員サポート") return null;
      const when = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u.exec(
        value(text, "日時：") ?? "",
      );
      if (!when) return null;
      const at = jst(when[1]!, when[2]!, when[3]!, when[4]!, when[5]!, when[6]!);
      return at === null ? null : { at, precision: "seconds", channel: "wester-web" };
    },
  },
  {
    source: "recruit-point",
    from: "member@point.recruit.co.jp",
    subject: { prefix: "【リクルートID】ログイン通知(" },
    domain: "point.recruit.co.jp",
    read(_subject, text) {
      if (text === undefined) return null;
      const service = value(text, "・サービス名：");
      if (service === undefined || !Object.hasOwn(RECRUIT_SERVICES, service)) return null;
      const when = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}) JST$/u.exec(
        value(text, "・ログイン日時：") ?? "",
      );
      if (!when) return null;
      const at = jst(when[1]!, when[2]!, when[3]!, when[4]!, when[5]!);
      if (at === null) return null;
      return {
        at,
        precision: "minute",
        channel: "recruit-id",
        source: RECRUIT_SERVICES[service]!,
      };
    },
  },
  {
    source: "sumishin-sbi-bank",
    from: "post_master@netbk.co.jp",
    subject: { equals: "【重要】普段と異なる環境からのログイン検知" },
    domain: "netbk.co.jp",
    read(_subject, text) {
      if (text === undefined) return null;
      const stated = lines(text).filter((line) => line.includes("のログインが、"));
      if (stated.length !== 1) return null;
      const when =
        /^(\d{4})年(\d{1,2})月(\d{1,2})日(午前|午後)(\d{1,2})時(\d{1,2})分のログインが、普段と異なる環境からのアクセスと判定されました。$/u.exec(
          stated[0]!,
        );
      if (!when || Number(when[5]) > 12) return null;
      const hour = (Number(when[5]) % 12) + (when[4] === "午後" ? 12 : 0);
      const at = jst(when[1]!, when[2]!, when[3]!, String(hour), when[6]!);
      return at === null ? null : { at, precision: "minute", channel: "netbk-web" };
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
/** How many minutes after the minute MoneyForward planned its login may fall in. */
const PLAN_DELAY = 2 * MINUTE;
/** How MoneyForward names the links of a source whose notice names no service. */
const MONEYFORWARD_LINKS: Readonly<Record<string, string>> = { epos: "エポス" };

export function judgeNotice(offer: FumiOffer): NoticeVerdict {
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
  let source = provider.source;
  if (offer.input.authenticatedDomain?.toLowerCase() !== provider.domain)
    return { kind: "decline", source, reason: "domain_unverified" };
  const received = Date.parse(offer.source.receivedAt);
  const reading = provider.read(subject, offer.input.text, received);
  if (!reading) return { kind: "decline", source, reason: "body_unsupported" };
  source = reading.source ?? source;
  if (reading.reportedService === "moneyforward") {
    // A reported minute must be current at receipt. Do not retrospectively
    // explain old mail, future instants or a service inferred from timing.
    if (reading.at === undefined || reading.at > received || received - reading.at > 5 * MINUTE)
      return { kind: "decline", source, reason: "report_outside_window" };
    return { kind: "reported", source, loginAt: reading.at };
  }
  if (source === "epos") {
    // No app or service is identified in this template, so an old notice is
    // refused and a submission made after receipt is never claimed.
    if (reading.at === undefined || reading.at > received || received - reading.at > 5 * MINUTE)
      return { kind: "decline", source, reason: "report_outside_window" };
    const latest = Math.min(received, reading.at + MINUTE - 1);
    return {
      kind: "match",
      source,
      channel: "epos-net",
      loginAt: reading.at,
      from: reading.at - 2 * MINUTE,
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

/**
 * An attempt that Fumi sent is still open and no further than its own deadline
 * ahead. An offer without one has no deadline: a repeat of the same operation
 * gets the stored answer.
 */
function fresh({ attempt }: FumiOffer, now: number): boolean {
  return (
    attempt === undefined || (attempt.expiresAt > now && attempt.expiresAt <= now + 10 * SECOND)
  );
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function previous(stored: StoredOffer, request: ReceiptRequest): OwnerReceipt {
  return receiptOf(
    request,
    sameRequest(request, stored.request_sha256) ? stored.result : "rejected",
  );
}

function planId(source: string, planned: number): string {
  return `mf-plan:${source}:${planned}`;
}

/**
 * The earliest unused update MoneyForward had planned in the stated minute or
 * the two before it. The list must have been stored before those minutes,
 * because an update replaces the plan it followed.
 */
async function findPlan(
  db: D1Database,
  evidence: Pick<R2Bucket, "get">,
  verdict: Extract<NoticeVerdict, { kind: "match" }>,
): Promise<number | null> {
  const institution = MONEYFORWARD_LINKS[verdict.source];
  if (institution === undefined) return null;
  const from = verdict.loginAt - PLAN_DELAY;
  for (const planned of await plannedUpdates(db, evidence, institution, from)) {
    if (planned < from || planned > verdict.latest) continue;
    if (!(await db.prepare(READ_LOGIN).bind(planId(verdict.source, planned)).first()))
      return planned;
  }
  return null;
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
// MoneyForward's planned login, stored already claimed like a report: one plan
// explains one notice.
const CLAIM_PLAN = `INSERT INTO provider_logins (id, source, channel, attempted_at, claimed_by)
  SELECT ?1, ?2, 'moneyforward-planned', ?3, ?4
  WHERE NOT EXISTS (SELECT 1 FROM provider_logins WHERE id = ?1)`;
const READ_LOGIN = "SELECT 1 AS found FROM provider_logins WHERE id = ?";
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
 * Decides one offer. A read error before the claim batch is `retryable_error`
 * (nothing was written); an error from the batch itself is thrown, which Fumi
 * treats as uncertain and settles through `receipt()`.
 */
export async function loginNoticeOffer(
  db: D1Database,
  evidence: Pick<R2Bucket, "get">,
  value: unknown,
  now: () => number = Date.now,
): Promise<OwnerReceipt> {
  const offer = await parseFumiOffer(value);
  const pinned =
    offer.manifestSha256 === undefined ||
    offer.manifestSha256 === (await sha256Hex(LOGIN_NOTICE_MANIFEST_JSON));
  let stored: StoredOffer | null;
  try {
    stored = await db.prepare(READ_OFFER).bind(offer.operationId).first<StoredOffer>();
  } catch {
    log(null, "retryable_error", "store_unavailable");
    return receiptOf(offer, "retryable_error");
  }
  if (stored) return previous(stored, offer);
  if (offer.pluginId !== LOGIN_NOTICE_PLUGIN_ID || !pinned) {
    log(null, "rejected", "manifest_mismatch");
    return receiptOf(offer, "rejected");
  }
  const verdict = judgeNotice(offer);
  let loginId: string | null = null;
  let planned: number | null = null;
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
      if (loginId === null) {
        planned = await findPlan(db, evidence, verdict);
        if (planned !== null) loginId = planId(verdict.source, planned);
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
  if (verdict.kind === "decline" || loginId === null) {
    const reason = verdict.kind === "decline" ? verdict.reason : "no_recorded_login";
    const loginAt = verdict.kind === "match" ? iso(verdict.loginAt) : null;
    await db
      .prepare(RECORD_DECLINE)
      .bind(offer.operationId, offer.bodySha256, verdict.source, loginAt, reason, decidedAt)
      .run();
    log(verdict.source, "not_applicable", reason);
    return receiptOf(offer, "not_applicable");
  }
  // The one-use claim and the decision share one transaction.
  await db.batch([
    planned !== null
      ? db.prepare(CLAIM_PLAN).bind(loginId, verdict.source, iso(planned), offer.operationId)
      : verdict.kind === "reported"
        ? db
            .prepare(CLAIM_REPORT)
            .bind(loginId, verdict.source, iso(verdict.loginAt), offer.operationId)
        : db.prepare(CLAIM_LOGIN).bind(offer.operationId, loginId),
    db
      .prepare(RECORD_CLAIM)
      .bind(
        offer.operationId,
        offer.bodySha256,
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
