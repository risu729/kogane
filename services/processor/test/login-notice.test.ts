// Fumi's login-notice owner (ADR 0140) on the real CORE tables of 0127, in
// Miniflare D1: which notices are claimed, which are left to Fumi's rules, and
// that one recorded login explains one notice. Every notice is synthetic,
// shaped like the 2026-12 samples; no value is copied from a real mail.
import { QualityStore } from "../../../packages/read-model/test/collection-quality-fixture.ts";
import { fullCoreSchema } from "../../../packages/read-model/test/card-usage-scale-fixture.ts";
import { sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn } from "bun:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyMigration } from "./harness.ts";
import { settledTest } from "./support/settle.ts";
import {
  LOGIN_NOTICE_MANIFEST_JSON,
  LOGIN_NOTICE_MANIFEST_VERSION,
  LOGIN_NOTICE_PLUGIN_ID,
  loginNoticeOffer as decide,
  loginNoticeReceipt,
} from "../src/login-notice";
import { ownerRequestSha256, sha256Hex } from "../src/fumi-offer";

const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    script: "export default {}",
    compatibilityDate: "2026-09-07",
    d1Databases: ["DB"],
  }),
);
const miniflareDb = (await mf.getD1Database("DB")) as unknown as D1Database;
const test = settledTest();
afterAll(() => mf.dispose());

let db: D1Database;
let logged: string[];
beforeEach(async () => {
  db = miniflareDb;
  await db.exec("DROP TABLE IF EXISTS login_notice_offers");
  await db.exec("DROP TABLE IF EXISTS provider_logins");
  await applyMigration(db, "0127_provider_logins.sql");
  logged = [];
  spyOn(console, "log").mockImplementation((line: string) => {
    logged.push(line);
  });
});
afterEach(() => {
  (console.log as unknown as { mockRestore(): void }).mockRestore();
});

const NOW = Date.parse("2026-12-10T21:01:00.000Z");
const clock = () => NOW;
/** MoneyForward's stored link list, by R2 key; absent ones are lost evidence. */
const evidence = new Map<string, string>();
const bucket = {
  async get(key: string) {
    const stored = evidence.get(key);
    return stored === undefined ? null : { text: async () => stored };
  },
} as unknown as Pick<R2Bucket, "get">;
const loginNoticeOffer = (database: D1Database, request: unknown, now: () => number) =>
  decide(database, bucket, request, now);
let sequence = 0;
async function digest(label: string): Promise<string> {
  return sha256Hex(label);
}

async function offer(
  input: Record<string, unknown>,
  options: { receivedAt?: string; operation?: string; manifestSha256?: string } = {},
) {
  sequence += 1;
  const body = {
    schemaVersion: 1,
    kind: "owner",
    operationId: options.operation ?? (await digest(`operation-${sequence}`)),
    attempt: { generation: 0, expiresAt: NOW + 5_000 },
    source: {
      eventId: await digest(`event-${sequence}`),
      rawSha256: await digest(`raw-${sequence}`),
      receivedAt: options.receivedAt ?? "2026-12-10T21:00:53.000Z",
    },
    pluginId: LOGIN_NOTICE_PLUGIN_ID,
    manifestVersion: LOGIN_NOTICE_MANIFEST_VERSION,
    manifestSha256: options.manifestSha256 ?? (await sha256Hex(LOGIN_NOTICE_MANIFEST_JSON)),
    input,
  };
  return { ...body, requestSha256: await ownerRequestSha256(body) };
}

async function login(source: string, channel: string, at: string, id = crypto.randomUUID()) {
  await db
    .prepare("INSERT INTO provider_logins(id,source,channel,attempted_at) VALUES (?,?,?,?)")
    .bind(id, source, channel, at)
    .run();
  return id;
}

function sbiText(time: string, channel = "米国株アプリ", service = "-"): string {
  return [
    "以下の日時・チャネルで、お客さまの口座へのログインを検知しました。",
    "",
    "■ログイン日時",
    time,
    "■ログインチャネル",
    channel,
    "■他社提供の資産管理サービス",
    service,
    "",
    "※synthetic footer",
  ].join("\r\n");
}
const sbi = (text: string) => ({
  from: "info@sbisec.co.jp",
  subject: "ログイン通知",
  text,
  authenticatedDomain: "sbisec.co.jp",
});

describe("the manifest", () => {
  test("matches the ten senders on from and subject and is offered four fields", () => {
    const manifest = JSON.parse(LOGIN_NOTICE_MANIFEST_JSON) as Record<string, unknown>;
    expect(manifest["mode"]).toBe("exclusive");
    expect(manifest["inputFields"]).toEqual(["subject", "from"]);
    expect(manifest["offerInputFields"]).toEqual([
      "from",
      "subject",
      "text",
      "authenticatedDomain",
    ]);
    const match = manifest["match"] as string;
    for (const from of [
      "info@sbisec.co.jp",
      "info@01epos.jp",
      "no-reply@sbivc.co.jp",
      "noreply@id.jreast.co.jp",
      "do_not_reply@moneyforward.com",
      "mytc@tsite.jp",
      "service@smbctb.co.jp",
      "admin@mail.auth.westjr.co.jp",
      "member@point.recruit.co.jp",
      "post_master@netbk.co.jp",
    ])
      expect(match).toContain(`from == "${from}"`);
    expect(match).toContain('subject == "[SMBC信託銀行] サインオン認証成功のお知らせ"');
    expect(match).toContain('subject == "エポスＮｅｔより「ログインのお知らせ」"');
    expect(match).not.toContain("カードご利用");
    expect(match).toContain('subject.startsWith("Vポイントサイトログインのお知らせ")');
    expect(new TextEncoder().encode(LOGIN_NOTICE_MANIFEST_JSON).byteLength).toBeLessThan(8192);
  });
});

