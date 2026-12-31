// The memo-backed balance and position reads start from the rows that can be
// current (CORE 0161, ADR 0129's amendment of 2026-12-24, part C) instead of
// from every published parse of the parsers that restate history. The start may
// only decide which rows are read, so both reads are compared here with their
// inline texts, which use none of it, on random stores drawn to put a slot's
// newest balance in a parse that is unpublished, hidden, ineligible, tied, or
// another parser's, unit's or source's. Synthetic only: accounts, amounts and
// dates are invented.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storeMemo } from "./snapshot-memo-fixture";
import { MEMO_CURRENT_SNAPSHOT } from "../src/snapshot-memo";
import { latestBalanceCandidatesSql, positionCutSql, positionsSql } from "../src/sql";
import { explain } from "./card-usage-plan";
import { fullCoreSchema } from "./card-usage-scale-fixture";
import { QualityStore } from "./collection-quality-fixture";

/** Fewer than 24 stores do not draw every state the checks below need. */
const SEEDS = Array.from(
  { length: Math.max(24, Number(process.env["KOGANE_RANDOM_SEEDS"] ?? 24)) },
  (_, index) => index + 1,
);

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

interface Shape {
  source: string;
  parser: string;
  dataset: string;
  key?: string;
}

const MIZUHO: Shape = {
  source: "mizuho-bank",
  parser: "mizuho-account-list",
  dataset: "mizuho-account-list-html",
};
/** The two parsers that share one group, and whose tied rows are ranked by capture. */
const SONY: readonly Shape[] = [
  { source: "sony-bank", parser: "sony-bank-history-json", dataset: "history-json" },
  { source: "sony-bank", parser: "sony-bank-history-csv", dataset: "history-csv" },
];
/** Parsers without a snapshot policy: two that share one group, one two sources use, an artifact container. */
const HISTORY: readonly Shape[] = [
  ...SONY,
  { source: "mobile-suica", parser: "mobile-suica-sf-history", dataset: "sf-history" },
  { source: "sony-bank", parser: "mobile-suica-sf-history", dataset: "sf-history" },
  MIZUHO,
];
/** Parsers the read admits only through a member. */
const GOVERNED: readonly Shape[] = [
  {
    source: "sbi-securities",
    parser: "sbi-domestic-cash-positions",
    dataset: "domestic-cash-positions",
  },
  {
    source: "myjcb",
    parser: "myjcb-credit-past-month-balances",
    dataset: "credit-past-months",
    key: "connection-a/past-months.json",
  },
];

/** The reads, and their oracle: the inline text of the same read. */
interface Read {
  name: string;
  sql: (source: "inline" | "memo") => string;
  args: readonly unknown[];
}
const positionsPage = positionsSql({}, 0);
const BALANCES: Read = {
  name: "latest balances",
  sql: (source) => latestBalanceCandidatesSql(source),
  args: [],
};
const POSITIONS: Read = {
  name: "positions",
  sql: (source) => positionsSql({}, 0, source).sql,
  args: positionsPage.args,
};
const READS: readonly Read[] = [
  BALANCES,
  POSITIONS,
  { name: "position cut", sql: (source) => positionCutSql(source), args: ["[]"] },
];

const drawn = new Set<string>();

/**
 * A small history of captures written out of time order, checked after them,
 * halfway through and after the later events (a late or repeated publication, a
 * run hidden), with a history parser given a policy, and with no policy at all.
 */
