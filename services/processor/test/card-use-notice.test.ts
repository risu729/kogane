// Fumi's copy of a card-use notice (ADR 0159): what is stored, what Fumi is told,
// and that the stored mail becomes one row that no transaction reader sees.
// Every notice is synthetic.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket.ts";
import {
  myJcbInput,
  vpassInput,
  vpassText,
} from "../../../packages/parsers/test/card-use-notice-fixture.ts";
import { createD1ObservationReader } from "../../../packages/read-model/src/index.ts";
import { fullCoreDatabase, sqliteD1 } from "../../../packages/storage-d1/test/sqlite.ts";
import { createSqliteReadDatabase } from "../../../packages/storage-d1/test/sqlite-read-database.ts";
import { registerCollectionRun } from "../src/collection/index.ts";
import {
  CARD_USE_NOTICE_MANIFEST_JSON,
  CARD_USE_NOTICE_MANIFEST_VERSION,
  CARD_USE_NOTICE_PLUGIN_ID,
  cardUseNoticeOffer,
  cardUseNoticeReceipt,
} from "../src/card-use-notice";
import { ownerRequestSha256, sha256Hex } from "../src/fumi-offer";
import { cardUseNoticeRows, sweep } from "../src/worker.ts";

let logged: string[];
beforeEach(() => {
  logged = [];
  spyOn(console, "log").mockImplementation((line: string) => {
    logged.push(line);
  });
});
afterEach(() => {
  (console.log as unknown as { mockRestore(): void }).mockRestore();
});
const notices = () =>
  logged
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line["event"] === "card-use-notice-offer");

async function offer(
  input: Record<string, unknown> = vpassInput(),
  options: { name?: string; manifestSha256?: string; attempt?: number } = {},
) {
  const name = options.name ?? "one";
  const body = {
    schemaVersion: 1,
    kind: "owner",
    operationId: await sha256Hex(`operation-${name}`),
    attempt: { generation: options.attempt ?? 0, expiresAt: Date.now() + 5_000 },
    source: {
      eventId: await sha256Hex(`event-${name}`),
      rawSha256: await sha256Hex(`raw-${name}`),
      receivedAt: "2023-03-04T05:08:00.000Z",
    },
    pluginId: CARD_USE_NOTICE_PLUGIN_ID,
    manifestVersion: CARD_USE_NOTICE_MANIFEST_VERSION,
    manifestSha256: options.manifestSha256 ?? (await sha256Hex(CARD_USE_NOTICE_MANIFEST_JSON)),
    input,
  };
  return { ...body, requestSha256: await ownerRequestSha256(body) };
}
const receiptRequest = ({ operationId, requestSha256 }: Awaited<ReturnType<typeof offer>>) => ({
  schemaVersion: 1,
  operationId,
  requestSha256,
});

test("the manifest observes two exact notices and claims none", () => {
  const manifest = JSON.parse(CARD_USE_NOTICE_MANIFEST_JSON) as Record<string, unknown>;
  expect(manifest).toMatchObject({ pluginId: "kogane-card-use-notice", mode: "observer" });
  expect(manifest["match"]).toBe(
    '(from == "statement@vpass.ne.jp" && subject == "ご利用のお知らせ【三井住友カード】") || ' +
      '(from == "mail@qa.jcb.co.jp" && subject == "JCBカード／ショッピングご利用のお知らせ")',
  );
});

