// The Vpass statement ranking starts from each card-month's newest captures
// (CORE 0160, ADR 0129's amendment of 2026-12-24) instead of from every
// published statement page. The start may only decide which pages are read,
// never which capture is current, so every read that composes the ranking is
// compared here with the same text reading every published page
// (`beforeVpassSlotStart`, frozen), on random stores drawn to put the newest
// page of a card-month in a capture that is hidden, incomplete, ineligible,
// tied, or another unit's or source's. Synthetic only: the rows carry
// placeholder text and invented months.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CURRENT_CARD_USAGE_SQL } from "../src/card-usage";
import {
  STALE_CARD_PURCHASE_KEYS_SQL,
  UNRECOGNIZED_CARD_USAGE_COUNT_SQL,
} from "../src/card-purchase-keys";
import { CELL_QUALITY_SQL } from "../src/collection-quality";
import {
  transactionsSql,
  undatedTransactionsSql,
  VPASS_STATEMENT_MONTH,
  VPASS_STATEMENT_SNAPSHOT_CTES,
} from "../src/sql";
import { beforeVpassSlotStart } from "./captures-before-index";
import {
  explain,
  PUBLISHED_CAPTURE_SEARCH,
  unboundedScans,
  VPASS_CANDIDATE_SEARCH,
  VPASS_SLOT_SEARCH,
} from "./card-usage-plan";
import { fullCoreSchema } from "./card-usage-scale-fixture";
import { type ArtifactSpec, QualityStore } from "./collection-quality-fixture";

const PARSER = "vpass-statement-page";
const DATASET = "statement-page";
const UNITS = ["card-001", "card-002"] as const;
const MONTHS = ["209904", "209905"] as const;
const SEEDS = Array.from(
  { length: Number(process.env["KOGANE_RANDOM_SEEDS"] ?? 24) },
  (_, index) => index + 1,
);

const CURRENT = "SELECT * FROM current_vpass_snapshots ORDER BY 1, 2, 3, 4";
const RANKING_SQL = `WITH ${VPASS_STATEMENT_SNAPSHOT_CTES} ${CURRENT}`;

beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

function all(db: Database, sql: string, args: readonly unknown[] = []): unknown[] {
  return db.query(sql).all(...(args as SQLQueryBindings[]));
}

