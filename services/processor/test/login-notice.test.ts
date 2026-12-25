// Fumi's login-notice owner (ADR 0140) on the real CORE tables of 0127, in
// Miniflare D1: which notices are claimed, which are left to Fumi's rules, and
// that one recorded login explains one notice. Every notice is synthetic,
// shaped like the 2026-12 samples; no value is copied from a real mail.
import { QualityStore } from "../../../packages/read-model/test/collection-quality-fixture.ts";
import { fullCoreSchema } from "../../../packages/read-model/test/card-usage-scale-fixture.ts";
import { sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { applyMigration } from "./harness.ts";
import {
  LOGIN_NOTICE_MANIFEST_JSON,
  LOGIN_NOTICE_MANIFEST_VERSION,
  LOGIN_NOTICE_PLUGIN_ID,
  loginNoticeOffer,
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
afterAll(() => mf.dispose());

let db: D1Database;
let logged: string[];
beforeEach(async () => {
  db = (await mf.getD1Database("DB")) as unknown as D1Database;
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
  test("matches the seven senders on from and subject and is offered four fields", () => {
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

describe("EPOS Net and its independently witnessed MoneyForward minute", () => {
  const minute = "2026-12-10T21:00:00.000Z";
  const text = "ログイン日時：2026年12月11日 06:00";
  const epos = {
    from: "info@01epos.jp",
    authenticatedDomain: "01epos.jp",
    subject: "エポスＮｅｔより「ログインのお知らせ」",
    text,
  };
  const unit = (n: number) => "moneyforward-account-v2-" + String(n).repeat(64);
  let store: QualityStore;
  beforeAll(() => {
    fullCoreSchema().close();
  }, 60_000);
  beforeEach(() => {
    store = new QualityStore();
    db = sqliteD1(store.db) as unknown as D1Database;
  });
  afterEach(() => {
    store.db.close();
  });

  function capture(
    options: {
      at?: string;
      fetched?: string | null;
      source?: string | null;
      error?: boolean;
      duplicate?: boolean;
      pending?: boolean;
      positional?: boolean;
      contradicted?: boolean;
      partial?: boolean;
      /** The review rests on a detail of an older run that was excluded later. */
      excluded?: boolean;
      /** Another producer's current review of the same key names another provider. */
      disputed?: boolean;
      /** The links in index order, instead of one EPOS link. */
      links?: readonly { source: string; fetched: string }[];
    } = {},
  ) {
    const at = options.at ?? "2026-12-10T21:00:45.000Z";
    const key = options.positional ? "account-01" : unit(1);
    const keys = options.links
      ? options.links.map((_, index) => unit(index + 1))
      : options.duplicate
        ? [key, unit(2)]
        : [key];
    // A review can only be stored on complete evidence.
    const older =
      options.excluded || options.partial
        ? store.run({
            source: "moneyforward-me",
            at: "2026-12-10T20:00:00.000Z",
            units: { [key]: { outcome: "success" } },
            artifacts: [{ key: "account-detail-01.html", dataset: "account-detail", unit: key }],
          })
        : null;
    const run = store.run({
      source: "moneyforward-me",
      at,
      outcome: options.partial ? "partial" : "success",
      units: Object.fromEntries(keys.map((id) => [id, { outcome: "success" as const }])),
      artifacts: [
        { key: "accounts.html", dataset: "accounts-index" },
        ...keys.map((id, index) => ({
          key: `account-detail-0${index + 1}.html`,
          dataset: "account-detail",
          unit: id,
        })),
      ],
    });
    const parse = store.parse(
      run.artifacts[0]!,
      "moneyforward-link-status",
      options.pending ? { kind: "pending" } : { kind: "published" },
    );
    if (parse === null) return;
    for (const [index, id] of keys.entries()) {
      store.db.run(
        `INSERT INTO aggregator_link_status_observations(parse_run_id,ordinal,link_state,
          reason,provider_last_fetched_at,provider_failed_at,observed_at,raw_locator)
         VALUES(?,?,?,?,?,?,?,?)`,
        [
          parse,
          index + 1,
          options.error ? "error" : "ok",
          options.error ? "error_other" : null,
          options.links?.[index]?.fetched ??
            (options.fetched === undefined ? minute : options.fetched),
          options.error ? at : null,
          at,
          "row-" + index,
        ],
      );
      if (options.source !== null)
        store.db.run(
          `INSERT INTO account_connection_reviews_v2(producer_id,connection_key,revision,label,status,
          related_source_id,reason,reason_code,verifier_version,detail_artifact_id,
          direct_reference_ids_json,created_at)
         VALUES('collector-r2-importer',?,1,'Synthetic','unresolved',?,'Synthetic',?,
           'mf-connection-proof-v2',?,'[]',?)`,
          [
            id,
            options.links?.[index]?.source ?? options.source ?? "epos",
            options.contradicted ? "numbers-differ" : "no-direct-number",
            older?.artifacts[0] ?? run.artifacts[index + 1]!,
            at,
          ],
        );
      if (options.disputed) {
        store.db.run(
          "INSERT INTO producers(id,kind,display_name) VALUES('synthetic-producer','collector','Synthetic')",
        );
        store.db.run(
          `INSERT INTO account_connection_reviews_v2(producer_id,connection_key,revision,label,status,
          related_source_id,reason,reason_code,verifier_version,detail_artifact_id,
          direct_reference_ids_json,created_at)
         VALUES('synthetic-producer',?,1,'Synthetic','unresolved','vpass','Synthetic',
           'no-direct-number','mf-connection-proof-v2',?,'[]',?)`,
          [id, run.artifacts[index + 1]!, at],
        );
      }
      if (options.excluded)
        store.db.run(
          "INSERT INTO fetch_run_annotations VALUES(?,'exclude_from_financial_views','synthetic',0)",
          [older!.run],
        );
    }
  }

  test("only the exact channel in the stated minute at or before receipt is eligible", async () => {
    await login("epos", "epos-net", "2026-12-10T20:59:59.999Z");
    await login("epos", "epos-net", "2026-12-10T21:00:54.000Z");
    await login("epos", "other", "2026-12-10T21:00:51.000Z");
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
    const id = await login("epos", "epos-net", "2026-12-10T21:00:12.000Z");
    const request = await offer(epos);
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    expect(
      store.db.query("SELECT id FROM provider_logins WHERE claimed_by=?").get(request.operationId),
    ).toEqual({ id });
    expect(logged.join("")).not.toMatch(/ログイン日時|2026|01epos/u);
  });

  test("each recorded press of MoneyForward's 更新 explains one notice up to five minutes later", async () => {
    const early = await login("epos", "moneyforward-refresh", "2026-12-10T20:56:00.000Z");
    const late = await login("epos", "moneyforward-refresh", "2026-12-10T20:59:30.000Z");
    await login("epos", "moneyforward-refresh", "2026-12-10T20:55:59.999Z");
    await login("epos", "moneyforward-refresh", "2026-12-10T21:00:54.000Z");
    const claimed: unknown[] = [];
    for (let notice = 0; notice < 2; notice += 1) {
      const request = await offer(epos);
      expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
      claimed.push(
        store.db
          .query("SELECT id FROM provider_logins WHERE claimed_by=?")
          .get(request.operationId),
      );
    }
    expect(claimed).toEqual([{ id: late }, { id: early }]);
    // A third login in that minute is somebody else's.
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
  });

  test("the stored index does not explain a second notice for a press recorded a minute earlier", async () => {
    capture();
    await login("epos", "moneyforward-refresh", "2026-12-10T20:59:50.000Z");
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("handled");
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
    expect(store.db.query("SELECT count(*) n FROM provider_logins").get()).toEqual({ n: 1 });
  });

  test("the collector's own login in the stated minute is claimed before a press", async () => {
    await login("epos", "moneyforward-refresh", "2026-12-10T21:00:20.000Z");
    const own = await login("epos", "epos-net", "2026-12-10T21:00:10.000Z");
    const request = await offer(epos);
    expect((await loginNoticeOffer(db, request, clock)).result).toBe("handled");
    expect(
      store.db.query("SELECT id FROM provider_logins WHERE claimed_by=?").get(request.operationId),
    ).toEqual({ id: own });
  });

  test("a matching refresh cannot acknowledge another notice for a claimed direct attempt", async () => {
    capture();
    await login("epos", "epos-net", "2026-12-10T21:00:04.000Z");
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("handled");
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
    expect(store.db.query("SELECT count(*) n FROM provider_logins").get()).toEqual({ n: 1 });
  });

  test("one same-provider refresh covers one offer even with no direct login or collector", async () => {
    capture();
    const request = await offer(epos);
    const response = await loginNoticeOffer(db, request, clock);
    expect(response.result).toBe("handled");
    expect(await loginNoticeOffer(db, request, clock)).toEqual(response);
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
    expect(
      store.db.query("SELECT source, channel, attempted_at, claimed_by FROM provider_logins").all(),
    ).toEqual([
      {
        source: "epos",
        channel: "moneyforward-refresh",
        attempted_at: minute,
        claimed_by: request.operationId,
      },
    ]);
  });

  for (const [name, params] of [
    ["another provider", { source: "vpass" }],
    ["unreviewed", { source: null }],
    ["contradictory proof", { contradicted: true }],
    ["two links in that minute", { duplicate: true }],
    ["positional key", { positional: true }],
    ["unknown refresh date", { fetched: null }],
    ["an older update", { fetched: "2026-12-10T20:59:00.000Z" }],
    ["a failed institution", { error: true }],
    ["future capture", { at: "2026-12-10T21:02:00.000Z" }],
    ["a run that did not complete", { partial: true }],
    ["a review resting on excluded evidence", { excluded: true }],
    ["reviews that disagree on the provider", { disputed: true }],
    [
      "another provider listed after EPOS",
      {
        links: [
          { source: "epos", fetched: "2026-12-10T20:30:00.000Z" },
          { source: "vpass", fetched: minute },
        ],
      },
    ],
    ["capture before refresh", { at: "2026-12-10T20:59:58.000Z" }],
  ] as const) {
    test(`leaves ${name} to Fumi`, async () => {
      capture(params);
      expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
      expect(store.db.query("SELECT * FROM provider_logins").all()).toEqual([]);
    });
  }

  test("the index position selects the detail whose review names the provider", async () => {
    capture({
      links: [
        { source: "vpass", fetched: "2026-12-10T20:30:00.000Z" },
        { source: "epos", fetched: minute },
      ],
    });
    expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("handled");
  });

  test("the refresh proof follows the newest run by key, never the fetch history", async () => {
    capture();
    const prepared: string[] = [];
    const recording = new Proxy(db, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            prepared.push(sql);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property) as unknown;
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    expect((await loginNoticeOffer(recording, await offer(epos), clock)).result).toBe("handled");
    const claim = prepared.filter((sql) => sql.includes("'moneyforward-refresh'"));
    expect(claim).toHaveLength(1);
    const plan = (
      store.db
        .query(`EXPLAIN QUERY PLAN ${claim[0]!}`)
        .all("id", "epos", minute, "operation", minute, minute, minute, minute) as {
        detail: string;
      }[]
    ).map((step) => step.detail);
    expect(plan.join("\n")).not.toMatch(
      /MATERIALIZE observation_|SCAN (?:t|l|a|r|pub|fetch_\w+|aggregator_\w+)\b/u,
    );
    expect(plan.join("\n")).toMatch(/SEARCH l USING/u);
  });

  for (const pending of [true, false]) {
    test(`does not look through a newer ${pending ? "pending index" : "failed run"}`, async () => {
      capture();
      const at = "2026-12-10T21:00:50.000Z";
      if (pending) capture({ at, pending, source: null });
      else store.run({ source: "moneyforward-me", at, outcome: "failed", artifacts: [] });
      expect((await loginNoticeOffer(db, await offer(epos), clock)).result).toBe("not_applicable");
      expect(store.db.query("SELECT * FROM provider_logins").all()).toEqual([]);
    });
  }

  test("an old receipt offered from the backlog cannot turn an old refresh into a fresh one", async () => {
    capture({ at: "2026-12-10T20:55:30.000Z", fetched: "2026-12-10T20:55:00.000Z" });
    const offerAfterDelay = await offer(
      { ...epos, text: text.replace("06:00", "05:55") },
      { receivedAt: "2026-12-10T20:55:45.000Z" },
    );
    expect((await loginNoticeOffer(db, offerAfterDelay, clock)).result).toBe("not_applicable");
    expect(store.db.query("SELECT * FROM provider_logins").all()).toEqual([]);
  });

  test("two competing operations cannot each claim the same refresh", async () => {
    capture();
    const requests = await Promise.all([offer(epos), offer(epos)]);
    const results = await Promise.all(
      requests.map((request) => loginNoticeOffer(db, request, clock)),
    );
    expect(results.map((item) => item.result).sort()).toEqual(["handled", "not_applicable"]);
    expect(
      store.db.query("SELECT count(*) n FROM provider_logins WHERE claimed_by IS NOT NULL").get(),
    ).toEqual({ n: 1 });
  });

  test("a usage alert, unauthenticated sender or ambiguous or old minute never explains a login", async () => {
    capture();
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