describe("SBI証券", () => {
  test("claims the foreign app login recorded in the stated minute", async () => {
    const id = await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    await login("sbi-securities", "kabu-app", "2026-12-10T21:00:30.000Z");
    const result = await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 6:00"))), clock);
    expect(result.result).toBe("handled");
    const claimed = await db
      .prepare("SELECT id FROM provider_logins WHERE claimed_by IS NOT NULL")
      .all<{ id: string }>();
    expect(claimed.results).toEqual([{ id }]);
    expect(logged.map((line) => JSON.parse(line) as unknown)).toEqual([
      { event: "login-notice-offer", source: "sbi-securities", result: "handled", reason: null },
    ]);
  });

  test("a login up to two minutes before the stated minute still explains it", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T20:58:10.000Z");
    const result = await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 6:00"))), clock);
    expect(result.result).toBe("handled");
  });

  test("a login in the stated minute is preferred to an earlier one in the window", async () => {
    const early = await login("sbi-securities", "foreign-kabu-app", "2026-12-10T20:58:30.000Z");
    const inMinute = await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    expect(
      (await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 6:00"))), clock)).result,
    ).toBe("handled");
    // The earlier login's own notice, arriving late, still finds its record.
    expect(
      (await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 5:58"))), clock)).result,
    ).toBe("handled");
    const claims = await db
      .prepare("SELECT login_id, login_at FROM login_notice_offers ORDER BY rowid")
      .all<{ login_id: string; login_at: string }>();
    expect(claims.results).toEqual([
      { login_id: inMinute, login_at: "2026-12-10T21:00:00.000Z" },
      { login_id: early, login_at: "2026-12-10T20:58:00.000Z" },
    ]);
  });

  test("another channel, a contradictory linked service or no login is left to Fumi", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    for (const text of [
      sbiText("2026/12/11 6:00", "株アプリ"),
      sbiText("2026/12/11 6:00", "米国株アプリ", "マネーフォワード"),
      sbiText("2026/12/11 6:10"),
      sbiText("2026/12/11 6:00").replace("■ログイン日時", "■日時"),
    ])
      expect((await loginNoticeOffer(db, await offer(sbi(text)), clock)).result).toBe(
        "not_applicable",
      );
    const reasons = await db
      .prepare("SELECT reason_code FROM login_notice_offers ORDER BY rowid")
      .all<{ reason_code: string }>();
    expect(reasons.results.map((row) => row.reason_code)).toEqual([
      "body_unsupported",
      "body_unsupported",
      "no_recorded_login",
      "body_unsupported",
    ]);
  });

  test("the domestic app login never explains a 米国株アプリ notice", async () => {
    await login("sbi-securities", "kabu-app", "2026-12-10T21:00:30.000Z");
    const result = await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 6:00"))), clock);
    expect(result.result).toBe("not_applicable");
  });
});

describe("a provider-stated MoneyForward login", () => {
  const reported = (time = "2026/12/11 6:00") =>
    sbi(sbiText(time, "メインサイト", "マネーフォワード"));

  test("records a preclaimed distinct login and preserves the collector's own claim", async () => {
    const id = await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const request = await offer(reported());
    const receipt = await loginNoticeOffer(db, request, clock);
    expect(receipt.result).toBe("handled");
    expect(await loginNoticeOffer(db, request, clock)).toEqual(receipt);
    const rows = await db
      .prepare("SELECT channel, attempted_at, claimed_by FROM provider_logins ORDER BY rowid")
      .all();
    expect(rows.results).toEqual([
      { channel: "foreign-kabu-app", attempted_at: "2026-12-10T21:00:49.000Z", claimed_by: null },
      {
        channel: "moneyforward-reported",
        attempted_at: "2026-12-10T21:00:00.000Z",
        claimed_by: request.operationId,
      },
    ]);
    const direct = await offer(sbi(sbiText("2026/12/11 6:00")));
    expect((await loginNoticeOffer(db, direct, clock)).result).toBe("handled");
    expect(
      await db
        .prepare("SELECT claimed_by FROM provider_logins WHERE id=?")
        .bind(id)
        .first("claimed_by"),
    ).toBe(direct.operationId);
    expect(logged.join("")).not.toMatch(/メインサイト|マネーフォワード|2026|sbisec/u);
  });

  test("only one notice can claim a reported minute, even without any collector", async () => {
    for (const result of ["handled", "not_applicable"] as const) {
      expect((await loginNoticeOffer(db, await offer(reported()), clock)).result).toBe(result);
    }
    const next = await offer(reported("2026/12/11 5:59"));
    expect((await loginNoticeOffer(db, next, clock)).result).toBe("handled");
    expect(await db.prepare("SELECT count(*) AS n FROM provider_logins").first("n")).toBe(2);
    expect(
      (await db.prepare("SELECT reason_code FROM login_notice_offers ORDER BY rowid").all())
        .results,
    ).toEqual([{ reason_code: null }, { reason_code: "claimed_elsewhere" }, { reason_code: null }]);
  });

  test("requires exact authenticated, unambiguous service, channel and recent JST minute", async () => {
    const valid = reported();
    for (const input of [
      { ...valid, authenticatedDomain: null },
      { ...valid, authenticatedDomain: "other.example" },
      { ...valid, from: "other@sbisec.co.jp" },
      { ...valid, subject: "ログイン通知（変更）" },
      sbi(valid.text + "\n■ログイン日時\n2026/12/11 6:00"),
      sbi(valid.text + "\n■ログインチャネル\nメインサイト"),
      sbi(valid.text + "\n■他社提供の資産管理サービス\n-"),
      sbi(valid.text.replace("メインサイト", "米国株アプリ")),
      sbi(valid.text.replace("マネーフォワード", "マネーフォワード?")),
      sbi(valid.text.replace("マネーフォワード", "-")),
      sbi(valid.text.replace("メインサイト", "constructor")),
      reported("2026/12/11 5:55"),
      reported("2026/12/11 6:01"),
      reported("2026/02/29 6:00"),
    ])
      expect((await loginNoticeOffer(db, await offer(input), clock)).result).toBe("not_applicable");
    const expired = await loginNoticeOffer(db, await offer(valid), () => NOW + 5_000);
    expect(expired.result).toBe("retryable_error");
    expect(await db.prepare("SELECT count(*) AS n FROM provider_logins").first("n")).toBe(0);
  });
});

