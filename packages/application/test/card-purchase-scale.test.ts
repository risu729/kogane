// `GET /api/v2/card-purchases` (src/query/card-purchases.ts) on the scaled card
// store of packages/read-model/test/card-usage-scale-fixture.ts: the complete
// CORE schema, no table statistics (D1 is never analyzed), captures of several
// cards over months and live events written through the guarded recognition
// builder. The page is the one the shipped current card usage query produced,
// and its one pass over current usage starts from the current captures.
// Synthetic values only.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { CURRENT_CARD_USAGE_SQL } from "../../read-model/src/card-usage.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import { STATEMENT_SLOT_CURRENT_CARD_USAGE_SQL } from "../../read-model/test/card-usage-legacy-sql.ts";
import {
  currentRowsDriver,
  explain,
  unboundedScans,
} from "../../read-model/test/card-usage-plan.ts";
import { CI_SCALE, scaledStore } from "../../read-model/test/card-usage-scale-fixture.ts";
import {
  CARD_PURCHASE_LINES_BYTES,
  CARD_PURCHASE_LINES_MAX,
  cardFigures,
  type CardPurchaseLine,
} from "../../domain/src/card-purchase-view.ts";
import { ACCOUNT_LABELS_SQL } from "../src/query/account-labels.ts";
import {
  CARD_PURCHASE_PAGE_SIZE,
  type CardPurchaseLinesQuery,
  CURRENT_SQL,
  CURRENT_WITH_NOTICE_ROWS_SQL,
  queryCardPurchaseCards,
  queryCardPurchaseLines,
  queryCardPurchases,
  SELECTION_SQL,
  USAGE_MONTH_SELECTION_SQL,
} from "../src/query/card-purchases.ts";
import { cardsAddedUp } from "./card-purchase-cards-sum.ts";
import { LEGACY_CURRENT_SQL } from "./card-purchase-current-legacy-sql.ts";

let db: Database;

beforeAll(async () => {
  db = (await scaledStore(CI_SCALE)).store.db;
}, 60_000);

/**
 * Runs every statement as given, or with the shipped current card usage query
 * in its place (with the MyJCB statement-slot rules of ADR 0007 and ADR 0016
 * substituted, card-usage-legacy-sql.ts); `seen` collects the statements as given.
 */
function executor(legacy: boolean, seen: string[] = []): SqlExecutor {
  // A function replacement: the query text is never read for `$` patterns.
  const text = (query: string): string =>
    legacy
      ? query.replaceAll(CURRENT_CARD_USAGE_SQL, () => STATEMENT_SLOT_CURRENT_CARD_USAGE_SQL)
      : query;
  return {
    all: async <T>(query: string, args: readonly unknown[]): Promise<T[]> => {
      seen.push(query);
      return db.query(text(query)).all(...(args as SQLQueryBindings[])) as T[];
    },
    first: async <T>(query: string, args: readonly unknown[]): Promise<T | null> => {
      seen.push(query);
      return (db.query(text(query)).get(...(args as SQLQueryBindings[])) as T | null) ?? null;
    },
  };
}

