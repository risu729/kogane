// The current card usage read (src/card-usage.ts) and the Transactions page it
// shares its snapshot currentness with. Seeded through the deployed Vpass and
// MyJCB parsers on CORE migrations 0017+ over the synthetic Layer A stub (see
// card-usage-fixture.ts); every value is synthetic.
import { Database } from "bun:sqlite";
import { migratedDatabase } from "./schema-template";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  CARD_USAGE_PAGE_LIMIT,
  CARD_USAGE_TEXT_BOUND,
  CURRENT_CARD_USAGE_SQL,
  type CurrentCardUsageRow,
  currentCardUsageSql,
} from "../src/index";
import {
  MYJCB_LEDGER_SNAPSHOT_CTES,
  myjcbStatementMonth,
  transactionsSql,
  VPASS_STATEMENT_SNAPSHOT_CTES,
} from "../src/sql";
import {
  baseWorld,
  CardStore,
  MYJCB_NAMESPACE,
  myjcbRoot,
  type Parsed,
  PRODUCER,
  TOKEN_A,
  TOKEN_B,
  type UsageRow,
  VPASS_NAMESPACE,
  vpassCard,
} from "./card-usage-fixture";
import {
  LEGACY_CURRENT_CARD_USAGE_SQL,
  STATEMENT_SLOT_CURRENT_CARD_USAGE_SQL,
} from "./card-usage-legacy-sql";
import { resolveRelativePeriod } from "../../domain/src/relative-period.ts";

const TOKEN_C = `vpass-card-v1-${"c".repeat(64)}`;

interface TransactionRow {
  id: number;
  source_id: string;
  source_account: string;
  as_of: string | null;
  amount_minor: string | null;
  amount_text: string | null;
  currency: string | null;
  description: string | null;
  counterparty: string | null;
  external_id: string | null;
  status: string | null;
  parser: string;
}

/**
 * One page of current usage. Every scenario below is also a differential
 * check: the page must equal what the shipped query text returns (with the
 * MyJCB statement-slot rules substituted, card-usage-legacy-sql.ts).
 */
function usage(db: Database, afterId = 0, limit = CARD_USAGE_PAGE_LIMIT): CurrentCardUsageRow[] {
  const page = currentCardUsageSql({ afterId, limit });
  const rows = db.query(page.sql).all(...(page.args as never[])) as CurrentCardUsageRow[];
  expect(rows).toEqual(
    expectedUsage(db)
      .filter((row) => row.observation_id > afterId)
      .slice(0, limit),
  );
  return rows;
}

/**
 * The comparison text's whole current set, read once per store state. Its
 * cursor is only `observation_id > ?1 ORDER BY observation_id LIMIT ?2` after
 * ranking, so a page of it is this set filtered and cut; reading it once keeps
 * the paging scenarios within their time budget on a loaded runner.
 */
const expectedUsageCache = new WeakMap<
  Database,
  { changes: number; rows: CurrentCardUsageRow[] }
>();
function expectedUsage(db: Database): CurrentCardUsageRow[] {
  const { changes } = db.query("SELECT total_changes() AS changes").get() as { changes: number };
  const cached = expectedUsageCache.get(db);
  if (cached?.changes === changes) return cached.rows;
  const rows = db.query(STATEMENT_SLOT_CURRENT_CARD_USAGE_SQL).all(0, -1) as CurrentCardUsageRow[];
  expectedUsageCache.set(db, { changes, rows });
  return rows;
}

function transactions(db: Database): TransactionRow[] {
  const page = transactionsSql({}, 0);
  return db.query(page.sql).all(...(page.args as never[])) as TransactionRow[];
}

// The first build of the migrated template runs every CORE migration; pay it
// here under its own budget, not inside whichever test first asks for a copy
// (see ./schema-template).
beforeAll(() => {
  migratedDatabase().close();
}, 60_000);

const ids = (rows: readonly { observation_id: number }[]): number[] =>
  rows.map((row) => row.observation_id);

/**
 * The query's per-parse identity lookup agrees with the named
 * `current_identity_observations` view, `current_account_mappings` and
 * `identity_run_contexts`, field by field, including "no identity".
 */
function expectNamedIdentity(db: Database, rows: readonly CurrentCardUsageRow[]): void {
  for (const row of rows) {
    const named = db
      .query(
        `SELECT o.source_account_id, m.account_id, m.status AS account_status,
                o.policy_version, ctx.policy_family
           FROM current_identity_observations o
           JOIN current_account_mappings m ON m.source_account_id = o.source_account_id
           JOIN identity_run_contexts ctx ON ctx.identity_run_id = o.identity_run_id
          WHERE o.kind = 'transaction' AND o.observation_id = ?`,
      )
      .all(row.observation_id);
    expect(named).toEqual(
      row.source_account_id === null
        ? []
        : [
            {
              source_account_id: row.source_account_id,
              account_id: row.account_id,
              account_status: row.account_status,
              policy_version: row.policy_version,
              policy_family: row.policy_family,
            },
          ],
    );
  }
}
const cardTransactionIds = (db: Database): number[] =>
  transactions(db)
    .filter((row) => row.source_id === "vpass" || row.source_id === "myjcb")
    .map((row) => row.id)
    .sort((left, right) => left - right);

describe("the Transactions page composes the shared snapshot currentness", () => {
  test("its rows on the seeded card store are unchanged by the extraction", () => {
    // Pinned from the Transactions query as it was before the MyJCB and Vpass
    // snapshot CTEs moved into shared definitions, on this fixture: [id,
    // source, account, as_of, amount_minor, amount_text, currency,
    // description, counterparty, external_id, status, parser] per row.
    // vpass-statement-page@1.2.0 changed only the parser label and the id of
    // row 7, the one row on a later page (answer-001), which now names it.
    // The fixture's move to the production payment-type shapes (the Vpass
    // web code `１`, the customized `0`, MyJCB's combined `<merchant> 1回払`
    // cell and its two-character label) changed only the description,
    // counterparty and fingerprint columns; every id, amount, date and status
    // is as pinned.
    // myjcb-credit-ledger@1.1.2 changed only the parser label: its module's
    // digest moved with the statement parser's 1.1.0, not its behaviour.
    // myjcb-credit-ledger@1.2.0 changed only the parser label here: it reads a
    // confirmed ledger under the usage header (ADR 0005 amendment d), which
    // this fixture does not hold.
    // myjcb-credit-ledger@1.2.1 changed only the parser label: its module's
    // digest moved with the statement parser's 1.3.0 (ADR 0005 amendment g).
    // myjcb-credit-ledger@1.2.2 changed only the parser label: its module's
    // digest moved with the statement parser's 1.4.0 (ADR 0005 amendment j).
    // myjcb-credit-ledger@1.2.3 changed only the parser label: its module's
    // digest moved with the skip-payment reader (ADR 0005 amendment k).
    // The CSV helper release changes only the two parser labels here.
    // myjcb-credit-ledger@1.2.6 changed only the parser label: oxfmt 0.82
    // rewrapped a condition in its module, which moved its digest.
    const pinned = [
      '[19,"myjcb","myjcb:conn-a:root","2026-06-02","-300","-300","JPY","架空","架空店舗J 1回払","myjcb-credit-ledger:unconfirmed:933c80ea937d61fe5f7ee1881f0119ba:0","unconfirmed","myjcb-credit-ledger@1.2.6"]',
      '[7,"vpass","vpass:card-001","2026-06-02","-3300","-3300","JPY","0","架空店舗E","vpass:card-001:202606:customized:53574894370073d0ed47dada2a974f24:answer-001:0","unconfirmed","vpass-statement-page@1.2.1"]',
      '[6,"vpass","vpass:card-001","2026-06-01","-1234","-1234","JPY","0","架空店舗D","vpass:card-001:202606:customized:0c9cf0b445aa57409e1debe6999b3fc4:0","unconfirmed","vpass-statement-page@1.2.1"]',
      '[22,"smbc-bank","smbc-bank:ordinary-yen","2026-05-20","-500","-500","JPY","synthetic",null,"synthetic-bank-1","posted","synthetic-bank-history@1"]',
      '[18,"myjcb","myjcb:conn-a:root","2026-05-10","-800","-800","JPY","架空","架空店舗I 1回払","myjcb-credit-ledger:unconfirmed:f32e4a3b0b17730ff548bed596f7bc8b:0","unconfirmed","myjcb-credit-ledger@1.2.6"]',
      '[5,"vpass","vpass:card-001","2026-05-06",null,null,"JPY","","架空店舗C","vpass:card-001:202605:web:b73cad7c67672c50c243b322a569b12c:0","posted","vpass-statement-page@1.2.1"]',
      '[4,"vpass","vpass:card-001","2026-05-05","-5000","-5000","JPY","２","架空店舗B","vpass:card-001:202605:web:f84a958500574c19cfd5a2a3f1fb0715:0","posted","vpass-statement-page@1.2.1"]',
      '[3,"vpass","vpass:card-001","2026-05-03","-2000","-2000","JPY","１","架空店舗A","vpass:card-001:202605:web:33214f40941f9024c65b166e9eac70d0:0","posted","vpass-statement-page@1.2.1"]',
      '[17,"myjcb","myjcb:conn-a:root","2026-04-21","-4000","-4000","JPY","架空","架空店舗H 分割","myjcb-credit-ledger:confirmed:28b0598147b4713decd51977dab8e871:0","confirmed","myjcb-credit-ledger@1.2.6"]',
      '[16,"myjcb","myjcb:conn-a:root","2026-04-20","-1000","-1000","JPY","架空","架空店舗G 1回払","myjcb-credit-ledger:confirmed:c1f3af2b2cad5e47f8b804c9fd1db53b:0","confirmed","myjcb-credit-ledger@1.2.6"]',
      '[14,"myjcb","myjcb:conn-a:root","2026-03-15","-2500","-2500","JPY","架空","架空店舗L 1回払","myjcb-credit-ledger:confirmed:4a56d41235b7a7a6c1d4c53855be6402:0","confirmed","myjcb-credit-ledger@1.2.6"]',
    ];
    const { store } = baseWorld();
    expect(
      transactions(store.db).map((row) =>
        JSON.stringify([
          row.id,
          row.source_id,
          row.source_account,
          row.as_of,
          row.amount_minor,
          row.amount_text,
          row.currency,
          row.description,
          row.counterparty,
          row.external_id,
          row.status,
          row.parser,
        ]),
      ),
    ).toEqual(pinned);
  });

  test("both reads carry the same snapshot CTE text, defined once", () => {
    const transactionsText = transactionsSql({}, 0).sql;
    for (const ctes of [MYJCB_LEDGER_SNAPSHOT_CTES, VPASS_STATEMENT_SNAPSHOT_CTES]) {
      expect(transactionsText).toContain(ctes);
      expect(CURRENT_CARD_USAGE_SQL).toContain(ctes);
    }
    expect(MYJCB_LEDGER_SNAPSHOT_CTES).toContain("current_myjcb_snapshots AS (");
    expect(VPASS_STATEMENT_SNAPSHOT_CTES).toContain("current_vpass_snapshots AS (");
  });
});