describe("DKIM", () => {
  test("a null or foreign authenticated domain never claims", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    for (const authenticatedDomain of [null, "example.com", undefined]) {
      const input: Record<string, unknown> = sbi(sbiText("2026/12/11 6:00"));
      if (authenticatedDomain === undefined) delete input["authenticatedDomain"];
      else input["authenticatedDomain"] = authenticatedDomain;
      expect((await loginNoticeOffer(db, await offer(input), clock)).result).toBe("not_applicable");
    }
    const unclaimed = await db
      .prepare("SELECT COUNT(*) AS n FROM provider_logins WHERE claimed_by IS NULL")
      .first<{ n: number }>();
    expect(unclaimed?.n).toBe(1);
  });
});

describe("notices without a stated time", () => {
  const vc = {
    from: "no-reply@sbivc.co.jp",
    subject: "【SBI VCトレード】ログインのお知らせ",
    text: "synthetic",
    authenticatedDomain: "sbivc.co.jp",
  };
  test("SBI VC matches a login up to five minutes before Fumi received it", async () => {
    await login("sbi-vc-trade", "passkey", "2026-12-10T20:56:00.000Z");
    const result = await loginNoticeOffer(
      db,
      await offer(vc, { receivedAt: "2026-12-10T21:00:53.000Z" }),
      clock,
    );
    expect(result.result).toBe("handled");
  });
  test("an older login does not", async () => {
    await login("sbi-vc-trade", "passkey", "2026-12-10T20:55:00.000Z");
    const result = await loginNoticeOffer(
      db,
      await offer(vc, { receivedAt: "2026-12-10T21:00:53.000Z" }),
      clock,
    );
    expect(result.result).toBe("not_applicable");
  });
  test("JRE ID matches the Mobile Suica login", async () => {
    await login("mobile-suica", "jre-passkey", "2026-12-10T21:00:50.000Z");
    const result = await loginNoticeOffer(
      db,
      await offer({
        from: "NoReply@id.jreast.co.jp",
        subject: "[JRE ID]ログイン通知",
        text: "synthetic",
        authenticatedDomain: "ID.JREAST.CO.JP",
      }),
      clock,
    );
    expect(result.result).toBe("handled");
  });
});

describe("stated seconds", () => {
  const mf = (time: string, method = "パスキー") => ({
    from: "do_not_reply@moneyforward.com",
    subject: "マネーフォワード ID 新しい環境からログインがありました",
    text: `◆詳細情報\nログイン日時： ${time}\n利用サービス： synthetic\n認証方式：${method}\n`,
    authenticatedDomain: "moneyforward.com",
  });
  test("MoneyForward's passkey login is matched on its stated JST instant", async () => {
    await login("moneyforward-me", "passkey", "2026-12-10T21:00:40.000Z");
    expect(
      (await loginNoticeOffer(db, await offer(mf("2026年12月11日 06時00分42秒")), clock)).result,
    ).toBe("handled");
  });
  test("a password login is not Kogane's", async () => {
    await login("moneyforward-me", "passkey", "2026-12-10T21:00:40.000Z");
    expect(
      (
        await loginNoticeOffer(
          db,
          await offer(mf("2026年12月11日 06時00分42秒", "パスワード")),
          clock,
        )
      ).result,
    ).toBe("not_applicable");
  });
  test("V Point reads its subject, and the code mail is not its notice", async () => {
    await login("vpoint", "email-code", "2026-12-10T21:00:41.000Z");
    const notice = {
      from: "mytc@tsite.jp",
      subject: "Vポイントサイトログインのお知らせ  2026/12/11 06:00:43",
      authenticatedDomain: "tsite.jp",
    };
    expect((await loginNoticeOffer(db, await offer(notice), clock)).result).toBe("handled");
    expect(
      (
        await loginNoticeOffer(
          db,
          await offer({ ...notice, subject: "Vポイントサイト認証コードのお知らせ" }),
          clock,
        )
      ).result,
    ).toBe("not_applicable");
  });
});

