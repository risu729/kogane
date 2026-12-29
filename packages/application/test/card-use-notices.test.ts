// The uses only a mail reports, on the purchases page and in
// `kogane_purchases_explain` (ADR 0159), over statement rows the deployed Vpass
// parser reads from synthetic pages. Synthetic values only.
import { afterEach, describe, expect, test } from "bun:test";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import {
  CardStore,
  myjcbRoot,
  TOKEN_A,
  vpassCard,
} from "../../read-model/test/card-usage-fixture.ts";
import {
  validAgentCardPurchasePage,
  validCardPurchasePage,
} from "../../observation-shared/src/card-purchase-contract.ts";
import { queryCardPurchases } from "../src/query/card-purchases.ts";
import { withoutReviewAffordances } from "../src/query/purchases-explain.ts";
import { noticeList, purchasePage } from "./card-purchase-view-fixture.ts";

const NOW = { now: new Date("2026-06-20T00:00:00.000Z") };
const stores: CardStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.db.close();
});

/** One Vpass card with one posted row of 1,500 on 2026-06-10, read on 06-15 unless given. */
function world(readAt = "2026-06-15T21:00:00.000Z") {
  const store = new CardStore();
  stores.push(store);
  const { db } = store;
  const run = store.run("vpass");
  const binding = store.bind(run, "card-001", TOKEN_A);
  const card = vpassCard(TOKEN_A, "acct-card");
  const statement = store.vpassPage({
    run,
    card: "card-001",
    month: "202607",
    family: "web",
    rows: [{ date: "26/06/10", merchant: "架空書店", amount: "1,500", paymentType: "1" }],
    fetchedAt: readAt,
  });
  store.identify(statement, card, { version: 2, bindingArtifact: binding, token: TOKEN_A });
  // An older month, captured later in id order but read earlier.
  const olderRun = store.run("vpass");
  const olderBinding = store.bind(olderRun, "card-001", TOKEN_A);
  const older = store.vpassPage({
    run: olderRun,
    card: "card-001",
    month: "202601",
    family: "web",
    rows: [{ date: "25/12/10", merchant: "架空書店", amount: "900", paymentType: "1" }],
    fetchedAt: "2026-02-01T21:00:00.000Z",
  });
  store.identify(older, card, { version: 2, bindingArtifact: olderBinding, token: TOKEN_A });

  let next = 900_000;
  const published = (source: string, dataset: string, parser: string, fetchRun: number) => {
    const artifact = ++next;
    const parse = ++next;
    const unit = (
      db
        .query("SELECT fetch_unit_id AS id FROM fetch_artifacts WHERE id=?")
        .get(statement.artifact) as { id: number }
    ).id;
    db.run(
      `INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,fetch_unit_id,declared_media_type,fetched_at_ms,recorded_at_ms,sha256,artifact_role)
       VALUES(?,?,?,?,?,?,'application/json',?,?,?,'provider_response')`,
      [
        artifact,
        fetchRun,
        source,
        dataset,
        `${dataset}-${String(artifact)}.json`,
        source === "vpass" ? unit : null,
        Date.parse("2026-06-15T21:00:00.000Z"),
        Date.parse("2026-06-15T21:00:00.000Z"),
        artifact.toString(16).padStart(64, "0"),
      ],
    );
    db.run(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'1.0.0','2026-06-15','pending','[]')",
      [parse, artifact, parser],
    );
    return {
      artifact,
      parse,
      publish: () => {
        db.run("UPDATE parse_runs SET status='ok' WHERE id=?", [parse]);
        db.run(
          "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,NULL,?,'normal','pipeline','parse_ok','2026-06-15')",
          [artifact, parser, parse],
        );
        db.run(
          "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,'1.0.0','2026-06-15','normal')",
          [artifact, parser, parse],
        );
      },
    };
  };

  // The card's name, as the credit capture states it.
  const credit = published("vpass", "credit-snapshot", "vpass-credit-snapshot", run);
  const balance = db.run(
    `INSERT INTO balance_observations(parse_run_id,source_account,metric,instrument,amount_minor,raw_locator,extra_json)
     VALUES(?,'vpass:card-001','reported_card_limit_thousand_yen','JPY',1000,'json:$',?)`,
    [credit.parse, JSON.stringify({ _kogane: { cardName: "架空カード VISA (AB)" } })],
  );
  credit.publish();
  store.identify(
    { artifact: credit.artifact, parse: credit.parse, observations: [] },
    card,
    {
      version: 2,
      bindingArtifact: binding,
      token: TOKEN_A,
    },
    false,
  );
  const identity = `ir-${String(credit.parse)}-v2`;
  db.run(
    `INSERT INTO identity_observations SELECT 'io-credit',?,'balance',?,source_account_id,id,'[]'
     FROM current_account_mappings WHERE source_account_id=?`,
    [identity, Number(balance.lastInsertRowid), card.ref],
  );
  db.run("INSERT INTO identity_run_seals VALUES(?,1,'2098-01-01')", [identity]);

  const mail = (
    rest: {
      day?: string;
      amount?: string;
      issuer?: string;
      card?: string;
      publish?: boolean;
      kind?: string;
    } = {},
  ) => {
    const day = rest.day ?? "2026-06-10";
    const fetchRun = ++next;
    db.run(
      "INSERT INTO acquisition_sessions(id,external_session_id,producer_id,external_id_namespace) VALUES(?,?,'collector-r2-importer','card-use-notice-v1')",
      [fetchRun, `synthetic-mail-${String(fetchRun)}`],
    );
    db.run(
      "INSERT INTO fetch_runs(id,source_id,acquisition_session_id,producer_id,first_recorded_at_ms) VALUES(?,'card-use-notice',?,'collector-r2-importer',0)",
      [fetchRun, fetchRun],
    );
    db.run("INSERT INTO fetch_run_reports VALUES(?,'terminal','success',0,0)", [fetchRun]);
    db.run("INSERT INTO fetch_run_seals(fetch_run_id) VALUES(?)", [fetchRun]);
    const { artifact, parse, publish } = published(
      "card-use-notice",
      "card-use-notice",
      "card-use-notice",
      fetchRun,
    );
    db.run(
      `INSERT INTO card_use_notice_observations(parse_run_id,mail_ref,issuer_source_id,notice_kind,card_name,usage_date,used_at,
        amount_text,amount_scale,currency,merchant,delivered_to,observed_at,raw_locator)
       VALUES(?,?,?,?,?,?,?,?,0,'JPY','架空書店','a@example.test',?,'json:$.text')`,
      [
        parse,
        parse.toString(16).padStart(64, "0"),
        rest.issuer ?? "vpass",
        rest.kind ?? "purchase",
        rest.card ?? "架空カードＶＩＳＡ（ＡＢ）／クレジット",
        day,
        `${day}T03:00:00.000Z`,
        rest.amount ?? "1500",
        `${day}T03:01:00.000Z`,
      ],
    );
    if (rest.publish !== false) publish();
    return artifact;
  };
  const queries: string[] = [];
  const sql: SqlExecutor = {
    all: async <T>(query: string, args: readonly unknown[]) => {
      queries.push(query);
      return db.query(query).all(...(args as never[])) as T[];
    },
    first: async <T>(query: string, args: readonly unknown[]) =>
      (db.query(query).get(...(args as never[])) as T | null) ?? null,
  };
  return { store, db, sql, mail, queries };
}