describe("current card usage", () => {
  test("compiles on the full production schema and is empty on an empty store", () => {
    const db = migratedDatabase();
    expect(usage(db)).toEqual([]);
    db.close();
  });

  test("the identity lookup runs once per current parse, after currentness", () => {
    // Per observation, the Vpass binding provenance behind
    // `eligible_identity_runs` was re-checked for every row of every card
    // artifact before the snapshot filter, which grew quadratically with the
    // store (bun:sqlite, 180 synthetic days of captures: about 7 s, now under 0.1 s).
    const db = migratedDatabase();
    const page = currentCardUsageSql({ afterId: 0, limit: 500 });
    const plan = db.query(`EXPLAIN QUERY PLAN ${page.sql}`).all(...(page.args as never[])) as {
      id: number;
      parent: number;
      detail: string;
    }[];
    const byId = new Map(plan.map((step) => [step.id, step]));
    const within = (step: { parent: number }, detail: string): boolean => {
      for (let at = byId.get(step.parent); at !== undefined; at = byId.get(at.parent))
        if (at.detail === detail) return true;
      return false;
    };
    const details = plan.map((step) => step.detail);
    expect(details).toContain("MATERIALIZE current_rows");
    expect(details).toContain("MATERIALIZE parse_identity");
    const bindingChecks = plan.filter((step) => step.detail.includes("identity_vpass_bindings"));
    expect(bindingChecks.length).toBeGreaterThan(0);
    for (const step of bindingChecks)
      expect(within(step, "MATERIALIZE parse_identity"), step.detail).toBe(true);
    db.close();
  });

  test("current usage equals the Transactions page's current Vpass/MyJCB rows", () => {
    const world = baseWorld();
    const rows = usage(world.store.db);
    expect(ids(rows)).toEqual(cardTransactionIds(world.store.db));
    expect(ids(rows)).toEqual([
      ...world.web202605.observations,
      ...world.customized202606.flatMap((page) => page.observations),
      ...world.confirmed202604.observations,
      ...world.confirmed202605.observations,
      ...world.unconfirmed.observations,
    ]);
    // The same identity fields as the page, row by row; the bank row is not card usage.
    const byId = new Map(transactions(world.store.db).map((row) => [row.id, row]));
    for (const row of rows) {
      const shown = byId.get(row.observation_id)!;
      expect([row.source_id, row.source_account, row.external_id, row.as_of]).toEqual([
        shown.source_id,
        shown.source_account,
        shown.external_id,
        shown.as_of,
      ]);
      expect(row.provider_status).toBe(shown.status);
      // The extra_json paths read the payment type where each parser also wrote
      // it: Vpass to `description`; MyJCB inside the combined ご利用先など／支払区分
      // cell, which its parser writes to `counterparty` (its `description` is
      // the two-character label). An empty text reads as NULL.
      const written = row.source_id === "myjcb" ? shown.counterparty : shown.description;
      expect(row.payment_type).toBe(written === "" ? null : written);
    }
    expect(ids(rows)).not.toContain(world.bank.observations[0]!);
    expect(rows.every((row) => row.account_id !== null)).toBe(true);
    expectNamedIdentity(world.store.db, rows);
  });

  test("a newer complete card-month snapshot replaces customized rows with web rows", () => {
    const store = new CardStore();
    const card = vpassCard(TOKEN_A, "acct-card-a");
    const capture = (
      family: "web" | "customized",
      fetchedAt: string,
      rows: readonly UsageRow[],
    ): Parsed => {
      const run = store.run("vpass");
      const binding = store.bind(run, "card-001", TOKEN_A);
      const parsed = store.vpassPage({
        run,
        card: "card-001",
        month: "202605",
        family,
        fetchedAt,
        rows,
      });
      store.identify(parsed, card, { version: 2, bindingArtifact: binding, token: TOKEN_A });
      return parsed;
    };
    const pending = capture("customized", "2026-05-10T00:00:00.000Z", [
      { date: "26/05/03", merchant: "架空店舗A", amount: "1,200", paymentType: "0" },
      { date: "26/05/04", merchant: "架空返金A", amount: "-1,500", paymentType: "0" },
    ]);
    expect(
      usage(store.db).map((row) => [
        row.observation_id,
        row.display_state,
        row.provider_status,
        row.provider_family,
        row.provider_sale_code,
        row.coefficient,
      ]),
    ).toEqual([
      [pending.observations[0]!, "pending", "unconfirmed", "customized", "5", "-1200"],
      [pending.observations[1]!, "pending", "unconfirmed", "customized", "6", "1500"],
    ]);

    const posted = capture("web", "2026-06-10T00:00:00.000Z", [
      { date: "26/05/03", merchant: "架空店舗A", amount: "1,234", paymentType: "1" },
    ]);
    const rows = usage(store.db);
    expect(
      rows.map((row) => [
        row.observation_id,
        row.display_state,
        row.provider_status,
        row.provider_family,
        row.provider_sale_code,
        row.coefficient,
      ]),
    ).toEqual([[posted.observations[0]!, "posted", "posted", "web", null, "-1234"]]);
    expect(ids(rows)).toEqual(cardTransactionIds(store.db));
  });

  test("incomplete or unpublished snapshots are not current", () => {
    const world = baseWorld();
    const { store } = world;
    // A capture on a fetch run that did not succeed, published or not, is never current.
    const failedPage = store.vpassPage({
      run: store.run("vpass", "failure"),
      card: "card-001",
      month: "202606",
      family: "web",
      fetchedAt: "2026-07-01T00:00:00.000Z",
      rows: [{ date: "26/06/09", merchant: "架空店舗M", amount: "600", paymentType: "1" }],
    });
    // A newer capture whose second page was never parsed at all.
    const partial = store.run("vpass");
    const partialPage = store.vpassPage({
      run: partial,
      card: "card-001",
      month: "202605",
      family: "web",
      fetchedAt: "2026-07-02T00:00:00.000Z",
      rows: [{ date: "26/05/03", merchant: "架空店舗A", amount: "2,000", paymentType: "1" }],
    });
    store.vpassPage({
      run: partial,
      card: "card-001",
      month: "202605",
      page: "top-001",
      family: "web",
      fetchedAt: "2026-07-02T00:00:00.000Z",
      publication: "none",
      rows: [],
    });

    const current = ids(usage(store.db));
    const never = [
      ...world.incomplete202606.flatMap((page) => page.observations),
      ...world.unpublished202607.observations,
      ...world.unpublishedConfirmed202605.observations,
      ...failedPage.observations,
      ...partialPage.observations,
    ];
    expect(never).toHaveLength(8);
    for (const id of never) expect(current).not.toContain(id);
    // The older complete, published captures of the same slots stay current.
    for (const id of [
      ...world.web202605.observations,
      ...world.customized202606.flatMap((page) => page.observations),
      ...world.confirmed202605.observations,
    ])
      expect(current).toContain(id);
    // Superseded captures are not current either.
    for (const id of [
      ...world.replacedCustomized.observations,
      ...world.olderConfirmed202605.observations,
      ...world.olderUnconfirmed.observations,
    ])
      expect(current).not.toContain(id);
    expect(current).toEqual(cardTransactionIds(store.db));
  });

  test("newest representation of one resolved account and month wins across card ordinals", () => {
    const store = new CardStore();
    const cardA = vpassCard(TOKEN_A, "acct-card-a");
    const row = (date: string, merchant: string, amount: string): UsageRow => ({
      date,
      merchant,
      amount,
      paymentType: "1",
    });
    // 2026-05-10: the card is ordinal card-001; card-005 is fetched but never identified.
    const may = store.run("vpass");
    const mayBinding = store.bind(may, "card-001", TOKEN_A);
    const oldOrdinal = store.vpassPage({
      run: may,
      card: "card-001",
      month: "202605",
      family: "web",
      fetchedAt: "2026-05-10T00:00:00.000Z",
      rows: [row("26/05/03", "架空店舗A", "2,000")],
    });
    const oldOrdinalApril = store.vpassPage({
      run: may,
      card: "card-001",
      month: "202604",
      family: "web",
      fetchedAt: "2026-05-10T00:00:00.000Z",
      rows: [row("26/04/03", "架空店舗W", "900")],
    });
    for (const parsed of [oldOrdinal, oldOrdinalApril])
      store.identify(parsed, cardA, { version: 2, bindingArtifact: mayBinding, token: TOKEN_A });
    const unidentified = store.vpassPage({
      run: may,
      card: "card-005",
      month: "202605",
      family: "web",
      fetchedAt: "2026-05-10T00:00:00.000Z",
      rows: [row("26/05/08", "架空店舗V", "450")],
    });

    // 2026-06-10: the same card (token A) is now card-002; token B is another
    // card; card-004 has no trusted binding and falls back to the default policy.
    const june = store.run("vpass");
    const newOrdinal = store.vpassPage({
      run: june,
      card: "card-002",
      month: "202605",
      family: "web",
      fetchedAt: "2026-06-10T00:00:00.000Z",
      rows: [row("26/05/03", "架空店舗A", "2,000"), row("26/05/09", "架空店舗X", "3,000")],
    });
    store.identify(newOrdinal, cardA, {
      version: 2,
      bindingArtifact: store.bind(june, "card-002", TOKEN_A),
      token: TOKEN_A,
    });
    // A second card (token C) a reviewed mapping resolves to the same account,
    // captured a little later in the same run: one run never shadows itself.
    const cardC = vpassCard(TOKEN_C, "acct-card-c");
    store.mapAccount(cardC);
    store.mapAccount({ ...cardC, account: "acct-card-a" }, "manual");
    const sameRunCard = store.vpassPage({
      run: june,
      card: "card-006",
      month: "202605",
      family: "web",
      fetchedAt: "2026-06-10T00:05:00.000Z",
      rows: [row("26/05/11", "架空店舗U", "1,100")],
    });
    store.identify(
      sameRunCard,
      { ...cardC, account: "acct-card-a" },
      { version: 2, bindingArtifact: store.bind(june, "card-006", TOKEN_C), token: TOKEN_C },
    );
    const otherCard = store.vpassPage({
      run: june,
      card: "card-003",
      month: "202605",
      family: "web",
      fetchedAt: "2026-06-10T00:00:00.000Z",
      rows: [row("26/05/04", "架空店舗Y", "700")],
    });
    store.identify(otherCard, vpassCard(TOKEN_B, "acct-card-b"), {
      version: 2,
      bindingArtifact: store.bind(june, "card-003", TOKEN_B),
      token: TOKEN_B,
    });
    const unbound = store.vpassPage({
      run: june,
      card: "card-004",
      month: "202605",
      family: "web",
      fetchedAt: "2026-06-10T00:00:00.000Z",
      rows: [row("26/05/05", "架空店舗Z", "800")],
    });
    store.identify(
      unbound,
      {
        ref: `sa-card-004-run-${june}`,
        reference: ["vpass:card-004", "fetch-run", String(june)],
        account: `acct-card-004-run-${june}`,
        status: "unresolved",
      },
      { version: 1 },
    );

    // MyJCB: connection conn-a was replaced by conn-b; a reviewed mapping
    // resolves both roots to one account.
    const jcbRow = (date: string, amount: string): UsageRow => ({
      date,
      merchant: "架空店舗J",
      amount,
      paymentType: "1回払",
    });
    const first = store.run("myjcb");
    const oldConnection = [
      store.myjcbLedger({
        run: first,
        connection: "conn-a",
        detailMonth: 1,
        state: "confirmed",
        period: "202605",
        fetchedAt: "2026-05-12T00:00:00.000Z",
        rows: [jcbRow("2026/04/20", "1,000")],
      }),
      store.myjcbLedger({
        run: first,
        connection: "conn-a",
        detailMonth: 0,
        state: "unconfirmed",
        period: "202606",
        fetchedAt: "2026-05-12T00:00:00.000Z",
        rows: [jcbRow("2026/05/10", "800")],
      }),
    ];
    for (const parsed of oldConnection)
      store.identify(parsed, myjcbRoot("conn-a", "acct-jcb"), { version: 1 });
    const connB = myjcbRoot("conn-b", "acct-jcb-b");
    store.mapAccount(connB);
    store.mapAccount({ ...connB, account: "acct-jcb" }, "manual");
    const second = store.run("myjcb");
    const newConnection = [
      store.myjcbLedger({
        run: second,
        connection: "conn-b",
        detailMonth: 1,
        state: "confirmed",
        period: "202605",
        fetchedAt: "2026-06-12T00:00:00.000Z",
        rows: [jcbRow("2026/04/20", "1,000")],
      }),
      store.myjcbLedger({
        run: second,
        connection: "conn-b",
        detailMonth: 0,
        state: "unconfirmed",
        period: "202607",
        fetchedAt: "2026-06-12T00:00:00.000Z",
        rows: [jcbRow("2026/06/01", "500")],
      }),
    ];
    for (const parsed of newConnection)
      store.identify(parsed, { ...connB, account: "acct-jcb" }, { version: 1 });

    const rows = usage(store.db);
    expect(ids(rows)).toEqual(
      [
        ...oldOrdinalApril.observations,
        ...unidentified.observations,
        ...newOrdinal.observations,
        ...sameRunCard.observations,
        ...otherCard.observations,
        ...unbound.observations,
        ...newConnection.flatMap((parsed) => parsed.observations),
      ].sort((left, right) => left - right),
    );
    // The Transactions page knows no accounts: it still shows both ordinals
    // and both connections, and card usage is exactly that set minus the
    // older representations.
    const shown = cardTransactionIds(store.db);
    const superseded = [
      ...oldOrdinal.observations,
      ...oldConnection.flatMap((parsed) => parsed.observations),
    ];
    expect(shown).toEqual([...ids(rows), ...superseded].sort((left, right) => left - right));

    const view = (id: number) => rows.find((entry) => entry.observation_id === id)!;
    // A binding-resolved Vpass row is distinguishable from one resolved otherwise.
    expect(view(newOrdinal.observations[0]!)).toMatchObject({
      account_id: "acct-card-a",
      policy_version: 2,
      policy_family: "vpass-card-binding",
      snapshot_unit: "card-002",
    });
    expect(view(unbound.observations[0]!)).toMatchObject({
      account_id: `acct-card-004-run-${june}`,
      account_status: "unresolved",
      policy_version: 1,
      policy_family: "identity-default",
    });
    expect(view(unidentified.observations[0]!)).toMatchObject({
      source_account_id: null,
      account_id: null,
      policy_version: null,
      policy_family: null,
      snapshot_unit: "card-005",
    });
    expect(view(newConnection[0]!.observations[0]!)).toMatchObject({
      account_id: "acct-jcb",
      account_status: "aggregate",
      snapshot_unit: "conn-b",
    });
    expectNamedIdentity(store.db, rows);
  });

  test("cursor paging with afterId/limit neither drops nor duplicates rows", () => {
    const world = baseWorld();
    const { store } = world;
    const all = usage(store.db);
    expect(all.length).toBeGreaterThan(4);
    for (const limit of [1, 2, 3, all.length - 1, all.length, all.length + 1]) {
      const pages: CurrentCardUsageRow[][] = [];
      let afterId = 0;
      for (;;) {
        const page = usage(store.db, afterId, limit);
        pages.push(page);
        if (page.length < limit) break;
        afterId = page[page.length - 1]!.observation_id;
      }
      expect(pages.every((page) => page.length <= limit)).toBe(true);
      expect(pages.flat()).toEqual(all);
    }
    const seen = ids(all);
    expect(seen).toEqual([...new Set(seen)].sort((left, right) => left - right));
    // A cursor on a row that is not current still finds every later current row.
    const gap = world.incomplete202606[0].observations[0]!;
    expect(seen).not.toContain(gap);
    expect(usage(store.db, gap)).toEqual(all.filter((row) => row.observation_id > gap));
    expect(usage(store.db, seen[seen.length - 1]!)).toEqual([]);
    for (const bad of [
      { afterId: -1, limit: 10 },
      { afterId: 1.5, limit: 10 },
      { afterId: 0, limit: 0 },
      { afterId: 0, limit: CARD_USAGE_PAGE_LIMIT + 1 },
      { afterId: 0, limit: Number.NaN },
    ])
      expect(() => currentCardUsageSql(bad)).toThrow("read-model:");
    expect(currentCardUsageSql({ afterId: 7, limit: 3 }).args).toEqual([7, 3]);
  });

  test("amounts come back as decimal-v1 fields, not integers", () => {
    const world = baseWorld();
    const rows = usage(world.store.db);
    for (const row of rows) {
      expect(row).not.toHaveProperty("amount_minor");
      expect(row).not.toHaveProperty("amount_text");
      expect(row.unit_ref).toBe("JPY");
      if (row.value_status === "exact") {
        expect(typeof row.coefficient).toBe("string");
        expect(Number.isInteger(row.scale)).toBe(true);
      }
    }
    const view = (id: number) => rows.find((row) => row.observation_id === id)!;
    expect(view(world.web202605.observations[0]!)).toMatchObject({
      value_status: "exact",
      coefficient: "-2000",
      scale: 0,
      value_basis: "agreement",
      unit_ref: "JPY",
    });
    // The amountless web row stays amountless; it is never a zero.
    expect(view(world.web202605.observations[2]!)).toMatchObject({
      value_status: "missing",
      coefficient: null,
      scale: null,
      value_basis: "none",
    });
    // The exact decimal row is what the query returns, whatever it holds.
    const [id] = world.confirmed202605.observations;
    const stored = world.store.db
      .query(
        "SELECT coefficient,scale FROM observation_decimal_values WHERE kind='transaction' AND observation_id=?",
      )
      .get(id!) as { coefficient: string; scale: number };
    expect([view(id!).coefficient, view(id!).scale]).toEqual([stored.coefficient, stored.scale]);
  });

  test("the key, display state and provider extras are what the parsers emit", () => {
    const world = baseWorld();
    const rows = usage(world.store.db);
    for (const row of rows) {
      const namespace = row.source_id === "vpass" ? VPASS_NAMESPACE : MYJCB_NAMESPACE;
      expect([row.producer_id, row.external_id_namespace]).toEqual([PRODUCER, namespace]);
      // The shape of `bank_key` in migration 0044.
      expect(JSON.parse(row.recognition_key!)).toEqual([
        row.source_id,
        row.producer_id,
        row.external_id_namespace,
        row.source_account,
        row.external_id,
      ]);
    }
    const view = (id: number) => rows.find((row) => row.observation_id === id)!;
    expect(view(world.web202605.observations[1]!)).toMatchObject({
      source_id: "vpass",
      provider_status: "posted",
      provider_family: "web",
      display_state: "posted",
      as_of: "2026-05-05",
      statement_period: "202605",
      snapshot_unit: "card-001",
      snapshot_fetched_at: "2026-06-10T00:00:00.000Z",
      // Production web rows carry the payment-type code full width.
      payment_type: "２",
      provider_sale_code: null,
      usage_amount_text: null,
    });
    expect(view(world.customized202606[1].observations[0]!)).toMatchObject({
      provider_status: "unconfirmed",
      provider_family: "customized",
      display_state: "pending",
      statement_period: "202606",
      // Production customized rows carry bunkatsuYaku `0`.
      payment_type: "0",
      provider_sale_code: "5",
    });
    // SC04: an installment slice keeps its usage, payment and 今回回数 apart.
    expect(view(world.confirmed202605.observations[1]!)).toMatchObject({
      source_id: "myjcb",
      source_account: "myjcb:conn-a:root",
      provider_status: "confirmed",
      provider_family: "confirmed",
      display_state: "posted",
      statement_period: "202605",
      snapshot_unit: "conn-a",
      // The combined ご利用先など／支払区分 cell, merchant and payment type together.
      payment_type: "架空店舗H 分割",
      usage_amount_text: "12,000",
      payment_amount_text: "4,000",
      installment_count_text: "1",
      provider_sale_code: null,
    });
    // The provider period label is returned verbatim; normalizing it is the domain's job.
    expect(view(world.confirmed202604.observations[0]!).statement_period).toBe(
      "2026年4月お支払い分",
    );
    expect(view(world.unconfirmed.observations[1]!)).toMatchObject({
      provider_status: "unconfirmed",
      provider_family: "unconfirmed",
      display_state: "pending",
      statement_period: "202607",
      usage_amount_text: "300",
      payment_amount_text: "300",
      installment_count_text: null,
    });
  });

  test("identical Vpass rows on two pages of one capture are two keys and two current rows", () => {
    // The Vpass parser counts repeated rows per page artifact, so before
    // vpass-statement-page@1.2.0 an identical row on two pages of one
    // customized capture carried one external id and step 4 kept only the
    // later observation. A page after the first now names itself in the id:
    // two keys, both current, exactly the rows the Transactions page lists.
    const store = new CardStore();
    const run = store.run("vpass");
    const binding = store.bind(run, "card-001", TOKEN_A);
    const same: UsageRow = {
      date: "26/05/03",
      merchant: "架空店舗A",
      amount: "500",
      paymentType: "0",
    };
    const pages = [
      store.vpassPage({
        run,
        card: "card-001",
        month: "202605",
        family: "customized",
        fetchedAt: "2026-05-10T00:00:00.000Z",
        rows: [same],
      }),
      store.vpassPage({
        run,
        card: "card-001",
        month: "202605",
        page: "answer-001",
        family: "customized",
        fetchedAt: "2026-05-10T00:00:00.000Z",
        rows: [same],
      }),
    ];
    for (const parsed of pages)
      store.identify(parsed, vpassCard(TOKEN_A, "acct-card-a"), {
        version: 2,
        bindingArtifact: binding,
        token: TOKEN_A,
      });
    const observations = pages.flatMap((page) => page.observations);
    const shown = transactions(store.db).sort((left, right) => left.id - right.id);
    expect(shown.map((row) => row.id)).toEqual(observations);
    // Same row content, so the same fingerprint; only the later page's segment differs.
    const first = shown[0]!.external_id!;
    const later = shown[1]!.external_id!;
    expect(later).toBe(first.replace(/:0$/u, ":answer-001:0"));
    expect(first).toMatch(/^vpass:card-001:202605:customized:[0-9a-f]{32}:0$/u);

    const rows = usage(store.db);
    expect(ids(rows)).toEqual(observations);
    expect(rows.map((row) => row.external_id)).toEqual([first, later]);
    expect(new Set(rows.map((row) => row.recognition_key)).size).toBe(2);
    expect(rows.map((row) => [row.account_id, row.display_state, row.coefficient])).toEqual([
      ["acct-card-a", "pending", "-500"],
      ["acct-card-a", "pending", "-500"],
    ]);
  });

  test("a month that flips family under a new card ordinal leaves no pending row current", () => {
    // Why the Vpass slot is the statement month alone: the customized
    // (pending) capture sits under card-001, the web (posted) capture of the
    // same month under card-002, so step 2 keeps both. A slot that also held
    // the provider state would keep the stale pending row current next to the
    // posted one.
    const store = new CardStore();
    const card = vpassCard(TOKEN_A, "acct-card-a");
    const may = store.run("vpass");
    const pending = store.vpassPage({
      run: may,
      card: "card-001",
      month: "202605",
      family: "customized",
      fetchedAt: "2026-05-10T00:00:00.000Z",
      rows: [{ date: "26/05/03", merchant: "架空店舗A", amount: "1,200", paymentType: "0" }],
    });
    store.identify(pending, card, {
      version: 2,
      bindingArtifact: store.bind(may, "card-001", TOKEN_A),
      token: TOKEN_A,
    });
    const june = store.run("vpass");
    const binding = store.bind(june, "card-002", TOKEN_A);
    const posted = store.vpassPage({
      run: june,
      card: "card-002",
      month: "202605",
      family: "web",
      fetchedAt: "2026-06-10T00:00:00.000Z",
      rows: [{ date: "26/05/03", merchant: "架空店舗A", amount: "1,234", paymentType: "1" }],
    });
    // Until identity runs for the new ordinal its rows resolve to no account,
    // so they cannot shadow anything yet: both captures are current.
    expect(usage(store.db).map((row) => [row.observation_id, row.account_id])).toEqual([
      [pending.observations[0]!, "acct-card-a"],
      [posted.observations[0]!, null],
    ]);
    store.identify(posted, card, { version: 2, bindingArtifact: binding, token: TOKEN_A });
    expect(
      usage(store.db).map((row) => [row.observation_id, row.display_state, row.snapshot_unit]),
    ).toEqual([[posted.observations[0]!, "posted", "card-002"]]);
    // The Transactions page knows no accounts and still lists both ordinals.
    expect(cardTransactionIds(store.db)).toEqual([...pending.observations, ...posted.observations]);
  });

  test("a MyJCB confirmed capture never retires the unconfirmed capture; a newer unconfirmed one does", () => {
    // Plan §4: stale unconfirmed snapshots coexist with confirmed ones. The
    // states are separate slots, reported as pending and posted, never summed.
    const store = new CardStore();
    const root = myjcbRoot("conn-a", "acct-jcb");
    const usageRow: UsageRow = {
      date: "2026/05/10",
      merchant: "架空店舗I",
      amount: "800",
      paymentType: "1回払",
      other: "800",
    };
    const pending = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 0,
      state: "unconfirmed",
      period: "202606",
      fetchedAt: "2026-05-20T00:00:00.000Z",
      rows: [usageRow],
    });
    store.identify(pending, root, { version: 1 });
    const posted = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "202606",
      fetchedAt: "2026-06-12T00:00:00.000Z",
      rows: [usageRow],
    });
    store.identify(posted, root, { version: 1 });
    expect(usage(store.db).map((row) => [row.observation_id, row.display_state])).toEqual([
      [pending.observations[0]!, "pending"],
      [posted.observations[0]!, "posted"],
    ]);
    // An empty newer unconfirmed capture is a complete snapshot of "nothing pending".
    store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 0,
      state: "unconfirmed",
      period: "202607",
      fetchedAt: "2026-06-20T00:00:00.000Z",
      rows: [],
    });
    expect(ids(usage(store.db))).toEqual(posted.observations);
    expect(ids(usage(store.db))).toEqual(cardTransactionIds(store.db));
  });

  test("a relative MyJCB label comes back verbatim beside its own capture time, never resolved here", () => {
    // relative-statement-period-v1 (packages/domain/src/relative-period.ts)
    // reads exactly these two columns: the collector's `detailMonth-N` label
    // and the `fetched_at` of the ledger artifact that carries it.
    const store = new CardStore();
    const root = myjcbRoot("conn-a", "acct-jcb");
    const row = (date: string): UsageRow => ({
      date,
      merchant: "架空店舗R",
      amount: "600",
      paymentType: "1回払",
      other: "600",
    });
    const run = store.run("myjcb");
    const pending = store.myjcbLedger({
      run,
      connection: "conn-a",
      detailMonth: 0,
      state: "unconfirmed",
      period: "detailMonth-0",
      fetchedAt: "2026-09-15T15:00:00.000Z",
      rows: [row("2026/09/16")],
    });
    store.identify(pending, root, { version: 1 });
    const closed = store.myjcbLedger({
      run,
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "detailMonth-1",
      fetchedAt: "2026-09-15T15:00:01.000Z",
      rows: [row("2026/09/01")],
    });
    store.identify(closed, root, { version: 1 });
    const rows = usage(store.db);
    const view = (id: number) => rows.find((entry) => entry.observation_id === id)!;
    expect(view(pending.observations[0]!)).toMatchObject({
      display_state: "pending",
      statement_period: "detailMonth-0",
      snapshot_fetched_at: "2026-09-15T15:00:00.000Z",
    });
    expect(view(closed.observations[0]!)).toMatchObject({
      display_state: "posted",
      statement_period: "detailMonth-1",
      snapshot_fetched_at: "2026-09-15T15:00:01.000Z",
    });
    // What the domain derives from them: the capture is 2026-09-16 00:00 in
    // Tokyo (the 15th in UTC), so position 0 is the cycle paid in November
    // and position 1 the one paid in October.
    expect(
      rows.map((entry) =>
        resolveRelativePeriod({
          sourceId: entry.source_id,
          label: entry.statement_period,
          fetchedAt: entry.snapshot_fetched_at,
        }),
      ),
    ).toEqual(
      rows.map((entry) =>
        entry.observation_id === pending.observations[0] ? "2026-11" : "2026-10",
      ),
    );
  });

  test("identity equals the named views for every mapping status and policy fallback", () => {
    const store = new CardStore();
    const run = store.run("vpass");
    const page = (card: string): Parsed =>
      store.vpassPage({
        run,
        card,
        month: "202605",
        family: "web",
        fetchedAt: "2026-06-10T00:00:00.000Z",
        rows: [{ date: "26/05/03", merchant: "架空店舗A", amount: "2,000", paymentType: "1" }],
      });
    const perRun = (card: string) => ({
      ref: `sa-${card}-run-${run}`,
      reference: [`vpass:${card}`, "fetch-run", String(run)],
      account: `acct-${card}-run-${run}`,
      status: "unresolved" as const,
    });
    // card-001: v1 and v2 sealed, so v2 (the binding family) wins; its mapping
    // is then superseded by a manual `identified` revision.
    const bindingA = store.bind(run, "card-001", TOKEN_A);
    const bound = page("card-001");
    store.identify(bound, perRun("card-001"), { version: 1 });
    const cardA = vpassCard(TOKEN_A, "acct-card-a");
    store.identify(bound, cardA, { version: 2, bindingArtifact: bindingA, token: TOKEN_A });
    store.mapAccount({ ...cardA, account: "acct-card-a-reviewed", status: "identified" }, "manual");
    // card-002: the v2 run is not sealed, so the sealed v1 run organizes it.
    const bindingB = store.bind(run, "card-002", TOKEN_B);
    const unsealed = page("card-002");
    store.identify(unsealed, perRun("card-002"), { version: 1 });
    store.identify(
      unsealed,
      vpassCard(TOKEN_B, "acct-card-b"),
      { version: 2, bindingArtifact: bindingB, token: TOKEN_B },
      false,
    );
    // card-003: the v2 run was sealed, then its binding run was excluded, so
    // `eligible_identity_runs` drops it and the v1 run organizes it again.
    const bindingC = store.bind(run, "card-003", TOKEN_C);
    const excluded = page("card-003");
    store.identify(excluded, perRun("card-003"), { version: 1 });
    store.identify(excluded, vpassCard(TOKEN_C, "acct-card-c"), {
      version: 2,
      bindingArtifact: bindingC,
      token: TOKEN_C,
    });
    const beforeExclusion = usage(store.db).find(
      (row) => row.observation_id === excluded.observations[0],
    );
    expect(beforeExclusion?.policy_family).toBe("vpass-card-binding");
    store.excludeBinding(bindingC);
    // card-004: never identified.
    const none = page("card-004");
    const ledger = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "202605",
      fetchedAt: "2026-06-12T00:00:00.000Z",
      rows: [{ date: "2026/04/20", merchant: "架空店舗G", amount: "1,000", paymentType: "1回払" }],
    });
    store.identify(ledger, myjcbRoot("conn-a", "acct-jcb"), { version: 1 });

    const rows = usage(store.db);
    const view = (parsed: Parsed) =>
      rows.find((row) => row.observation_id === parsed.observations[0])!;
    const identity = (row: CurrentCardUsageRow) => [
      row.account_id,
      row.account_status,
      row.policy_version,
      row.policy_family,
    ];
    expect(identity(view(bound))).toEqual([
      "acct-card-a-reviewed",
      "identified",
      2,
      "vpass-card-binding",
    ]);
    expect(identity(view(unsealed))).toEqual([
      `acct-card-002-run-${run}`,
      "unresolved",
      1,
      "identity-default",
    ]);
    expect(identity(view(excluded))).toEqual([
      `acct-card-003-run-${run}`,
      "unresolved",
      1,
      "identity-default",
    ]);
    expect(identity(view(none))).toEqual([null, null, null, null]);
    expect(identity(view(ledger))).toEqual(["acct-jcb", "aggregate", 1, "identity-default"]);
    expectNamedIdentity(store.db, rows);
  });

  test("a capture from a partial run is organized when its own unit succeeded, under the parse gate's rule", () => {
    // MyJCB `credit-ledger` is unit-scoped (migration 0094), so the parse gate
    // admits its artifact from a partial run when the artifact's own fetch
    // unit succeeded; identity (0118) reads it under the same rule. Read
    // directly: the frozen comparison text keeps the whole-run identity rule.
    const store = new CardStore();
    const ledger = (run: number, connection: string, account: string): Parsed => {
      const parsed = store.myjcbLedger({
        run,
        connection,
        detailMonth: 1,
        state: "confirmed",
        period: "202605",
        fetchedAt: "2026-06-12T00:00:00.000Z",
        rows: [
          { date: "2026/04/20", merchant: "架空店舗G", amount: "1,000", paymentType: "1回払" },
        ],
      });
      store.identify(parsed, myjcbRoot(connection, account), { version: 1 });
      return parsed;
    };
    const unit = (run: number, key: string, outcome: "success" | "failure"): number => {
      const id = Number(
        store.db.run(
          "INSERT INTO fetch_units(fetch_run_id,unit_key,unit_kind) VALUES(?,?,'connection')",
          [run, key],
        ).lastInsertRowid,
      );
      store.db.run("INSERT INTO fetch_unit_reports VALUES(?,'terminal',?,NULL)", [id, outcome]);
      return id;
    };
    // Run A: conn-a's unit succeeded, its sibling failed, so the run is partial.
    const runA = store.run("myjcb");
    const organized = ledger(runA, "conn-a", "acct-jcb-a");
    store.db.run("UPDATE fetch_artifacts SET fetch_unit_id=? WHERE id=?", [
      unit(runA, "conn-a", "success"),
      organized.artifact,
    ]);
    unit(runA, "conn-sibling", "failure");
    // Run B: the artifact's own unit failed, so it is neither current nor organized.
    const runB = store.run("myjcb");
    const failed = ledger(runB, "conn-b", "acct-jcb-b");
    store.db.run("UPDATE fetch_artifacts SET fetch_unit_id=? WHERE id=?", [
      unit(runB, "conn-b", "failure"),
      failed.artifact,
    ]);
    expect(
      store.db
        .query("SELECT id, status FROM observation_fetch_runs WHERE id IN (?,?) ORDER BY id")
        .all(runA, runB),
    ).toEqual([
      { id: runA, status: "partial" },
      { id: runB, status: "partial" },
    ]);

    const page = currentCardUsageSql({ afterId: 0, limit: CARD_USAGE_PAGE_LIMIT });
    const rows = store.db.query(page.sql).all(...(page.args as never[])) as CurrentCardUsageRow[];
    expect(ids(rows)).toEqual(organized.observations);
    expect(rows.map((row) => [row.account_id, row.account_status])).toEqual([
      ["acct-jcb-a", "aggregate"],
    ]);
    expectNamedIdentity(store.db, rows);
  });

  test("provider extras are NULL, never an error, for malformed, non-text, empty or oversized values", () => {
    const store = new CardStore();
    const run = store.run("vpass");
    const binding = store.bind(run, "card-001", TOKEN_A);
    const page = store.vpassPage({
      run,
      card: "card-001",
      month: "202605",
      family: "customized",
      fetchedAt: "2026-05-10T00:00:00.000Z",
      rows: [{ date: "26/05/03", merchant: "架空店舗A", amount: "2,000", paymentType: "0" }],
    });
    store.identify(page, vpassCard(TOKEN_A, "acct-card-a"), {
      version: 2,
      bindingArtifact: binding,
      token: TOKEN_A,
    });
    const customized = (row: Record<string, unknown>, kogane: Record<string, unknown> = {}) =>
      JSON.stringify({ ...row, _kogane: { statementFamily: "customized", ...kogane } });
    const malformed = store.appendRow(page, {
      externalId: "synthetic-malformed",
      extraJson: '{"_kogane":{"statementFamily":"customized"',
    });
    const oversized = store.appendRow(page, {
      externalId: "synthetic-oversized",
      extraJson: customized(
        { bunkatsuYaku: "x".repeat(CARD_USAGE_TEXT_BOUND + 1) },
        { statementMonth: 202605, providerSaleCode: "" },
      ),
    });
    const atBound = store.appendRow(page, {
      externalId: "synthetic-at-bound",
      extraJson: customized({ bunkatsuYaku: "y".repeat(CARD_USAGE_TEXT_BOUND) }),
    });
    // Rows without an external id have no key and are never merged.
    const keyless = [
      store.appendRow(page, { externalId: null, extraJson: "{}" }),
      store.appendRow(page, { externalId: null, extraJson: "{}" }),
    ];

    const rows = usage(store.db);
    expect(ids(rows)).toEqual([...page.observations, malformed, oversized, atBound, ...keyless]);
    const view = (id: number) => rows.find((row) => row.observation_id === id)!;
    const extras = (row: CurrentCardUsageRow) => [
      row.provider_family,
      row.statement_period,
      row.payment_type,
      row.provider_sale_code,
    ];
    expect(extras(view(page.observations[0]!))).toEqual(["customized", "202605", "0", "5"]);
    expect(extras(view(malformed))).toEqual([null, null, null, null]);
    expect(extras(view(oversized))).toEqual(["customized", null, null, null]);
    expect(view(atBound).payment_type).toBe("y".repeat(CARD_USAGE_TEXT_BOUND));
    for (const id of keyless) expect(view(id).recognition_key).toBeNull();
  });
});