describe("card purchases on a scaled store without statistics", () => {
  test("the pass over current usage keeps the shipped current keys and count", () => {
    const held = (
      db.query("SELECT DISTINCT recognition_key FROM current_card_purchase_keys").all() as {
        recognition_key: string;
      }[]
    ).map((row) => row.recognition_key);
    const unheld = (
      db.query(`SELECT recognition_key FROM (${CURRENT_CARD_USAGE_SQL})`).all(0, -1) as {
        recognition_key: string | null;
      }[]
    )
      .map((row) => row.recognition_key)
      .filter((key): key is string => key !== null && !held.includes(key));
    expect(unheld.length).toBeGreaterThan(0);
    // Empty, held only, unheld only (a key both on the list and unrecognised),
    // and a mix with a key no row has.
    const lists = [[], held, unheld, [...held.slice(0, 50), ...unheld.slice(0, 5), '["none"]']];
    for (const keys of lists) {
      const json = JSON.stringify(keys);
      const legacy = db.query(LEGACY_CURRENT_SQL).all(0, -1, json) as {
        current_key: string | null;
        unrecognized: number | null;
      }[];
      const rows = db.query(CURRENT_SQL).all(0, -1, json, 3) as {
        recognition_key: string | null;
        on_page: number;
        unrecognized: number;
        unrecognized_total: number;
      }[];
      const keysOf = (values: (string | null)[]) =>
        [...new Set(values.filter((key): key is string => key !== null))].sort();
      expect(
        keysOf(rows.filter((row) => row.on_page === 1).map((row) => row.recognition_key)),
      ).toEqual(keysOf(legacy.map((row) => row.current_key)));
      expect(rows[0]?.unrecognized_total ?? 0).toBe(
        legacy.find((row) => row.current_key === null)!.unrecognized!,
      );
    }
  });

  test("pages equal the ones the shipped current usage query produced", async () => {
    const seen: string[] = [];
    const first = await queryCardPurchases(executor(false, seen));
    // The legacy executor has something to swap, so the comparison is not new against new.
    expect(seen.some((query) => query.includes(CURRENT_CARD_USAGE_SQL))).toBe(true);
    expect(first.items).toHaveLength(CARD_PURCHASE_PAGE_SIZE);
    expect(first.coverage.unrecognizedCurrentRows).toBeGreaterThan(0);
    expect(first.coverage.unrecognizedReasons.counts.length).toBeGreaterThan(0);
    expect(first).toEqual(await queryCardPurchases(executor(true)));
    // The stored period is already `YYYY-MM` (`statementPeriod` in the domain).
    const inputs = [
      { offset: CARD_PURCHASE_PAGE_SIZE },
      { period: first.items[0]!.statementPeriod! },
    ];
    for (const input of inputs) {
      const page = await queryCardPurchases(executor(false), input);
      expect(page.items.length).toBeGreaterThan(0);
      expect(page).toEqual(await queryCardPurchases(executor(true), input));
    }
  });

  test("its pass over current usage starts from the current captures", async () => {
    expect(
      db.query("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").get(),
    ).toEqual({ n: 0 });
    const seen: string[] = [];
    await queryCardPurchases(executor(false, seen));
    const usage = seen.filter((query) => query.includes(CURRENT_CARD_USAGE_SQL));
    expect(usage).toHaveLength(1);
    // The wrapper's own relations: the materialized usage, the page's key list and the
    // ranked unrecognised rows, each read once.
    const steps = explain(db, usage[0]!, [0, -1, "[]", 1000]);
    expect(unboundedScans(steps, ["usage", "u", "json_each", "ranked"])).toEqual([]);
    expect(currentRowsDriver(steps)).toMatch(/^SCAN candidate\b/u);
  });

  test("the pass with the notices' rows returns the same keys, reasons and total, and starts there too", () => {
    const keys = JSON.stringify(
      db
        .query("SELECT DISTINCT recognition_key AS k FROM current_card_purchase_keys LIMIT 50")
        .all()
        .map((row) => (row as { k: string }).k),
    );
    type Row = { notice_row?: number; on_page: number; position: number; unrecognized: number };
    const plain = db.query(CURRENT_SQL).all(0, -1, keys, 3) as Row[];
    const noticed = db
      .query(CURRENT_WITH_NOTICE_ROWS_SQL)
      .all(0, -1, keys, 3, "2026-01-01") as Row[];
    // A recognised row's position is not read; every other column is the same.
    const existing = (rows: Row[]) =>
      rows
        .filter((row) => row.on_page === 1 || (row.unrecognized === 1 && row.position <= 3))
        .map(({ notice_row: _notice, position, ...row }) => ({
          ...row,
          position: row.unrecognized === 1 ? position : null,
        }));
    expect(existing(noticed)).toEqual(existing(plain));
    expect(noticed.some((row) => row.notice_row === 1)).toBe(true);
    const steps = explain(db, CURRENT_WITH_NOTICE_ROWS_SQL, [0, -1, "[]", 1000, "2026-01-01"]);
    expect(unboundedScans(steps, ["usage", "u", "json_each", "ranked", "marked"])).toEqual([]);
    expect(currentRowsDriver(steps)).toMatch(/^SCAN candidate\b/u);
  });

  test("the per-card view (ADR 0125) regroups the page's figures and selection", async () => {
    const sql = executor(false);
    const everything = db.query(SELECTION_SQL).all(null, null, 10_001) as {
      event_id: string;
      usage_date: string;
      statement_period: string | null;
    }[];
    // Every statement period: the page's figures and event count, regrouped by card.
    const periods = [
      ...new Set(everything.flatMap((row) => (row.statement_period ? [row.statement_period] : []))),
    ];
    expect(periods.length).toBeGreaterThan(1);
    let multiCard = false;
    for (const period of periods) {
      const page = await queryCardPurchases(sql, { period });
      const cards = await queryCardPurchaseCards(sql, { period });
      multiCard ||= cards.cards.length > 1;
      expect(cards.events).toBe(page.summary.events);
      expect(cards.totals).toEqual(page.summary.units.map(cardFigures));
      expect(cards.cards.reduce((sum, card) => sum + card.events, 0)).toBe(page.summary.events);
      // The cards added back together in the domain are the page's figures:
      // no event is under two cards or under none (INV03, INV06).
      expect(cards.cardsTruncated).toBe(false);
      expect(cardsAddedUp(cards)).toEqual({
        totals: page.summary.units.map(cardFigures),
        events: page.summary.events,
        unresolved: page.summary.unresolved,
      });
      expect(cards.coverage.unrecognizedCurrentRows).toBe(page.coverage.unrecognizedCurrentRows);
    }
    expect(multiCard).toBe(true);
    // The usage-month selection is the page's selection narrowed by usage date.
    const months = [...new Set(everything.map((row) => row.usage_date.slice(0, 7)))];
    expect(months.length).toBeGreaterThan(1);
    for (const month of months) {
      const narrowed = db.query(USAGE_MONTH_SELECTION_SQL).all(null, month, 10_001);
      expect(narrowed.map((row) => JSON.stringify(row)).sort()).toEqual(
        everything
          .filter((row) => row.usage_date.startsWith(`${month}-`))
          .map((row) => JSON.stringify(row))
          .sort(),
      );
      const answer = await queryCardPurchaseCards(sql, { usageMonth: month });
      expect(answer.events).toBe(
        new Set(
          everything
            .filter((row) => row.usage_date.startsWith(`${month}-`))
            .map((row) => row.event_id),
        ).size,
      );
      expect(cardsAddedUp(answer)).toEqual({
        totals: answer.totals,
        events: answer.events,
        unresolved: answer.unresolved,
      });
    }
    // Without statistics the usage month walks the live revisions exactly as the
    // page's selection does, and the labels are primary-key lookups.
    const steps = (query: string, args: unknown[]) =>
      explain(db, query, args).map((step) => step.detail);
    expect(steps(USAGE_MONTH_SELECTION_SQL, [null, months[0], 10_001])).toEqual(
      steps(SELECTION_SQL, [null, null, 10_001]),
    );
    expect(steps(ACCOUNT_LABELS_SQL, ['["a","b"]']).filter((d) => d.startsWith("SCAN a"))).toEqual(
      [],
    );
  });

  test("the line view (ADR 0125 amendment) lists the page's events of each month, every page bounded", async () => {
    const seen: string[] = [];
    const sql = executor(false, seen);
    const everything = db.query(SELECTION_SQL).all(null, null, 10_001) as {
      event_id: string;
      usage_date: string;
      statement_period: string | null;
      account_id: string;
    }[];
    const walk = async (query: CardPurchaseLinesQuery) => {
      const lines: CardPurchaseLine[] = [];
      let cursor: string | null = null;
      do {
        const page = await queryCardPurchaseLines(sql, {
          ...query,
          ...(cursor === null ? {} : { cursor }),
        });
        expect(page.lines.length).toBeLessThanOrEqual(CARD_PURCHASE_LINES_MAX);
        expect(new TextEncoder().encode(JSON.stringify(page)).length).toBeLessThanOrEqual(
          CARD_PURCHASE_LINES_BYTES,
        );
        lines.push(...page.lines);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return lines;
    };
    // Every statement period: by date, the page's own events in the page's order.
    const periods = [
      ...new Set(everything.flatMap((row) => (row.statement_period ? [row.statement_period] : []))),
    ];
    let paged = false;
    for (const period of periods) {
      const items: string[] = [];
      let offset: number | null = 0;
      while (offset !== null) {
        const page = await queryCardPurchases(sql, { period, offset });
        items.push(...page.items.map((item) => item.eventId));
        offset = page.nextOffset;
      }
      const byDate = await walk({ period });
      paged ||= byDate.length > CARD_PURCHASE_LINES_MAX;
      expect(byDate.map((line) => line.eventId)).toEqual(items);
      // By amount: the same events, none twice.
      const byAmount = (await walk({ period, sort: "amount" })).map((line) => line.eventId);
      expect(byAmount.length).toBe(new Set(byAmount).size);
      expect([...byAmount].sort()).toEqual([...items].sort());
    }
    expect(paged).toBe(true);
    // Every usage month of one account: that account's events with a usage date in it.
    const account = everything[0]!.account_id;
    const months = [...new Set(everything.map((row) => row.usage_date.slice(0, 7)))];
    for (const month of months) {
      const ids = (await walk({ usageMonth: month, account, sort: "amount" })).map(
        (line) => line.eventId,
      );
      expect(ids.sort()).toEqual(
        [
          ...new Set(
            everything
              .filter((row) => row.account_id === account && row.usage_date.startsWith(`${month}-`))
              .map((row) => row.event_id),
          ),
        ].sort(),
      );
    }
    // Without statistics the listed lines' provider rows are keyed reads: no
    // leg, key or observation table is walked.
    const keysQuery = seen.find((query) =>
      query.includes("FROM card_purchase_recognition_keys k"),
    )!;
    const listed = JSON.stringify(
      everything.slice(0, CARD_PURCHASE_LINES_MAX).map((row) => ({
        eventId: row.event_id,
        revision: 1,
      })),
    );
    const keySteps = explain(db, keysQuery, [listed]).map((step) => step.detail);
    expect(
      keySteps.filter((detail) => /^SCAN (?:k|t|card_purchase_recognition_keys)\b/u.test(detail)),
    ).toEqual([]);
    expect(keySteps.some((detail) => /^SEARCH t USING INTEGER PRIMARY KEY/u.test(detail))).toBe(
      true,
    );
  }, 60_000);
});