describe("an offer", () => {
  test("is stored once, and the stored run is its receipt", async () => {
    const bucket = new FakeR2Bucket();
    const request = await offer();
    expect(await cardUseNoticeReceipt(bucket, receiptRequest(request))).toMatchObject({
      result: "not_found",
    });
    expect(await cardUseNoticeOffer(bucket, request)).toEqual({
      ...receiptRequest(request),
      schemaVersion: 1,
      result: "handled",
    });
    const stored = [...bucket.entries.keys()].sort();
    expect(stored.filter((key) => key.startsWith("runs/"))).toEqual([
      `runs/card-use-notice/${request.operationId}/terminal.json`,
    ]);
    // A later attempt of the same operation writes nothing new.
    expect(
      await cardUseNoticeOffer(bucket, await offer(vpassInput(), { attempt: 1 })),
    ).toMatchObject({ result: "handled" });
    expect([...bucket.entries.keys()].sort()).toEqual(stored);
    expect(await cardUseNoticeReceipt(bucket, receiptRequest(request))).toMatchObject({
      result: "handled",
    });
    // The same operation with another content is refused, and the first one stays.
    const other = await offer(vpassInput(vpassText({ amount: "1円" })));
    expect(await cardUseNoticeOffer(bucket, other)).toMatchObject({ result: "rejected" });
    expect(await cardUseNoticeReceipt(bucket, receiptRequest(other))).toMatchObject({
      result: "rejected",
    });
    expect([...bucket.entries.keys()].sort()).toEqual(stored);
  });

  test("without digests and an attempt is stored once, by its operation id alone", async () => {
    const bucket = new FakeR2Bucket();
    const {
      requestSha256: _digest,
      attempt: _attempt,
      manifestSha256: _pin,
      ...body
    } = await offer();
    const short = { ...body, manifestVersion: "9.9.9" };
    const request = { schemaVersion: 1, operationId: short.operationId };
    const answer = (result: "handled" | "not_found") => ({
      schemaVersion: 1 as const,
      operationId: short.operationId,
      result,
    });
    expect(await cardUseNoticeReceipt(bucket, request)).toStrictEqual(answer("not_found"));
    expect(await cardUseNoticeOffer(bucket, short)).toStrictEqual(answer("handled"));
    const stored = [...bucket.entries.keys()].filter((key) => key.startsWith("runs/"));
    const terminal = bucket.entries.get(stored[0]!);
    for (const sent of [short, { ...short, input: vpassInput(vpassText({ amount: "1円" })) }])
      expect(await cardUseNoticeOffer(bucket, sent)).toStrictEqual(answer("handled"));
    expect(await cardUseNoticeReceipt(bucket, request)).toStrictEqual(answer("handled"));
    expect([...bucket.entries.keys()].filter((key) => key.startsWith("runs/"))).toEqual(stored);
    expect(bucket.entries.get(stored[0]!)).toEqual(terminal!);
  });

  test("that lost its digest and attempt between two sends is the same run", async () => {
    const bucket = new FakeR2Bucket();
    const request = await offer();
    await cardUseNoticeOffer(bucket, request);
    const stored = [...bucket.entries.keys()].sort();
    const { requestSha256: _digest, attempt: _attempt, ...resent } = request;
    expect((await cardUseNoticeOffer(bucket, resent)).result).toBe("handled");
    expect([...bucket.entries.keys()].sort()).toEqual(stored);
    expect(notices().at(-1)?.["reason"]).toBeNull();
  });

  test("logs closed codes only", async () => {
    await cardUseNoticeOffer(new FakeR2Bucket(), await offer());
    expect(notices()).toEqual([
      { event: "card-use-notice-offer", source: "vpass", result: "handled", reason: null },
    ]);
  });

  test("that is not an authenticated notice stores nothing", async () => {
    const bucket = new FakeR2Bucket();
    for (const input of [
      { ...vpassInput(), authenticatedDomain: null },
      { ...vpassInput(), authenticatedDomain: "example.invalid" },
      { ...vpassInput(), subject: "ご利用明細のお知らせ" },
      { ...myJcbInput(), from: "mail@example.invalid" },
    ])
      expect(await cardUseNoticeOffer(bucket, await offer(input))).toMatchObject({
        result: "not_applicable",
      });
    expect(
      await cardUseNoticeOffer(
        bucket,
        await offer(vpassInput(), { manifestSha256: "0".repeat(64) }),
      ),
    ).toMatchObject({ result: "rejected" });
    expect(bucket.entries.size).toBe(0);
    expect(notices().map((line) => line["reason"])).toEqual([
      "domain_unverified",
      "domain_unverified",
      "unknown_notice",
      "unknown_notice",
      "manifest_mismatch",
    ]);
  });
  test("a stored run that cannot be read back is retryable, not a conflict", async () => {
    const bucket = new FakeR2Bucket();
    await cardUseNoticeOffer(bucket, await offer());
    const unreadable = {
      head: (key: string) => bucket.head(key),
      get: () => Promise.reject(new Error("synthetic")),
    } as unknown as FakeR2Bucket;
    expect(await cardUseNoticeOffer(unreadable, await offer())).toMatchObject({
      result: "retryable_error",
    });
  });

  test("a storage failure is retryable, and a tampered request is refused", async () => {
    const broken = {
      head: () => Promise.reject(new Error("synthetic")),
    } as unknown as FakeR2Bucket;
    const request = await offer();
    expect(await cardUseNoticeOffer(broken, request)).toMatchObject({ result: "retryable_error" });
    await expect(
      cardUseNoticeOffer(broken, { ...request, input: vpassInput("changed") }),
    ).rejects.toThrow("invalid_fumi_owner_request");
  });
});