function eachState(seed: number, check: (db: Database) => void): void {
  const next = random(seed);
  const chance = (rate: number) => next() < rate;
  const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const s = new QualityStore();
  const later: (() => void)[] = [];

  /** A parse of `artifact` with its rows; `publish` moves the pointer to it. */
  const parse = (artifact: number, shape: Shape): (() => void) => {
    const id = s.id();
    const version = `1.0.${id}`;
    s.db
      .query(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2099-07-01','pending','[]')",
      )
      .run(id, artifact, shape.parser, version);
    const rows = Math.floor(next() * 4);
    for (let row = 0; row < rows; row += 1) {
      const asOf = chance(0.2) ? null : `2099-06-0${1 + Math.floor(next() * 4)}`;
      const observedAt = chance(0.3) ? null : `2099-06-0${1 + Math.floor(next() * 4)}T00:00:00Z`;
      if (asOf === null && observedAt === null) drawn.add("balance without a time");
      s.db
        .query(
          `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
           VALUES(?,?,?,?,NULL,0,?,?,?,?,?)`,
        )
        .run(
          id,
          pick(["synthetic:a", "synthetic:b"]),
          pick(
            shape.parser === "mobile-suica-sf-history"
              ? ["balance", "sf_balance_after_transaction"]
              : ["balance", "credit_statement_payment_amount"],
          ),
          s.id(),
          pick(["JPY", "USD"]),
          asOf,
          observedAt,
          `$.rows[${row}]`,
          `{"_kogane":{"detailMonth":"${row}"}}`,
        );
    }
    if (chance(0.3)) {
      drawn.add(HISTORY.includes(shape) ? "history position" : "governed position");
      s.db
        .query(
          `INSERT INTO position_observations(parse_run_id,source_account,security_code,quantity_text,quantity_scale,currency,as_of,observed_at,raw_locator,extra_json)
           VALUES(?,'synthetic:a',?,'1',0,'JPY','2099-06-01','2099-06-01T00:00:00Z','$.position','{}')`,
        )
        .run(id, `code-${id % 4}`);
    }
    return () => {
      const previous = s.db
        .query(
          "SELECT parse_run_id AS id FROM published_parse_runs WHERE fetch_artifact_id=? AND parser_name=?",
        )
        .get(artifact, shape.parser) as { id: number } | null;
      s.db.query("UPDATE parse_runs SET status='ok' WHERE id=?").run(id);
      s.db
        .query(
          "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,?,?,'normal','pipeline','parse_ok','2099-07-01')",
        )
        .run(artifact, shape.parser, previous?.id ?? null, id);
      if (previous === null)
        s.db
          .query(
            "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,?,'2099-07-01','normal')",
          )
          .run(artifact, shape.parser, id, version);
      else
        s.db
          .query(
            "UPDATE published_parse_runs SET parse_run_id=?,parser_version=? WHERE parse_run_id=?",
          )
          .run(id, version, previous.id);
    };
  };

  const checked = () => {
    storeMemo(s.db);
    check(s.db);
  };
  try {
    const captures = 14 + Math.floor(next() * 8);
    for (let index = 0; index < captures; index += 1) {
      const shape = chance(0.8) ? pick(chance(0.4) ? SONY : HISTORY) : pick(GOVERNED);
      const unit =
        shape === MIZUHO ? "account-list" : chance(0.3) ? null : pick(["unit-1", "unit-2"]);
      drawn.add(unit === null ? "capture without a unit" : "capture with a unit");
      const { run, artifacts } = s.run({
        source: shape.source,
        at: new Date(
          Date.UTC(2099, 5, 1 + Math.floor(next() * 4), Math.floor(next() * 2)),
        ).toISOString(),
        outcome: chance(0.8) ? "success" : "partial",
        ...(unit === null
          ? {}
          : { units: { [unit]: { outcome: chance(0.9) ? "success" : "failed" } } }),
        artifacts: [
          {
            key:
              shape.key ??
              (shape === MIZUHO && chance(0.6) ? "account-list.html" : `capture-${index}.json`),
            dataset: shape.dataset,
            ...(unit === null ? {} : { unit }),
          },
        ],
      });
      const publish = parse(artifacts[0]!, shape);
      if (chance(0.75)) publish();
      else later.push(publish);
      if (chance(0.25)) later.push(() => parse(artifacts[0]!, shape)());
      if (chance(0.2))
        later.push(() =>
          s.db
            .query(
              "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind,reason_code,recorded_at_ms) VALUES(?,'exclude_from_financial_views','synthetic-hide',0)",
            )
            .run(run),
        );
    }
    checked();
    later.sort(() => next() - 0.5);
    for (const [index, event] of later.entries()) {
      event();
      if (index === Math.floor(later.length / 2)) checked();
    }
    checked();
    s.db.run(
      `INSERT INTO dataset_snapshot_policies(source_id,dataset,parser_name,policy_id,policy_version,required_parser_version,
         replaces_previous_on_complete_empty,unit_scope,updated_at_ms,snapshot_selection)
       SELECT 'mobile-suica','sf-history','mobile-suica-sf-history',policy_id,policy_version,NULL,
         replaces_previous_on_complete_empty,'unit',0,snapshot_selection
       FROM dataset_snapshot_policies WHERE parser_name='sbi-domestic-cash-positions'`,
    );
    checked();
    s.db.run("DELETE FROM dataset_snapshot_policies");
    checked();
  } finally {
    s.db.close();
  }
}