describe("PRESTIA sign-on notices", () => {
  // The provider sends the notice minutes after the sign-on; the body states
  // the instant to the second but no year.
  const prestia = (stated: string, channel = "スマホアプリ") => ({
    from: "service@smbctb.co.jp",
    subject: "[SMBC信託銀行] サインオン認証成功のお知らせ",
    text: `お客様各位\n\n${stated}頃（日本標準時）、${channel}へのサインオンがございましたのでお知らせいたします。\nなお、synthetic note。\n`,
    authenticatedDomain: "smbctb.co.jp",
  });
  const reasons = () =>
    logged.map((line) => (JSON.parse(line) as { reason: string | null }).reason);
  test("the collector's app sign-on is matched on its stated JST second", async () => {
    await login("prestia-bank", "mobile-app", "2026-12-10T21:00:41.000Z");
    const result = await loginNoticeOffer(
      db,
      await offer(prestia("12月11日06時00分43秒"), { receivedAt: "2026-12-10T21:05:58.000Z" }),
      clock,
    );
    expect(result.result).toBe("handled");
  });
  test("a sign-on through the owner's channels is not Kogane's", async () => {
    await login("prestia-bank", "mobile-app", "2026-12-10T21:00:41.000Z");
    for (const channel of ["プレスティア モバイル", "プレスティア オンライン"])
      expect(
        (await loginNoticeOffer(db, await offer(prestia("12月11日06時00分43秒", channel)), clock))
          .result,
      ).toBe("not_applicable");
    expect(reasons()).toEqual(["body_unsupported", "body_unsupported"]);
  });
  test("an app sign-on with no recorded login is left to Fumi", async () => {
    await login("prestia-bank", "mobile-app", "2026-12-10T20:50:00.000Z");
    expect(
      (await loginNoticeOffer(db, await offer(prestia("12月11日06時00分43秒")), clock)).result,
    ).toBe("not_applicable");
    expect(reasons()).toEqual(["no_recorded_login"]);
  });
  test("a notice received after New Year in JST dates its sign-on in the year before", async () => {
    await login("prestia-bank", "mobile-app", "2026-12-31T14:59:57.000Z");
    expect(
      (
        await loginNoticeOffer(
          db,
          await offer(prestia("12月31日23時59分58秒"), { receivedAt: "2026-12-31T15:05:00.000Z" }),
          clock,
        )
      ).result,
    ).toBe("handled");
  });
  test("a body stating no or two sign-ons is not read", async () => {
    await login("prestia-bank", "mobile-app", "2026-12-10T21:00:41.000Z");
    const twice = prestia("12月11日06時00分43秒");
    twice.text += twice.text;
    for (const notice of [twice, { ...prestia(""), text: undefined }])
      expect((await loginNoticeOffer(db, await offer(notice), clock)).result).toBe(
        "not_applicable",
      );
    expect(reasons()).toEqual(["body_unsupported", "body_unsupported"]);
  });
});