/**
 * One MyJCB card with one row of 1,500 on 2026-06-10, read on 06-15: not closed
 * yet, or on a closed statement that asks for `closedPayment` of it. The old
 * importer holds another account of the same login.
 */
function withJcb(connection: string, closedPayment?: string) {
  const all = world();
  const { store, db } = all;
  db.run("INSERT INTO producers VALUES('collector-myjcb')");
  const run = store.run("myjcb", "success", "collector-myjcb");
  const ledger = store.myjcbLedger({
    run,
    connection,
    detailMonth: closedPayment === undefined ? 0 : 1,
    state: closedPayment === undefined ? "unconfirmed" : "confirmed",
    period: "2026年7月",
    rows: [
      {
        date: "2026/06/10",
        merchant: "架空書店",
        amount: closedPayment ?? "1,500",
        paymentType: closedPayment === "500" ? "分割" : "1回払",
        ...(closedPayment === undefined ? {} : { other: "1,500" }),
      },
    ],
    fetchedAt: "2026-06-15T21:00:00.000Z",
  });
  const root = { ...myjcbRoot(connection, "acct-jcb"), producer: "collector-myjcb" };
  store.identify(ledger, root, { version: 1 });
  store.mapAccount({ ...myjcbRoot(connection, "acct-jcb-old"), ref: "sa-jcb-old" });
  return all;
}