describe("a MyJCB statement is one snapshot slot wherever its position moved", () => {
  /**
   * One page of current usage. The shipped text keeps its one-slot rules, so
   * the differential is against it with the statement-slot rules substituted.
   */
  function current(db: Database): CurrentCardUsageRow[] {
    return usage(db);
  }
  const root = myjcbRoot("conn-a", "acct-jcb");
  const purchase: UsageRow = {
    date: "2026/08/20",
    merchant: "架空店舗V",
    amount: "1,500",
    paymentType: "1回払",
    other: "1,500",
  };
  const later: UsageRow = { ...purchase, date: "2026/09/20", merchant: "架空店舗W", amount: "300" };
  const externalId = (db: Database, id: number): string =>
    (
      db.query("SELECT external_id FROM transaction_observations WHERE id = ?").get(id) as {
        external_id: string;
      }
    ).external_id;

  test("the month reading equals relative-statement-period-v1 and reads the absolute shapes", () => {
    const db = new Database(":memory:");
    const read = (period: string, fetchedAt: string | null): string | null =>
      (
        db.query(`SELECT ${myjcbStatementMonth("?1", "?2")} AS month`).get(period, fetchedAt) as {
          month: string | null;
        }
      ).month;
    // Every seventh hour for a year, across both sides of the 15th and a year end.
    const end = Date.parse("2027-01-10T00:00:00.000Z");
    for (let at = Date.parse("2025-12-01T00:00:00.000Z"); at < end; at += 7 * 3_600_000)
      for (const label of ["detailMonth-0", "detailMonth-1", "detailMonth-2", "detailMonth-10"]) {
        const fetchedAt = new Date(at).toISOString();
        expect(read(label, fetchedAt)).toBe(
          resolveRelativePeriod({ sourceId: "myjcb", label, fetchedAt }),
        );
      }
    expect(read("detailMonth-1", null)).toBeNull();
    // The edges, named: the JST day boundary, the 15th/16th switch to the
    // millisecond, and both year wraps of P0 and of P0 - 1.
    for (const [fetchedAt, zero, one] of [
      ["2026-09-15T14:59:59.999Z", "2026-10", "2026-09"],
      ["2026-09-15T15:00:00.000Z", "2026-11", "2026-10"],
      ["2026-09-15T23:59:59+09:00", "2026-10", "2026-09"],
      ["2026-12-31T14:59:59.999Z", "2027-02", "2027-01"],
      ["2026-12-31T15:00:00.000Z", "2027-02", "2027-01"],
      ["2026-11-15T15:00:00.000Z", "2027-01", "2026-12"],
      ["2026-12-14T15:00:00.000Z", "2027-01", "2026-12"],
      ["2026-12-15T15:00:00.000Z", "2027-02", "2027-01"],
      ["2026-12-31T15:00:00.000Z", "2027-02", "2027-01"],
      ["2027-01-10T00:00:00.000Z", "2027-02", "2027-01"],
      ["2025-12-31T15:00:00.000Z", "2026-02", "2026-01"],
    ] as const) {
      expect([read("detailMonth-0", fetchedAt), read("detailMonth-1", fetchedAt)]).toEqual([
        zero,
        one,
      ]);
      for (const label of ["detailMonth-0", "detailMonth-1"])
        expect(read(label, fetchedAt)).toBe(
          resolveRelativePeriod({ sourceId: "myjcb", label, fetchedAt }),
        );
    }
    // D1 refuses a LIKE or GLOB pattern over 50 bytes ("pattern too complex").
    for (const sql of [CURRENT_CARD_USAGE_SQL, transactionsSql({}, 0).sql])
      for (const [, pattern] of sql.matchAll(/(?:GLOB|LIKE) '([^']*)'/gu))
        expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(50);
    for (const [label, month] of [
      ["2026-09", "2026-09"],
      ["202609", "2026-09"],
      ["2026年9月", "2026-09"],
      ["2026年9月お支払い分", "2026-09"],
      ["2026年10月お支払い分", "2026-10"],
      ["２０２６年 ９月お支払い分", "2026-09"],
      ["2026-13", null],
      ["202600", null],
      ["2026年0月", null],
      ["2026年13月お支払い分", null],
      ["令和8年9月", null],
    ] as const)
      expect(read(label, "2026-09-26T00:00:00.000Z")).toBe(month);
  });

  test("a statement captured at position 1 and later at position 2 is current once, from its newest capture", () => {
    const store = new CardStore();
    // 2026-09-26: the statement paid in October is position 1; the page names it.
    const first = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-09-26T00:00:00.000Z",
      rows: [purchase],
    });
    store.identify(first, root, { version: 1 });
    expect(ids(current(store.db))).toEqual(first.observations);
    // 2026-10-26: November's statement is position 1, October's position 2.
    const run = store.run("myjcb");
    const november = store.myjcbLedger({
      run,
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "2026-11",
      fetchedAt: "2026-10-26T00:00:00.000Z",
      rows: [later],
    });
    const moved = store.myjcbLedger({
      run,
      connection: "conn-a",
      detailMonth: 2,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-10-26T00:00:01.000Z",
      rows: [purchase],
    });
    store.identify(november, root, { version: 1 });
    store.identify(moved, root, { version: 1 });
    const rows = current(store.db);
    expect(ids(rows)).toEqual([...november.observations, ...moved.observations]);
    // The moved row keeps its external id: the period, not the position, is in its fingerprint.
    expect(externalId(store.db, moved.observations[0]!)).toBe(
      externalId(store.db, first.observations[0]!),
    );
    expect(ids(rows)).toEqual(cardTransactionIds(store.db));
  });

  test("a relative position-1 capture from before the collector named months is the statement it resolves to", () => {
    const store = new CardStore();
    const legacy = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "detailMonth-1",
      fetchedAt: "2026-09-26T00:00:00.000Z",
      rows: [purchase],
    });
    store.identify(legacy, root, { version: 1 });
    expect(ids(current(store.db))).toEqual(legacy.observations);
    // The same statement a month later at position 2, named by its page: one
    // slot (2026-10), so only the newer capture is current. Its row has a new
    // external id, once, because its label is new.
    const moved = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 2,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-10-26T00:00:00.000Z",
      rows: [purchase],
    });
    store.identify(moved, root, { version: 1 });
    expect(ids(current(store.db))).toEqual(moved.observations);
    expect(externalId(store.db, moved.observations[0]!)).not.toBe(
      externalId(store.db, legacy.observations[0]!),
    );
    expect(ids(current(store.db))).toEqual(cardTransactionIds(store.db));
  });

  test("a confirmed position no rule places is never current, so no statement is current twice", () => {
    const store = new CardStore();
    const resolved = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 1,
      state: "confirmed",
      period: "detailMonth-1",
      fetchedAt: "2026-09-26T00:00:00.000Z",
      rows: [purchase],
    });
    store.identify(resolved, root, { version: 1 });
    // The same statement at position 2 under a relative label a month on.
    // With one slot per position both captures were current: one purchase twice.
    const unplaced = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 2,
      state: "confirmed",
      period: "detailMonth-2",
      fetchedAt: "2026-10-26T00:00:00.000Z",
      rows: [purchase],
    });
    store.identify(unplaced, root, { version: 1 });
    expect(ids(current(store.db))).toEqual(resolved.observations);
    expect(ids(current(store.db))).toEqual(cardTransactionIds(store.db));
    // A pending capture is its own statement's slot beside it.
    const pending = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-a",
      detailMonth: 0,
      state: "unconfirmed",
      period: "detailMonth-0",
      fetchedAt: "2026-10-26T00:00:02.000Z",
      rows: [later],
    });
    store.identify(pending, root, { version: 1 });
    expect(ids(current(store.db))).toEqual([...resolved.observations, ...pending.observations]);
  });
});