describe("notices of a sign-in from another environment", () => {
  const wester = (service: string, time = "2026/12/11 06:00:41") => ({
    from: "admin@mail.auth.westjr.co.jp",
    subject: "【JR西日本 WESTERサービス】WESTERログイン通知",
    text: `synthetic\n\n日時：　${time}\n端末：　その他\nご利用サービス名：　${service}\n`,
    authenticatedDomain: "mail.auth.westjr.co.jp",
  });
  const recruit = (service: string, time = "2026/12/11 06:00 JST") => ({
    from: "member@point.recruit.co.jp",
    subject: `【リクルートID】ログイン通知(${time})`,
    text: `■ログイン情報\n・ログイン日時：${time}\n・サービス名：${service}\n`,
    authenticatedDomain: "point.recruit.co.jp",
  });
  const netbk = (time: string) => ({
    from: "post_master@netbk.co.jp",
    subject: "【重要】普段と異なる環境からのログイン検知",
    text: `synthetic\n\n${time}のログインが、普段と異なる環境からのアクセスと判定されました。\n`,
    authenticatedDomain: "netbk.co.jp",
  });

  test("WESTER matches the collector's sign-in on its stated JST second", async () => {
    await login("wester", "wester-web", "2026-12-10T21:00:41.513Z");
    // The member's own page is another service.
    const own = await offer(wester("WESTERポータル"));
    expect((await loginNoticeOffer(db, own, clock)).result).toBe("not_applicable");
    const request = await offer(wester("WESTER会員サポート"));
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    const second = await offer(wester("WESTER会員サポート"));
    expect((await loginNoticeOffer(db, second, clock)).result).toBe("not_applicable");
  });

  test("リクルートID names the service, which tells its two collectors apart", async () => {
    await login("recruit-point", "recruit-id", "2026-12-10T21:00:43.000Z");
    const ponta = await offer(recruit("PontaWeb"));
    expect((await loginNoticeOffer(db, ponta, clock)).result).toBe("not_applicable");
    const other = await offer(recruit("じゃらんnet"));
    expect((await loginNoticeOffer(db, other, clock)).result).toBe("not_applicable");
    const point = await offer(recruit("リクルートID"));
    expect((await loginNoticeOffer(db, point, clock)).result).toBe("handled");
    await login("ponta", "recruit-id", "2026-12-10T21:00:44.000Z");
    const next = await offer(recruit("PontaWeb"));
    expect((await loginNoticeOffer(db, next, clock)).result).toBe("handled");
    const { results } = await db
      .prepare("SELECT source, reason_code FROM login_notice_offers ORDER BY rowid")
      .all();
    expect(results).toEqual([
      { source: "ponta", reason_code: "no_recorded_login" },
      { source: "recruit-point", reason_code: "body_unsupported" },
      { source: "recruit-point", reason_code: null },
      { source: "ponta", reason_code: null },
    ]);
  });

  for (const [stated, at] of [
    ["2026年12月11日午前06時00分", "2026-12-10T21:00:44.000Z"],
    ["2026年12月11日午前00時15分", "2026-12-10T15:15:44.000Z"],
    ["2026年12月11日午後00時15分", "2026-12-11T03:15:44.000Z"],
    ["2026年12月11日午後07時15分", "2026-12-11T10:15:44.000Z"],
  ] as const)
    test(`the bank's ${stated} is matched in JST`, async () => {
      await login("sumishin-sbi-bank", "netbk-web", at);
      expect((await loginNoticeOffer(db, await offer(netbk(stated)), clock)).result).toBe(
        "handled",
      );
    });

  test("an unreadable or repeated statement, or another domain, is left to Fumi", async () => {
    await login("wester", "wester-web", "2026-12-10T21:00:41.513Z");
    await login("recruit-point", "recruit-id", "2026-12-10T21:00:43.000Z");
    await login("sumishin-sbi-bank", "netbk-web", "2026-12-10T21:00:44.000Z");
    const bank = netbk("2026年12月11日午前06時00分");
    for (const input of [
      wester("WESTER会員サポート", "2026/02/31 06:00:41"),
      { ...wester("WESTER会員サポート"), authenticatedDomain: "westjr.co.jp" },
      recruit("リクルートID", "2026/12/11 06:00"),
      { ...recruit("リクルートID"), authenticatedDomain: null },
      netbk("2026年12月11日06時00分"),
      netbk("2026年12月11日午前18時00分"),
      { ...bank, text: bank.text + bank.text },
      { ...bank, text: undefined },
    ])
      expect((await loginNoticeOffer(db, await offer(input), clock)).result).toBe("not_applicable");
  });
});