test("a stored notice becomes one row, and no transaction or balance", async () => {
  const db = fullCoreDatabase();
  const read = createSqliteReadDatabase();
  try {
    db.exec(
      readFileSync(new URL("../../../infra/bootstrap/ingest-clients.sql", import.meta.url), "utf8"),
    );
    const bucket = new FakeR2Bucket();
    const env = {
      DB: sqliteD1(db),
      READ: read.d1,
      EVIDENCE: bucket,
      DATA: bucket,
      SHARED_R2_INGEST_ENABLED: "true",
      COLLECTION_INGEST_CLIENT: "processor-shared-r2",
    } as unknown as Env;
    const register = async (name: string, input: Record<string, unknown>) => {
      const request = await offer(input, { name });
      expect(await cardUseNoticeOffer(bucket, request)).toMatchObject({ result: "handled" });
      return registerCollectionRun(env, { source: "card-use-notice", runId: request.operationId });
    };
    for (const [name, input] of [
      ["vpass", vpassInput()],
      ["myjcb", myJcbInput()],
      ["unread", vpassInput("a new layout")],
    ] as const)
      expect(await register(name, input)).toMatchObject({ outcome: "registered", artifacts: 1 });
    // The mail in an unknown layout is kept and shows as a parse error.
    expect(await sweep(env)).toMatchObject({ parsed: 2, error: 1 });
    expect(
      db
        .query(
          `SELECT o.issuer_source_id, o.notice_kind, o.usage_date, o.amount_text, o.currency
             FROM card_use_notice_observations o
             JOIN published_parse_runs p ON p.parse_run_id=o.parse_run_id
            ORDER BY o.issuer_source_id`,
        )
        .all(),
    ).toEqual([
      {
        issuer_source_id: "myjcb",
        notice_kind: "purchase",
        usage_date: "2023-03-04",
        amount_text: "5678",
        currency: "JPY",
      },
      {
        issuer_source_id: "vpass",
        notice_kind: "purchase",
        usage_date: "2023-03-04",
        amount_text: "1234",
        currency: "JPY",
      },
    ]);
    for (const table of ["transaction", "balance", "position", "valuation"])
      expect(db.query(`SELECT count(*) AS n FROM ${table}_observations`).get()).toEqual({ n: 0 });
    const reader = createD1ObservationReader(env.DB);
    expect(await reader.listTransactions({ offset: 0 })).toHaveLength(0);
  } finally {
    db.close();
    read.sqlite.close();
  }
});

test("the persist boundary refuses the kind from any other parser or in any other shape", () => {
  const row = {
    kind: "card_use_notice",
    mailRef: "b".repeat(64),
    issuerSourceId: "vpass",
    noticeKind: "purchase",
    cardName: "合成カード",
    usageDate: "2023-03-04",
    usedAt: "2023-03-04T05:05:00.000Z",
    amountText: "1234.00",
    amountScale: 2,
    currency: "JPY",
    merchant: null,
    deliveredTo: "cards@example.invalid",
    observedAt: "2023-03-04T05:08:00.000Z",
    rawLocator: "json:$.input.text",
  };
  expect(() =>
    cardUseNoticeRows("card-use-notice", [
      row,
      { ...row, noticeKind: "cancellation", amountText: "-123", amountScale: 0 },
      { kind: "balance" },
    ]),
  ).not.toThrow();
  expect(() => cardUseNoticeRows("vpass-statement-page", [row])).toThrow("parse_contract_invalid");
  const { merchant: _, ...missing } = row;
  for (const changed of [
    missing,
    { ...row, extra: {} },
    { ...row, issuerSourceId: "rakuten" },
    { ...row, noticeKind: "買物" },
    { ...row, cardName: "" },
    { ...row, merchant: "" },
    { ...row, mailRef: "b" },
    { ...row, usageDate: "2023/03/04" },
    { ...row, usedAt: "2023-03-04T05:05:00Z" },
    { ...row, currency: "円" },
    { ...row, amountText: "1,234.00" },
    { ...row, amountScale: 0 },
    { ...row, amountText: "-1234.00" },
  ])
    expect(() => cardUseNoticeRows("card-use-notice", [changed])).toThrow("parse_contract_invalid");
});