describe("two pending MyJCB statements are two slots (ADR 0016)", () => {
  /**
   * One page of current usage, checked against the shipped text with the
   * statement-slot rules substituted (the shipped text keeps one pending slot).
   */
  function current(db: Database): number[] {
    return ids(usage(db));
  }
  /** The current MyJCB ledger captures (artifact ids), as both reads compose them. */
  function snapshots(db: Database): number[] {
    return (
      db
        .query(
          `WITH ${MYJCB_LEDGER_SNAPSHOT_CTES} SELECT fetch_artifact_id FROM current_myjcb_snapshots ORDER BY 1`,
        )
        .all() as { fetch_artifact_id: number }[]
    ).map((row) => row.fetch_artifact_id);
  }
  /** Current usage and the Transactions page agree on the MyJCB rows. */
  function both(db: Database): number[] {
    const rows = current(db);
    expect(rows).toEqual(cardTransactionIds(db));
    return rows;
  }
  const root = myjcbRoot("conn-a", "acct-jcb");
  const usageRow = (date: string, merchant: string, amount: string): UsageRow => ({
    date,
    merchant,
    amount,
    paymentType: "1回払",
    other: amount,
  });
  /** Usage in the cycle closed on 2026-09-15, paid in 2026-10. */
  const closedCycle = usageRow("2026/09/05", "架空店舗M", "1,200");
  /** Usage in the cycle accumulating from 2026-09-16, paid in 2026-11. */
  const openCycle = usageRow("2026/09/18", "架空店舗N", "400");
  const openLater = usageRow("2026/09/21", "架空店舗O", "250");

  function ledger(
    store: CardStore,
    input: {
      run?: number;
      detailMonth: number;
      state?: "confirmed" | "unconfirmed";
      period?: string;
      fetchedAt: string;
      rows: readonly UsageRow[];
      publication?: "published" | "unpublished";
      /** Default conn-a; conn-b resolves to the same account once `sameAccount` mapped it. */
      connection?: "conn-a" | "conn-b";
    },
  ): Parsed {
    const connection = input.connection ?? "conn-a";
    const parsed = store.myjcbLedger({
      run: input.run ?? store.run("myjcb"),
      connection,
      detailMonth: input.detailMonth,
      state: input.state ?? "unconfirmed",
      period: input.period ?? `detailMonth-${input.detailMonth}`,
      fetchedAt: input.fetchedAt,
      rows: input.rows,
      ...(input.publication === undefined ? {} : { publication: input.publication }),
    });
    if (parsed.observations.length > 0)
      store.identify(parsed, connection === "conn-a" ? root : connB, { version: 1 });
    return parsed;
  }
  const connB = { ...myjcbRoot("conn-b", "acct-jcb-b"), account: "acct-jcb" };
  /** A reviewed mapping resolves connection B to connection A's account. */
  function sameAccount(store: CardStore): void {
    store.mapAccount(myjcbRoot("conn-b", "acct-jcb-b"));
    store.mapAccount(connB, "manual");
  }
  /** One run on a JST day from the 16th: position 0 is paid in 2026-11, position 1 in 2026-10. */
  function twoPending(store: CardStore, fetchedAt: string, open: readonly UsageRow[]) {
    const run = store.run("myjcb");
    const zero = ledger(store, { run, detailMonth: 0, fetchedAt, rows: open });
    const one = ledger(store, {
      run,
      detailMonth: 1,
      fetchedAt: fetchedAt.replace(".000Z", ".500Z"),
      rows: [closedCycle],
    });
    return { zero, one };
  }

  test("both pending statements of one capture day are current; the shared slot kept only the newer", () => {
    const store = new CardStore();
    const { zero, one } = twoPending(store, "2026-09-20T00:00:00.000Z", [openCycle]);
    expect(snapshots(store.db)).toEqual([zero.artifact, one.artifact]);
    expect(both(store.db)).toEqual([...zero.observations, ...one.observations]);
    // The shipped text: one unconfirmed slot per connection, so only position 1.
    const page = currentCardUsageSql({ afterId: 0, limit: CARD_USAGE_PAGE_LIMIT });
    expect(
      ids(
        store.db
          .query(LEGACY_CURRENT_CARD_USAGE_SQL)
          .all(...(page.args as never[])) as CurrentCardUsageRow[],
      ),
    ).toEqual(one.observations);
  });

  test("a later capture of one pending statement replaces only that one", () => {
    const store = new CardStore();
    const { zero, one } = twoPending(store, "2026-09-20T00:00:00.000Z", [openCycle]);
    // The next day only position 0 is published so far: it replaces position
    // 0's capture, and position 1's pending statement stays current.
    const next = ledger(store, {
      detailMonth: 0,
      fetchedAt: "2026-09-21T00:00:00.000Z",
      rows: [openCycle, openLater],
    });
    expect(snapshots(store.db)).toEqual([one.artifact, next.artifact]);
    expect(both(store.db)).toEqual([...one.observations, ...next.observations]);
    expect(zero.observations.some((id) => current(store.db).includes(id))).toBe(false);
  });

  test("a statement's confirmed capture ends its pending one; the other pending statement stays", () => {
    const store = new CardStore();
    const { one } = twoPending(store, "2026-09-20T00:00:00.000Z", [openCycle]);
    // 2026-09-25: the closed cycle is confirmed and named by its page.
    const run = store.run("myjcb");
    const zero = ledger(store, {
      run,
      detailMonth: 0,
      fetchedAt: "2026-09-25T00:00:00.000Z",
      rows: [openCycle, openLater],
    });
    const confirmed = ledger(store, {
      run,
      detailMonth: 1,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-09-25T00:00:00.500Z",
      rows: [closedCycle],
    });
    expect(snapshots(store.db)).toEqual([zero.artifact, confirmed.artifact]);
    const rows = both(store.db);
    expect(rows).toEqual([...zero.observations, ...confirmed.observations]);
    // Never the pending and the confirmed capture of one statement together.
    for (const id of one.observations) expect(rows).not.toContain(id);
  });

  test("an older capture of a position is not current, even where the rule resolves it to another month", () => {
    const store = new CardStore();
    // 2026-09-15 (JST): position 0 resolves to 2026-10.
    const fifteenth = ledger(store, {
      detailMonth: 0,
      fetchedAt: "2026-09-15T00:00:00.000Z",
      rows: [closedCycle],
    });
    expect(both(store.db)).toEqual(fifteenth.observations);
    // 2026-09-16 (JST) resolves position 0 to 2026-11. Had the provider not
    // moved position 0 to the next cycle yet (the 16th is not verified), this
    // capture still shows the same statement and rows: the older capture of
    // the position is not current, so the rows are never current twice.
    const sixteenth = ledger(store, {
      detailMonth: 0,
      fetchedAt: "2026-09-16T00:00:00.000Z",
      rows: [closedCycle],
    });
    expect(snapshots(store.db)).toEqual([sixteenth.artifact]);
    expect(both(store.db)).toEqual(sixteenth.observations);
  });

  test("a statement captured at position 0 and then at position 1 is current once, from its newer capture", () => {
    const store = new CardStore();
    const fifteenth = ledger(store, {
      detailMonth: 0,
      fetchedAt: "2026-09-15T00:00:00.000Z",
      rows: [closedCycle],
    });
    // 2026-09-16: position 1 is published, position 0 not yet. Position 0 of
    // the 15th is still its position's newest capture, but position 1 of the
    // 16th is the same statement (2026-10) and newer, so only it is current.
    const run = store.run("myjcb");
    ledger(store, {
      run,
      detailMonth: 0,
      fetchedAt: "2026-09-16T00:00:00.000Z",
      rows: [openCycle],
      publication: "unpublished",
    });
    const one = ledger(store, {
      run,
      detailMonth: 1,
      fetchedAt: "2026-09-16T00:00:00.500Z",
      rows: [closedCycle],
    });
    expect(snapshots(store.db)).toEqual([one.artifact]);
    const rows = both(store.db);
    expect(rows).toEqual(one.observations);
    for (const id of fifteenth.observations) expect(rows).not.toContain(id);
  });

  test("a pending statement of a replaced connection is not current beside the new connection's", () => {
    const store = new CardStore();
    const connB = myjcbRoot("conn-b", "acct-jcb-b");
    const old = ledger(store, {
      detailMonth: 1,
      fetchedAt: "2026-09-20T00:00:00.500Z",
      rows: [closedCycle],
    });
    // The account's new connection shows the same position confirmed: the old
    // connection's pending capture of that position is not current.
    store.mapAccount(connB);
    store.mapAccount({ ...connB, account: "acct-jcb" }, "manual");
    const replacement = store.myjcbLedger({
      run: store.run("myjcb"),
      connection: "conn-b",
      detailMonth: 1,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-09-25T00:00:00.000Z",
      rows: [closedCycle],
    });
    store.identify(replacement, { ...connB, account: "acct-jcb" }, { version: 1 });
    const rows = current(store.db);
    expect(rows).toEqual(replacement.observations);
    for (const id of old.observations) expect(rows).not.toContain(id);
  });

  test("two connections of one account: one run keeps both, and a newer run of a position ends only that position of the other", () => {
    const store = new CardStore();
    sameAccount(store);
    const run = store.run("myjcb");
    const fetchedAt = "2026-09-20T00:00:00.000Z";
    const zeroA = ledger(store, { run, detailMonth: 0, fetchedAt, rows: [openCycle] });
    const oneA = ledger(store, {
      run,
      detailMonth: 1,
      fetchedAt: "2026-09-20T00:00:00.500Z",
      rows: [closedCycle],
    });
    const zeroB = ledger(store, {
      run,
      connection: "conn-b",
      detailMonth: 0,
      fetchedAt: "2026-09-20T00:00:01.000Z",
      rows: [openLater],
    });
    // One run is one representation: every unit it captured is current.
    expect(current(store.db)).toEqual([
      ...zeroA.observations,
      ...oneA.observations,
      ...zeroB.observations,
    ]);
    // 2026-09-25: a run of connection B alone shows position 1 confirmed. It
    // ends connection A's pending position 1 (another slot, so only the
    // position rule does), and neither connection's position 0.
    const confirmedB = ledger(store, {
      connection: "conn-b",
      detailMonth: 1,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-09-25T00:00:00.000Z",
      rows: [closedCycle],
    });
    expect(current(store.db)).toEqual([
      ...zeroA.observations,
      ...zeroB.observations,
      ...confirmedB.observations,
    ]);
  });

  test("a capture without a statement state is not pending, so the account position rule leaves it", () => {
    const store = new CardStore();
    sameAccount(store);
    const stateless = ledger(store, {
      detailMonth: 1,
      state: "confirmed",
      period: "2026-09",
      fetchedAt: "2026-08-20T00:00:00.000Z",
      rows: [closedCycle],
    });
    // Metadata is append-only; this test alone rewrites it to draw a NULL state.
    store.db.exec("DROP TRIGGER observation_artifact_metadata_no_update");
    store.db.run(
      "UPDATE observation_artifact_metadata SET statement_state=NULL WHERE fetch_artifact_id=?",
      [stateless.artifact],
    );
    const newer = ledger(store, {
      connection: "conn-b",
      detailMonth: 1,
      state: "confirmed",
      period: "2026-10",
      fetchedAt: "2026-09-25T00:00:00.000Z",
      rows: [openCycle],
    });
    // As before ADR 0016: its own slot, newest there, and no pending rule applies.
    expect(current(store.db)).toEqual([...stateless.observations, ...newer.observations]);
  });

  test("limit: with a wrong switch day, a position-0 publication lag keeps one statement current twice until position 0 is published", () => {
    const store = new CardStore();
    // Suppose the provider moved position 0 to the next cycle on the 17th, not
    // the 16th the rule assumes. The capture of the 16th still shows the closed
    // cycle at position 0, and the rule keys it by the next month.
    const sixteenth = ledger(store, {
      detailMonth: 0,
      fetchedAt: "2026-09-16T00:00:00.000Z",
      rows: [closedCycle],
    });
    // The 17th: position 1 (the closed cycle) is published, position 0 not yet.
    const run = store.run("myjcb");
    ledger(store, {
      run,
      detailMonth: 0,
      fetchedAt: "2026-09-17T00:00:00.000Z",
      rows: [openCycle],
      publication: "unpublished",
    });
    const one = ledger(store, {
      run,
      detailMonth: 1,
      fetchedAt: "2026-09-17T00:00:00.500Z",
      rows: [closedCycle],
    });
    // Two positions, two months: the closed cycle is current twice (ADR 0016,
    // consequences). With the right switch day both captures are one month and
    // only the newer is current (the test above).
    expect(current(store.db)).toEqual([...sixteenth.observations, ...one.observations]);
    // Publishing position 0 again ends it.
    const zero = ledger(store, {
      detailMonth: 0,
      fetchedAt: "2026-09-17T01:00:00.000Z",
      rows: [openCycle],
    });
    expect(current(store.db)).toEqual([...one.observations, ...zero.observations]);
  });
});