describe("one login explains one notice", () => {
  test("a second notice for the same login is left to Fumi", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const first = await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 6:00"))), clock);
    const second = await loginNoticeOffer(db, await offer(sbi(sbiText("2026/12/11 6:00"))), clock);
    expect([first.result, second.result]).toEqual(["handled", "not_applicable"]);
  });

  test("of two logins in the window, the latest not after the notice is claimed", async () => {
    const early = await login("moneyforward-me", "passkey", "2026-12-10T20:59:30.000Z");
    const late = await login("moneyforward-me", "passkey", "2026-12-10T21:00:40.000Z");
    await login("moneyforward-me", "passkey", "2026-12-10T21:00:50.000Z");
    const notice = {
      from: "do_not_reply@moneyforward.com",
      subject: "マネーフォワード ID 新しい環境からログインがありました",
      text: "ログイン日時： 2026年12月11日 06時00分45秒\n認証方式：パスキー",
      authenticatedDomain: "moneyforward.com",
    };
    expect((await loginNoticeOffer(db, await offer(notice), clock)).result).toBe("handled");
    const claimed = await db
      .prepare("SELECT id FROM provider_logins WHERE claimed_by IS NOT NULL")
      .all<{ id: string }>();
    expect(claimed.results).toEqual([{ id: late }]);
    expect(early).not.toBe(late);
  });

  test("a claim lost to a concurrent notice is stored as claimed_elsewhere", async () => {
    const id = await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    // Another operation claims the row between this offer's read and its batch.
    const raced = new Proxy(db, {
      get(target, property) {
        if (property === "batch")
          return async (statements: D1PreparedStatement[]) => {
            await target
              .prepare("UPDATE provider_logins SET claimed_by = 'other' WHERE id = ?")
              .bind(id)
              .run();
            return target.batch(statements);
          };
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const result = await loginNoticeOffer(
      raced,
      await offer(sbi(sbiText("2026/12/11 6:00"))),
      clock,
    );
    expect(result.result).toBe("not_applicable");
    const row = await db
      .prepare("SELECT result, login_id, reason_code FROM login_notice_offers")
      .first();
    expect(row).toEqual({
      result: "not_applicable",
      login_id: null,
      reason_code: "claimed_elsewhere",
    });
  });
});

describe("the protocol", () => {
  test("a replay returns the stored answer; another digest is rejected; receipt reads it", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const request = await offer(sbi(sbiText("2026/12/11 6:00")));
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    const changed = await offer(sbi(sbiText("2026/12/11 6:01")), {
      operation: request.operationId,
    });
    expect((await loginNoticeOffer(db, changed, clock)).result).toBe("rejected");
    const receipt = {
      schemaVersion: 1,
      operationId: request.operationId,
      requestSha256: request.requestSha256,
    };
    expect((await loginNoticeReceipt(db, receipt)).result).toBe("handled");
    expect(
      (await loginNoticeReceipt(db, { ...receipt, operationId: await digest("unknown") })).result,
    ).toBe("not_found");
  });

  test("an expired attempt writes nothing and may be retried", async () => {
    const id = await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const request = await offer(sbi(sbiText("2026/12/11 6:00")));
    const late = () => NOW + 6_000;
    expect((await loginNoticeOffer(db, request, late)).result).toBe("retryable_error");
    const offers = await db
      .prepare("SELECT COUNT(*) AS n FROM login_notice_offers")
      .first<{ n: number }>();
    expect(offers?.n).toBe(0);
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    const row = await db
      .prepare("SELECT claimed_by FROM provider_logins WHERE id = ?")
      .bind(id)
      .first();
    expect(row).toEqual({ claimed_by: request.operationId });
  });

  test("an unknown input key is accepted; an unknown envelope key or a bad digest is not", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const extra = await offer({ ...sbi(sbiText("2026/12/11 6:00")), newField: true });
    expect((await loginNoticeOffer(db, extra, clock)).result).toBe("handled");
    const tampered = {
      ...(await offer(sbi(sbiText("2026/12/11 6:00")))),
      requestSha256: await digest("x"),
    };
    await expect(loginNoticeOffer(db, tampered, clock)).rejects.toThrow();
    const envelope = { ...(await offer(sbi(sbiText("2026/12/11 6:00")))), extra: 1 };
    await expect(loginNoticeOffer(db, envelope, clock)).rejects.toThrow();
  });

  test("the form without digests and an attempt is decided by its operation id alone", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const {
      requestSha256: _digest,
      attempt: _attempt,
      manifestSha256: _pin,
      ...body
    } = await offer(sbi(sbiText("2026/12/11 6:00")));
    const short = { ...body, manifestVersion: "9.9.9" };
    const request = { schemaVersion: 1, operationId: short.operationId };
    expect(await loginNoticeReceipt(db, request)).toStrictEqual({
      schemaVersion: 1,
      operationId: short.operationId,
      result: "not_found",
    });
    const handled = { schemaVersion: 1, operationId: short.operationId, result: "handled" };
    for (const sent of [short, short, { ...short, input: {} }])
      expect(await loginNoticeOffer(db, sent, clock)).toStrictEqual(handled as never);
    expect(await loginNoticeReceipt(db, request)).toStrictEqual(handled as never);
    // The stored digest is the body's, so the earlier form is still told apart.
    const requestSha256 = await ownerRequestSha256(short);
    expect(await loginNoticeOffer(db, { ...short, requestSha256 }, clock)).toStrictEqual({
      ...handled,
      requestSha256,
    } as never);
    expect(
      (await loginNoticeReceipt(db, { ...request, requestSha256: await digest("x") })).result,
    ).toBe("rejected");
  });

  test("a retry that lost its digest and attempt between two sends gets the stored answer", async () => {
    await login("sbi-securities", "foreign-kabu-app", "2026-12-10T21:00:49.000Z");
    const request = await offer(sbi(sbiText("2026/12/11 6:00")));
    // The first send expired before the claim, so nothing was written.
    expect((await loginNoticeOffer(db, request, () => NOW + 6_000)).result).toBe("retryable_error");
    const { requestSha256: _digest, attempt: _attempt, ...resent } = request;
    for (let send = 0; send < 2; send += 1)
      expect((await loginNoticeOffer(db, resent, clock)).result).toBe("handled");
    expect(await db.prepare("SELECT request_sha256 FROM login_notice_offers").first()).toEqual({
      request_sha256: request.requestSha256,
    });
  });

  test("a field of the earlier form that is sent is still checked", async () => {
    const { requestSha256: _digest, ...body } = await offer(sbi(sbiText("2026/12/11 6:00")));
    for (const wrong of [
      { ...body, attempt: null },
      { ...body, attempt: { generation: 0 } },
      { ...body, manifestSha256: "short" },
      { ...body, requestSha256: null },
      { ...body, bodySha256: await ownerRequestSha256(body) },
    ])
      await expect(loginNoticeOffer(db, wrong, clock)).rejects.toThrow(
        "invalid_fumi_owner_request",
      );
    const expired = { ...body, attempt: { generation: 0, expiresAt: NOW } };
    expect((await loginNoticeOffer(db, expired, clock)).result).toBe("retryable_error");
  });

  test("another manifest digest is rejected without a record", async () => {
    const request = await offer(sbi(sbiText("2026/12/11 6:00")), {
      manifestSha256: await digest("old manifest"),
    });
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("rejected");
    const offers = await db
      .prepare("SELECT COUNT(*) AS n FROM login_notice_offers")
      .first<{ n: number }>();
    expect(offers?.n).toBe(0);
  });

  test("a store that cannot be read is a retryable error", async () => {
    const broken = {
      prepare: () => {
        throw new Error("D1_ERROR: synthetic");
      },
    } as unknown as D1Database;
    expect(
      (await loginNoticeOffer(broken, await offer(sbi(sbiText("2026/12/11 6:00"))), clock)).result,
    ).toBe("retryable_error");
  });
});