describe("notices beside the purchases", () => {
  test("a listed use is hidden by its statement row; the others show on their card", async () => {
    const { sql, mail } = world();
    mail();
    const waiting = mail({ day: "2026-06-19", amount: "2300" });
    const before = await queryCardPurchases(sql, {}, { now: new Date("2026-01-01T00:00:00Z") });
    const page = await queryCardPurchases(sql, {}, NOW);
    expect(page.notices).toMatchObject({
      issuers: ["vpass", "myjcb"],
      since: "2026-03-22",
      count: 1,
      subtotal: {
        count: 1,
        amount: {
          unitRef: "JPY",
          value: { status: "exact", value: { coefficient: "2300", scale: 0 } },
        },
      },
      hidden: { onStatement: 1, cancelled: 0, otherCurrency: 0, unpairedReversals: 0 },
    });
    expect(page.notices!.items).toEqual([
      expect.objectContaining({
        artifactId: waiting,
        accountId: "acct-card",
        usageDate: "2026-06-19",
        outsideSubtotal: null,
      }),
    ]);
    expect(validCardPurchasePage(page)).toBe(true);
    expect(validAgentCardPurchasePage(withoutReviewAffordances(page))).toBe(true);
    // No purchase figure, event or count moves with the notices.
    expect({ ...page, notices: null }).toEqual({ ...before, notices: null });
  });

  test("the newest read of the card's statement decides the 14 days", async () => {
    const { sql, mail } = world();
    mail({ day: "2026-06-01", amount: "2300" });
    mail({ day: "2026-06-02", amount: "2300" });
    const { notices } = await queryCardPurchases(sql, {}, NOW);
    // Read at 2026-06-15 21:00 UTC: 14 days after 06-01, not yet after 06-02.
    expect(notices!.items.map((item) => item.outsideSubtotal)).toEqual([
      null,
      "not_listed_in_14_days",
    ]);
    expect(notices!.subtotal.count).toBe(1);
  });

  test("a card whose rows are all older than the window still says when it was read", async () => {
    const { sql, mail } = world("2026-10-01T00:00:00.000Z");
    mail({ day: "2026-09-10" });
    const { notices } = await queryCardPurchases(
      sql,
      {},
      { now: new Date("2026-10-01T00:00:00Z") },
    );
    expect(notices!.since > "2026-06-11").toBe(true);
    expect(notices!.items.map((item) => item.outsideSubtotal)).toEqual(["not_listed_in_14_days"]);
  });

  test("a JCB use is hidden by its own card's row, on the login's card and on a switched one", async () => {
    for (const [connection, card] of [
      ["first-card", "【架空】ＪＣＢカードＷ"],
      ["first-card--recruit-card", "【架空】リクルートカード"],
    ] as const) {
      const { sql, mail, queries } = withJcb(connection);
      mail({ issuer: "myjcb", card });
      mail({ issuer: "myjcb", card, day: "2026-06-19", amount: "2300" });
      queries.length = 0;
      const page = await queryCardPurchases(sql, {}, NOW);
      expect(page.notices).toMatchObject({
        count: 1,
        subtotal: { count: 1 },
        hidden: { onStatement: 1 },
      });
      expect(page.notices!.items[0]).toMatchObject({
        sourceId: "myjcb",
        accountId: "acct-jcb",
        usageDate: "2026-06-19",
        outsideSubtotal: null,
      });
      expect(validCardPurchasePage(page)).toBe(true);
      // Only the issuer that sent a notice has its cards read.
      expect(queries.some((query) => query.includes("vpass-credit-snapshot"))).toBe(false);
    }
  });

  test("a closed statement hides the use by its whole amount, also when it asks for a part", async () => {
    for (const payment of ["1,500", "500"]) {
      const { sql, mail } = withJcb("first-card", payment);
      mail({ issuer: "myjcb", card: "JCBカードW" });
      // The part this statement asks for is no use of its own.
      mail({ issuer: "myjcb", card: "JCBカードW", amount: "500" });
      const { notices } = await queryCardPurchases(sql, {}, NOW);
      expect(notices).toMatchObject({ count: 1, hidden: { onStatement: 1 } });
      expect(notices!.items[0]!.amount.value).toMatchObject({ value: { coefficient: "500" } });
    }
  });

  test("a debit card's notice stays outside the subtotal, because no row can hide it", async () => {
    const { sql, mail } = withJcb("first-card--kyoto-jcb-debit");
    mail({ issuer: "myjcb", card: "京銀ＪＣＢデビット", day: "2026-06-19" });
    const { notices } = await queryCardPurchases(sql, {}, NOW);
    expect(notices!.items[0]).toMatchObject({ accountId: null, outsideSubtotal: "card_unknown" });
    expect(notices!.subtotal.count).toBe(0);
  });

  test("a login whose first card is not known leaves the JCB card unknown", async () => {
    const { sql, mail } = withJcb("conn-a");
    mail({ issuer: "myjcb", card: "JCBカードW" });
    const { notices } = await queryCardPurchases(sql, {}, NOW);
    expect(notices!.items[0]).toMatchObject({ accountId: null, outsideSubtotal: "card_unknown" });
  });

  test("an unpublished parse and a use before the window are not read", async () => {
    const { sql, mail, queries } = world();
    mail({ day: "2026-06-19", publish: false });
    mail({ day: "2026-03-21" });
    queries.length = 0;
    const { notices } = await queryCardPurchases(sql, {}, NOW);
    expect(notices).toMatchObject({ count: 0, items: [], subtotal: { count: 0 } });
    // Nothing to compare: the card names are not read.
    expect(queries.some((query) => query.includes("vpass-credit-snapshot"))).toBe(false);
  });

  test("only the first page of the whole list has them", async () => {
    const { sql, mail, queries } = world();
    mail();
    queries.length = 0;
    for (const request of [
      { period: "2026-07" },
      { offset: 50 },
      { eventId: `purchase_${"0".repeat(64)}` },
    ])
      expect((await queryCardPurchases(sql, request, NOW)).notices).toBeNull();
    expect(queries.some((query) => query.includes("card_use_notice_observations"))).toBe(false);
  });
});

test("the contract refuses a subtotal in another currency, an open reason or an extra field", () => {
  const page = (change: (notices: Record<string, any>) => void) => {
    const notices = structuredClone(noticeList()) as Record<string, any>;
    change(notices);
    return validCardPurchasePage({ ...purchasePage(), notices });
  };
  expect(page(() => {})).toBe(true);
  expect(page((n) => (n["subtotal"].amount.unitRef = "USD"))).toBe(false);
  expect(page((n) => (n["subtotal"].count = 5))).toBe(false);
  expect(page((n) => (n["items"][0].outsideSubtotal = "guessed"))).toBe(false);
  expect(page((n) => (n["total"] = n["subtotal"]))).toBe(false);
  expect(page((n) => n["items"].pop())).toBe(false);
  const { notices: _notices, ...without } = purchasePage();
  expect(validCardPurchasePage(without)).toBe(false);
});