function random(seed: number): () => number {
  let state = Math.imul(seed, 104_729) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Publishes a parse of `artifact` with one transaction row (one in three undated), moving the pointer of an earlier one. */
function publish(s: QualityStore, artifact: number): void {
  const previous = s.db
    .query("SELECT parse_run_id AS id FROM published_parse_runs WHERE fetch_artifact_id=?")
    .get(artifact) as { id: number } | null;
  const parse = s.id();
  const version = `1.0.${parse}`;
  s.db
    .query(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2099-06-01','pending','[]')",
    )
    .run(parse, artifact, PARSER, version);
  s.db
    .query(
      `INSERT INTO transaction_observations(parse_run_id,source_account,amount_text,amount_scale,currency,description,as_of,raw_locator,extra_json)
       VALUES(?,'synthetic:card','1',0,'JPY',?,?,'json:$.rows[0]','{}')`,
    )
    .run(parse, `row ${artifact}`, artifact % 3 === 0 ? null : "2099-04-02");
  s.db.query("UPDATE parse_runs SET status='ok' WHERE id=?").run(parse);
  s.db
    .query(
      "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,?,?,'normal','pipeline','parse_ok','2099-06-01')",
    )
    .run(artifact, PARSER, previous?.id ?? null, parse);
  if (previous === null)
    s.db
      .query(
        "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,?,'2099-06-01','normal')",
      )
      .run(artifact, PARSER, parse, version);
  else
    s.db
      .query("UPDATE published_parse_runs SET parse_run_id=?,parser_version=? WHERE parse_run_id=?")
      .run(parse, version, previous.id);
}

function hide(s: QualityStore, run: number): void {
  s.db
    .query(
      "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind,reason_code,recorded_at_ms) VALUES(?,'exclude_from_financial_views','synthetic-hide',0)",
    )
    .run(run);
}

/** Lets a succeeded unit of a failed run count, as an operator does per dataset (ADR 0037's `unit`). */
function unitScope(db: Database): void {
  db.query(
    `INSERT INTO dataset_snapshot_policies(source_id,dataset,parser_name,policy_id,policy_version,required_parser_version,
       replaces_previous_on_complete_empty,unit_scope,updated_at_ms,snapshot_selection)
     SELECT 'vpass','${DATASET}','synthetic-other-parser',policy_id,policy_version,'1.0.0',
       replaces_previous_on_complete_empty,'unit',0,snapshot_selection FROM dataset_snapshot_policies LIMIT 1`,
  ).run();
}

const drawn = new Set<string>();

/**
 * A small history of statement captures written out of time order, checked
 * after its captures, halfway through and after the events that change them
 * later (a late or repeated publication, a run hidden), and with the dataset
 * scoped to units.
 */
function eachState(seed: number, check: (db: Database) => void): void {
  const next = random(seed);
  const chance = (rate: number) => next() < rate;
  const time = () =>
    new Date(Date.UTC(2099, 5, 1 + Math.floor(next() * 4), Math.floor(next() * 2))).toISOString();
  const s = new QualityStore();
  const later: (() => void)[] = [];
  try {
    const runs = 6 + Math.floor(next() * 8);
    for (let index = 0; index < runs; index += 1) {
      const artifacts: ArtifactSpec[] = [];
      for (const unit of [...UNITS, undefined])
        for (const month of MONTHS) {
          if (chance(unit === undefined ? 0.8 : 0.35)) continue;
          const short = chance(0.5);
          const pages = chance(0.5) ? 2 : 1;
          for (let page = 0; page < pages; page += 1) {
            const at = chance(0.25) ? time() : chance(0.1) ? null : undefined;
            if (at === null) drawn.add("page without a provider time");
            artifacts.push({
              key: short
                ? `months/${month}/${unit ?? "no-unit"}-page-${page}.json`
                : `cards/${unit ?? "card-009"}/months/${month}/page-${page}.json`,
              dataset: chance(0.95) ? DATASET : "other",
              ...(unit === undefined ? {} : { unit }),
              ...(at === undefined ? {} : { at }),
            });
          }
          drawn.add(short ? "months/ key" : "cards/ key");
          if (unit === undefined) drawn.add("page without a unit");
          if (pages === 2) drawn.add("card-month of two pages");
        }
      if (chance(0.05))
        artifacts.push({ key: "error.json", dataset: null, role: "collector_error" });
      // Two sources that both store statement pages under the same units and months.
      const source = chance(0.75) ? "vpass" : "myjcb";
      const { run, artifacts: ids } = s.run({
        source,
        at: time(),
        outcome: chance(0.75) ? "success" : "partial",
        units: Object.fromEntries(
          UNITS.map((unit) => [
            unit,
            { outcome: chance(0.85) ? ("success" as const) : ("failed" as const) },
          ]),
        ),
        artifacts,
      });
      for (const id of ids) {
        if (chance(0.82)) publish(s, id);
        else if (chance(0.5)) later.push(() => publish(s, id));
        if (chance(0.12)) later.push(() => publish(s, id));
      }
      if (chance(0.2)) later.push(() => hide(s, run));
    }
    check(s.db);
    later.sort(() => next() - 0.5);
    for (const [index, event] of later.entries()) {
      event();
      if (index === Math.floor(later.length / 2)) check(s.db);
    }
    check(s.db);
    unitScope(s.db);
    check(s.db);
  } finally {
    s.db.close();
  }
}

interface Read {
  name: string;
  sql: string;
  args: readonly unknown[];
}

const transactions = transactionsSql({}, 0);
const undated = undatedTransactionsSql({});
const READS: readonly Read[] = [
  { name: "current Vpass snapshots", sql: RANKING_SQL, args: [] },
  { name: "Transactions", sql: transactions.sql, args: transactions.args },
  { name: "undated Transactions", sql: undated.sql, args: undated.args },
  { name: "collection quality, vpass", sql: CELL_QUALITY_SQL, args: ["vpass", 0] },
  { name: "collection quality, myjcb", sql: CELL_QUALITY_SQL, args: ["myjcb", 0] },
];

describe("the slot start never changes which capture is current", () => {
  test("every read of the ranking takes the start, and the frozen text has none", () => {
    for (const sql of [
      ...READS.map((read) => read.sql),
      CURRENT_CARD_USAGE_SQL,
      STALE_CARD_PURCHASE_KEYS_SQL,
    ]) {
      const before = beforeVpassSlotStart(sql);
      expect(before).not.toBe(sql);
      expect(before).not.toMatch(/vpass_(?:statement_slots|slot_heads|candidate_pages)/u);
    }
  });

  const returned = new Map<string, number>();
  for (const seed of SEEDS)
    test(`seed ${seed}`, () => {
      eachState(seed, (db) => {
        for (const { name, sql, args } of READS) {
          const before = all(db, beforeVpassSlotStart(sql), args);
          expect(all(db, sql, args)).toEqual(before);
          returned.set(name, (returned.get(name) ?? 0) + before.length);
        }
        const tied = all(
          db,
          `WITH ${beforeVpassSlotStart(VPASS_STATEMENT_SNAPSHOT_CTES)}
           SELECT 1 FROM current_vpass_snapshots c JOIN eligible_vpass_snapshots e
             USING(source_id, fetch_unit_key, statement_month, fetched_at)
           WHERE e.fetch_run_id <> c.fetch_run_id LIMIT 1`,
        );
        if (tied.length > 0) drawn.add("complete captures tied at the newest time");
        const none = all(
          db,
          `WITH ${beforeVpassSlotStart(VPASS_STATEMENT_SNAPSHOT_CTES)}
           SELECT 1 FROM vpass_statement_slots slot WHERE NOT EXISTS (
             SELECT 1 FROM current_vpass_snapshots c WHERE c.source_id = slot.source_id
               AND c.fetch_unit_key = slot.unit_key AND c.statement_month = slot.statement_month) LIMIT 1`,
        );
        if (none.length > 0) drawn.add("card-month with no complete capture");
      });
    }, 20_000);

  test.if(SEEDS.length >= 24)("the stores drew every state, and every read returned rows", () => {
    expect([...drawn].sort()).toEqual([
      "card-month of two pages",
      "card-month with no complete capture",
      "cards/ key",
      "complete captures tied at the newest time",
      "months/ key",
      "page without a provider time",
      "page without a unit",
    ]);
    for (const { name } of READS) expect(returned.get(name) ?? 0).toBeGreaterThan(0);
  });
});

/** Each predicate of the start, loosened or dropped alone; the stores must tell every one apart. */
const MUTANTS: readonly { name: string; from: string; to: string }[] = [
  {
    name: "a hidden run may set the head",
    from: "AND EXISTS (SELECT 1 FROM observation_fetch_runs page_run\n                         WHERE page_run.id = page.fetch_run_id)",
    to: "",
  },
  {
    name: "a page without a published parse counts as complete",
    from: "AND EXISTS (SELECT 1 FROM published_parse_runs sibling_p\n                                  WHERE sibling_p.fetch_artifact_id = sibling_fa.id\n                                    AND sibling_p.parser_name = 'vpass-statement-page')",
    to: "",
  },
  {
    name: "a page of a failed run counts as complete",
    from: "sibling_f.status = 'success' AND sibling_f.failure_count = 0",
    to: "1",
  },
  {
    name: "a succeeded unit of a failed run is not read as complete",
    from: "AND unit_policy.dataset = sibling_fa.dataset",
    to: "AND 0",
  },
  {
    name: "another unit's page may set the head",
    from: "AND page_unit.unit_key = slot.unit_key",
    to: "",
  },
  {
    name: "another source's page may set the head",
    from: "AND page.source_id = slot.source_id",
    to: "AND page.source_id IN ('vpass', 'myjcb')",
  },
  {
    name: "another month's incomplete page skips a capture",
    from: "AND CASE WHEN substr(sibling.artifact_key, 1, 7) = 'months/'\n                   THEN substr(sibling.artifact_key, 8, 6)\n                   ELSE substr(sibling.artifact_key, 23, 6)\n                 END = slot.statement_month",
    to: "",
  },
  {
    name: "another unit's incomplete page skips a capture",
    from: "AND sibling_unit.unit_key = slot.unit_key",
    to: "",
  },
  {
    name: "the oldest complete page sets the head",
    from: "ORDER BY coalesce(page.fetched_at_ms, page.recorded_at_ms) DESC, page.id DESC",
    to: "ORDER BY coalesce(page.fetched_at_ms, page.recorded_at_ms), page.id",
  },
  {
    name: "only the pages at the head's time are candidates",
    from: "ON run_page.fetch_run_id = head_run.fetch_run_id",
    to: "ON run_page.fetch_run_id = head_run.fetch_run_id AND coalesce(run_page.fetched_at_ms, run_page.recorded_at_ms) IN (SELECT head_ms FROM vpass_slot_heads)",
  },
];

test("the stores tell a start without any one of its predicates apart", () => {
  const mutants = MUTANTS.map(({ name, from, to }) => {
    expect({ name, found: RANKING_SQL.includes(from) }).toEqual({ name, found: true });
    return { name, sql: RANKING_SQL.replaceAll(from, () => to) };
  });
  const alive = new Set(MUTANTS.map(({ name }) => name));
  for (const seed of SEEDS) {
    if (alive.size === 0) break;
    eachState(seed, (db) => {
      const before = all(db, beforeVpassSlotStart(RANKING_SQL));
      for (const { name, sql } of mutants)
        if (alive.has(name) && !Bun.deepEquals(all(db, sql), before)) alive.delete(name);
    });
  }
  expect([...alive]).toEqual([]);
}, 60_000);

const MIGRATION = readFileSync(
  join(import.meta.dir, "../../storage-d1/migrations/core/0160_vpass_statement_slots.sql"),
  "utf8",
);

describe("the card-month registry", () => {
  const slots = (db: Database) => all(db, "SELECT * FROM vpass_statement_slots ORDER BY 1, 2, 3");

  test("the 0160 backfill registers what the publication triggers registered", () => {
    const start = MIGRATION.indexOf("\nINSERT INTO vpass_statement_slots");
    const backfill = MIGRATION.slice(start, MIGRATION.indexOf(";", start) + 1);
    let registered = 0;
    for (const seed of SEEDS.slice(0, 4))
      eachState(seed, (db) => {
        const triggered = slots(db);
        registered += triggered.length;
        db.run("DELETE FROM vpass_statement_slots");
        db.run(backfill);
        expect(slots(db)).toEqual(triggered);
      });
    expect(registered).toBeGreaterThan(0);
  });

  test("a moved publication registers its slot again, and other parsers register none", () => {
    const s = new QualityStore();
    try {
      const { artifacts } = s.run({
        source: "vpass",
        at: "2099-06-01T00:00:00Z",
        units: { "card-001": { outcome: "success" } },
        artifacts: [
          { key: "months/209904/page-0.json", dataset: DATASET, unit: "card-001" },
          { key: "months/209905/page-0.json", dataset: DATASET, unit: "card-001" },
        ],
      });
      s.parse(artifacts[1]!, "synthetic-other-parser", { kind: "published" });
      expect(slots(s.db)).toEqual([]);
      publish(s, artifacts[0]!);
      const slot = { source_id: "vpass", unit_key: "card-001", statement_month: "209904" };
      expect(slots(s.db)).toEqual([slot]);
      s.db.run("DELETE FROM vpass_statement_slots");
      publish(s, artifacts[0]!);
      expect(slots(s.db)).toEqual([slot]);
    } finally {
      s.db.close();
    }
  });

  test("the migration names a month by the reader's expression", () => {
    const collapsed = (text: string) => text.replace(/\s+/gu, " ");
    const migration = collapsed(MIGRATION);
    const month = collapsed(VPASS_STATEMENT_MONTH("a"));
    // Both triggers and the backfill, then the index over the bare columns.
    expect(migration.split(month).length - 1).toBe(3);
    expect(migration.split(month.replaceAll("a.artifact_key", "artifact_key")).length - 1).toBe(1);
  });
});

describe("the start reads each card-month's pages by key", () => {
  let db: Database;
  beforeAll(() => {
    db = new QualityStore().db;
  });
  const details = (sql: string, args: readonly unknown[]) =>
    explain(db, sql, args).map((step) => step.detail);

  // An automatic index over the pages of all history appeared in one of these
  // reads and in none of the others, so each whole text is checked.
  for (const { name, sql, args } of [
    ...READS,
    { name: "current card usage", sql: CURRENT_CARD_USAGE_SQL, args: [0, -1] },
    { name: "stale keys", sql: STALE_CARD_PURCHASE_KEYS_SQL, args: [0, -1, 100] },
    { name: "unrecognised usage", sql: UNRECOGNIZED_CARD_USAGE_COUNT_SQL, args: [0, -1] },
  ])
    test(name, () => {
      const steps = details(sql, args);
      const pages = steps.filter((step) =>
        /^(?:SCAN|SEARCH) (?:page|page_unit|run_page|sibling|sibling_unit|candidate|p)\b/u.test(
          step,
        ),
      );
      expect(pages.filter((step) => step === VPASS_SLOT_SEARCH)).toHaveLength(1);
      expect(pages.filter((step) => step === VPASS_CANDIDATE_SEARCH)).toHaveLength(1);
      expect(pages).toContain(
        "SEARCH sibling_unit USING COVERING INDEX idx_fetch_units_run (fetch_run_id=?)",
      );
      expect(pages).toContain(
        "SEARCH sibling USING INDEX idx_fetch_artifacts_unit (fetch_unit_id=?)",
      );
      expect(pages.filter((step) => step.includes(" USING AUTOMATIC "))).toEqual([]);
    });

  test("the ranking alone scans only its own small relations", () => {
    const steps = explain(db, RANKING_SQL, []);
    expect(steps.map((step) => step.detail)).not.toContain(PUBLISHED_CAPTURE_SEARCH);
    expect(unboundedScans(steps, ["current_vpass_snapshots", "head_run"])).toEqual([]);
  });
});