describe("EPOS Net and MoneyForward's planned updates", () => {
  // This group's afterEach closes SQLite before the outer hooks run.
  // Wait for its case here, before registering that cleanup.
  const test = settledTest();
  const text = "ログイン日時：2026年12月11日 06:00";
  const epos = {
    from: "info@01epos.jp",
    authenticatedDomain: "01epos.jp",
    subject: "エポスＮｅｔより「ログインのお知らせ」",
    text,
  };
  /** The stated minute is 21:00Z; a plan in it, as the list writes one. */
  const PLANNED = "2026-12-11T06:00:35+09:00";
  let store: QualityStore;
  beforeAll(() => {
    fullCoreSchema().close();
  }, 60_000);
  beforeEach(() => {
    store = new QualityStore();
    db = sqliteD1(store.db) as unknown as D1Database;
    evidence.clear();
  });
  afterEach(() => {
    store.db.close();
  });

  const link = (next: unknown = PLANNED, other: Record<string, unknown> = {}) => ({
    service_name: "エポスカード",
    status_code: 0,
    is_suspended: false,
    last_succeeded_at: "2026-12-05T12:00:00+09:00",
    last_aggregated_at: "2026-12-05T12:00:00+09:00",
    next_aggregated_at: next,
    ...other,
  });
  let files = 0;
  /** One sealed MoneyForward run whose list holds `links`, or no list at all. */
  function run(links: readonly unknown[] | string | null, at = "2026-12-10T08:00:00.000Z") {
    files += 1;
    const sha = files.toString(16).padStart(64, "0");
    const key = `objects/list-${files}`;
    store.db.run(
      "INSERT INTO raw_objects(sha256,byte_size,blob_key,first_stored_at_ms) VALUES(?,3,?,0)",
      [sha, key],
    );
    store.run({
      source: "moneyforward-me",
      at,
      artifacts: [
        { key: "accounts.html", dataset: "accounts-index" },
        ...(links === null ? [] : [{ key: "link-list.json", dataset: null, sha }]),
      ],
    });
    if (links === null) return;
    evidence.set(key, typeof links === "string" ? links : JSON.stringify({ account_list: links }));
  }
  const decideEpos = async () => (await loginNoticeOffer(db, await offer(epos), clock)).result;
  const claims = () =>
    store.db.query("SELECT source, channel, attempted_at FROM provider_logins").all();

  test("only the exact channel within two minutes before the stated one and by receipt is eligible", async () => {
    await login("epos", "epos-net", "2026-12-10T20:57:59.999Z");
    await login("epos", "epos-net", "2026-12-10T21:00:54.000Z");
    await login("epos", "other", "2026-12-10T21:00:51.000Z");
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
    // Submitted just before the minute in which EPOS counted it.
    const id = await login("epos", "epos-net", "2026-12-10T20:59:58.000Z");
    const request = await offer(epos);
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    expect(
      store.db.query("SELECT id FROM provider_logins WHERE claimed_by=?").get(request.operationId),
    ).toEqual({ id });
    expect(logged.join("")).not.toMatch(/ログイン日時|2026|01epos/u);
  });

  test("a planned update explains one notice, with no collector running", async () => {
    run([link("2026-12-20T12:00:00+09:00"), link()]);
    const request = await offer(epos);
    const response = await loginNoticeOffer(db, request, clock);
    expect(response.result).toBe("handled");
    expect(await loginNoticeOffer(db, request, clock)).toEqual(response);
    expect(claims()).toEqual([
      { source: "epos", channel: "moneyforward-planned", attempted_at: "2026-12-10T21:00:35.000Z" },
    ]);
    // A second login in that minute is somebody else's.
    expect(await decideEpos()).toBe("not_applicable");
  });

  test("two plans in the window explain two notices, the earlier plan first", async () => {
    run([link("2026-12-11T06:00:10+09:00"), link("2026-12-11T05:59:50+09:00")]);
    expect(await decideEpos()).toBe("handled");
    expect(await decideEpos()).toBe("handled");
    expect(await decideEpos()).toBe("not_applicable");
    expect(claims()).toEqual([
      { source: "epos", channel: "moneyforward-planned", attempted_at: "2026-12-10T20:59:50.000Z" },
      { source: "epos", channel: "moneyforward-planned", attempted_at: "2026-12-10T21:00:10.000Z" },
    ]);
  });

  test("the collector's own login in the stated minute is claimed before a plan", async () => {
    run([link()]);
    const own = await login("epos", "epos-net", "2026-12-10T21:00:10.000Z");
    const request = await offer(epos);
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    expect(
      store.db.query("SELECT id FROM provider_logins WHERE claimed_by=?").get(request.operationId),
    ).toEqual({ id: own });
  });

  for (const [next, result] of [
    ["2026-12-11T05:57:59+09:00", "not_applicable"],
    ["2026-12-11T05:58:00+09:00", "handled"],
    ["2026-12-11T06:00:53+09:00", "handled"],
    // After Fumi received the notice.
    ["2026-12-11T06:00:54+09:00", "not_applicable"],
    ["2026-12-11T06:00:35", "not_applicable"],
    [null, "not_applicable"],
  ] as const)
    test(`a plan at ${next} is ${result}`, async () => {
      run([link(next)]);
      expect(await decideEpos()).toBe(result);
    });

  for (const [name, other] of [
    ["another institution", { service_name: "MUFGカード" }],
    ["a link in error", { status_code: 2 }],
    ["a suspended link", { is_suspended: true }],
    ["a link whose last update failed", { last_succeeded_at: "2026-11-05T12:00:00+09:00" }],
    ["a link never updated", { last_succeeded_at: null, last_aggregated_at: null }],
  ] as const)
    test(`the plan of ${name} explains nothing`, async () => {
      run([link(PLANNED, other)]);
      expect(await decideEpos()).toBe("not_applicable");
      expect(claims()).toEqual([]);
    });

  test("the newest list stored before the window decides", async () => {
    run([link()], "2026-12-09T07:20:00.000Z");
    // A run without a list keeps the older one in force.
    run(null, "2026-12-10T07:20:00.000Z");
    // This list was read after the update, which had replaced the plan.
    run([link("2026-12-20T12:00:00+09:00")], "2026-12-10T20:58:01.000Z");
    expect(await decideEpos()).toBe("handled");
  });

  test("a newer list that dropped the plan is believed", async () => {
    run([link()], "2026-12-09T07:20:00.000Z");
    run([link("2026-12-20T12:00:00+09:00")], "2026-12-10T20:58:00.000Z");
    expect(await decideEpos()).toBe("not_applicable");
  });

  test("a list of another shape holds no plan", async () => {
    for (const body of ["", "null", "[]", '{"account_list":{}}', '{"account_list":[null,1]}']) {
      run(body);
      expect(await decideEpos()).toBe("not_applicable");
    }
  });

  test("a lost list or a failed read may be retried and writes nothing", async () => {
    run([link()]);
    evidence.clear();
    expect(await decideEpos()).toBe("retryable_error");
    expect(store.db.query("SELECT * FROM login_notice_offers").all()).toEqual([]);
  });

  test("an attempt that expired while the list was read claims nothing", async () => {
    run([link()]);
    let at = NOW;
    const slow = {
      get(key: string) {
        at += 6_000;
        return bucket.get(key);
      },
    } as unknown as typeof bucket;
    const result = await decide(db, slow, await offer(epos), () => at);
    expect(result.result).toBe("retryable_error");
    expect(claims()).toEqual([]);
  });

  test("two competing operations cannot each claim the same plan", async () => {
    run([link()]);
    const requests = await Promise.all([offer(epos), offer(epos)]);
    const results = await Promise.all(
      requests.map((request) => loginNoticeOffer(db, request, clock)),
    );
    expect(results.map((item) => item.result).sort()).toEqual(["handled", "not_applicable"]);
    expect(claims()).toHaveLength(1);
  });

  test("the list is found by run and key, never through the fetch history", async () => {
    run([link()]);
    const prepared: string[] = [];
    const recording = new Proxy(db, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            prepared.push(sql);
            return target.prepare(sql);
          };
        const member = Reflect.get(target, property) as unknown;
        return typeof member === "function"
          ? (member as (...args: unknown[]) => unknown).bind(target)
          : member;
      },
    });
    expect((await loginNoticeOffer(recording, await offer(epos), clock)).result).toBe("handled");
    const lookup = prepared.filter((sql) => sql.includes("link-list.json"));
    expect(lookup).toHaveLength(1);
    const plan = (
      store.db.query(`EXPLAIN QUERY PLAN ${lookup[0]!}`).all(NOW) as { detail: string }[]
    ).map((step) => step.detail);
    expect(plan.join("\n")).not.toMatch(/SCAN|TEMP B-TREE/u);
    expect(plan.join("\n")).toMatch(/idx_fetch_runs_source/u);
  });

  test("an old receipt offered from the backlog is matched at its own time", async () => {
    run([link()]);
    const old = await offer(
      { ...epos, text: text.replace("06:00", "05:55") },
      { receivedAt: "2026-12-10T20:55:45.000Z" },
    );
    expect((await loginNoticeOffer(db, old, clock)).result).toBe("not_applicable");
    expect(claims()).toEqual([]);
  });

  test("a usage alert, unauthenticated sender or ambiguous or old minute never explains a login", async () => {
    run([link()]);
    for (const patch of [
      { subject: "エポスカードより「カードご利用のお知らせ」" },
      { from: "other@01epos.jp" },
      { authenticatedDomain: "other.test" },
      { text: "" },
      { text: text + "\n" + text },
      { text: text + " extra" },
      { text: text.replace("12月11日", "02月31日") },
      { text: text.replace("06:00", "05:55") },
      { text: text.replace("06:00", "06:01") },
    ]) {
      expect((await loginNoticeOffer(db, await offer({ ...epos, ...patch }), clock)).result).toBe(
        "not_applicable",
      );
    }
    expect(store.db.query("SELECT * FROM provider_logins").all()).toEqual([]);
  });
});