describe("the start never changes a latest balance or a position", () => {
  const returned = new Map<string, number>();
  for (const seed of SEEDS)
    test(`seed ${seed}`, () => {
      eachState(seed, (db) => {
        for (const { name, sql, args } of READS) {
          const inline = all(db, sql("inline"), args);
          expect(all(db, sql("memo"), args)).toEqual(inline);
          returned.set(name, (returned.get(name) ?? 0) + inline.length);
        }
      });
    }, 20_000);

  test("the stores drew every state, and every read returned rows", () => {
    expect([...drawn].sort()).toEqual([
      "balance without a time",
      "capture with a unit",
      "capture without a unit",
      "governed position",
      "history position",
    ]);
    for (const { name } of READS) expect(returned.get(name) ?? 0).toBeGreaterThan(0);
  });
});

/**
 * Each predicate of the starts, loosened or dropped alone. The head's come
 * before the final read's in the text, and only the first of each is changed.
 */
const MUTANTS: readonly { name: string; read: Read; from: string; to: string }[] = [
  {
    name: "an unpublished parse may set the head",
    read: BALANCES,
    from: "EXISTS (SELECT 1 FROM published_parse_runs published WHERE published.parse_run_id = p.id)",
    to: "1",
  },
  {
    name: "a failed run may set the head",
    read: BALANCES,
    from: "f.status = 'success' AND f.failure_count = 0",
    to: "1",
  },
  {
    name: "an artifact that is no longer its container's current one may set the head",
    read: BALANCES,
    from: MEMO_CURRENT_SNAPSHOT,
    to: "1",
  },
  {
    name: "another parser's row may set the head",
    read: BALANCES,
    from: "AND p.parser_name = slot.parser_name",
    to: "",
  },
  {
    name: "another source's row may set the head",
    read: BALANCES,
    from: "AND fa.source_id = slot.source_id",
    to: "",
  },
  {
    name: "another unit's row may set the head",
    read: BALANCES,
    from: "AND coalesce(fa.fetch_unit_key, '') = slot.unit_key",
    to: "",
  },
  {
    name: "the oldest row sets the head",
    read: BALANCES,
    from: "ORDER BY coalesce(b.as_of, b.observed_at, '') DESC, b.id DESC\n    LIMIT 1",
    to: "ORDER BY coalesce(b.as_of, b.observed_at, ''), b.id\n    LIMIT 1",
  },
  {
    name: "a slot's head is not offered",
    read: BALANCES,
    from: "slot.head_id IS NOT NULL",
    to: "0",
  },
  {
    name: "Sony's rows tied with a head are not offered",
    read: BALANCES,
    from: "slot.parser_name IN ('sony-bank-history-json', 'sony-bank-history-csv')",
    to: "0",
  },
  {
    name: "the member parses offer no balance",
    read: BALANCES,
    from: "SELECT member_row.id FROM memo_member_parses member",
    to: "SELECT member_row.id FROM (SELECT * FROM memo_member_parses WHERE 0) member",
  },
  {
    name: "a history parser's positions are not offered",
    read: POSITIONS,
    from: "FROM position_parsers registered",
    to: "FROM (SELECT * FROM position_parsers WHERE 0) registered",
  },
];

test("the stores tell a start without any one of its predicates apart", () => {
  const mutants = MUTANTS.map(({ name, read, from, to }) => {
    const sql = read.sql("memo");
    expect({ name, found: sql.includes(from) }).toEqual({ name, found: true });
    return { name, read, sql: sql.replace(from, () => to) };
  });
  const alive = new Set(MUTANTS.map(({ name }) => name));
  // Stops at the first store that tells the last one apart, well before 100.
  for (let seed = 1; seed <= 100; seed += 1) {
    if (alive.size === 0) break;
    eachState(seed, (db) => {
      for (const { name, read, sql } of mutants)
        if (
          alive.has(name) &&
          !Bun.deepEquals(all(db, sql, read.args), all(db, read.sql("inline"), read.args))
        )
          alive.delete(name);
    });
  }
  expect([...alive]).toEqual([]);
}, 60_000);

describe("the registries", () => {
  const MIGRATION = readFileSync(
    join(import.meta.dir, "../../storage-d1/migrations/core/0161_balance_history_slots.sql"),
    "utf8",
  );
  for (const table of ["balance_history_slots", "position_parsers"])
    test(`the 0161 backfill of ${table} registers what its trigger registered`, () => {
      const start = MIGRATION.indexOf(`\nINSERT OR IGNORE INTO ${table}`);
      const backfill = MIGRATION.slice(start, MIGRATION.indexOf(";", start) + 1);
      let registered = 0;
      for (const seed of SEEDS.slice(0, 4))
        eachState(seed, (db) => {
          const rows = () => all(db, `SELECT * FROM ${table}`);
          const triggered = rows();
          registered += triggered.length;
          db.run(`DELETE FROM ${table}`);
          db.run(backfill);
          expect(rows()).toEqual(triggered);
        });
      expect(registered).toBeGreaterThan(0);
    }, 20_000);
});

test("the starts walk by key and build no automatic index over an observation or a parse", () => {
  const { db } = new QualityStore();
  const steps = (read: Read) => explain(db, read.sql("memo"), read.args).map((step) => step.detail);
  const balances = steps(BALANCES);
  expect(balances).toContain(
    "SEARCH b USING INDEX idx_balance_observations_newest (source_account=? AND metric=? AND instrument=?)",
  );
  expect(balances).toContain(
    "SEARCH tied_row USING COVERING INDEX idx_balance_observations_newest (source_account=? AND metric=? AND instrument=? AND <expr>=?)",
  );
  expect(balances).toContain(
    "SEARCH capture USING COVERING INDEX idx_fetch_artifacts_source_dataset_capture (source_id=? AND dataset=? AND <expr>>?)",
  );
  expect(balances).toContain("SEARCH bill_row USING INDEX idx_bal_obs_parse_run (parse_run_id=?)");
  expect(balances).toContain(
    "SEARCH sf USING COVERING INDEX idx_fetch_artifacts_source_dataset_capture (source_id=? AND dataset=?)",
  );
  expect(balances).toContain("SEARCH movement USING INDEX idx_bal_obs_parse_run (parse_run_id=?)");
  for (const read of READS)
    expect(
      steps(read).filter(
        (step) =>
          /^SEARCH (?:b|po|p|a|t|pub|head_row|tied_row|member_row|head_parse|head_artifact|capture|bill_row|published|sf|last_day|movement|publication) USING AUTOMATIC /u.test(
            step,
          ) ||
          /^SCAN (?:b|po|p|a|t|pub|head_row|tied_row|member_row|head_parse|head_artifact|capture|bill_row|published|sf|last_day|movement|publication)\b/u.test(
            step,
          ),
      ),
    ).toEqual([]);
  db.close();
});
