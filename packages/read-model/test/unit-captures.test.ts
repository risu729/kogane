// Transactions of parsers whose artifact restates one whole unit and whose
// rows have no id that is stable between captures (`UNIT_CAPTURE_PARSERS`):
// only the rows of each unit's newest published capture with rows are shown.
// Synthetic only: the rows carry placeholder text and invented months.
import { beforeAll, describe, expect, test } from "bun:test";
import { CELL_QUALITY_SQL, type CellQualityRow } from "../src/collection-quality";
import { UNIT_CAPTURE_CTES, UNIT_CAPTURE_PARSERS } from "../src/current-captures";
import { transactionsSql } from "../src/sql";
import { explain, PUBLISHED_CAPTURE_SEARCH, unboundedScans } from "./card-usage-plan";
import { fullCoreSchema } from "./card-usage-scale-fixture";
import { QualityStore } from "./collection-quality-fixture";

beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

interface UnitParser {
  source: string;
  parser: string;
  /** The version the dataset's snapshot policy requires. */
  version: string;
  dataset: string;
  unit: (month: string) => string;
  key: (month: string) => string;
  /** The dataset selects a container snapshot, so the quality read needs its claim. */
  container: boolean;
}

const PARSERS: readonly UnitParser[] = [
  {
    source: "d-point",
    parser: "d-point-history",
    version: "1.0.0",
    dataset: "history",
    unit: (month) => `history:${month}`,
    key: (month) => `history/${month}.json`,
    container: false,
  },
  {
    source: "epos",
    parser: "epos-monthly-usage",
    version: "1.0.0",
    dataset: "monthly-usage",
    unit: (month) => `usage:${month}`,
    key: (month) => `usage/${month}.json`,
    container: true,
  },
  {
    source: "jal",
    parser: "jal-mileage-bank-miles-activity",
    version: "1.0.0",
    dataset: "miles-activity",
    unit: (month) => `miles-activity:${month}`,
    key: (month) => `miles-activity/${month}.json`,
    container: false,
  },
  {
    source: "mufg-card",
    parser: "mufg-card-confirmed-usage",
    version: "1.0.1",
    dataset: "confirmed-usage",
    unit: (month) => `confirmed:card-syntheticfixture:${month}`,
    key: (month) => `confirmed/card-syntheticfixture/${month}.json`,
    container: true,
  },
  {
    source: "mufg-card",
    parser: "mufg-card-unconfirmed-usage",
    version: "1.0.5",
    dataset: "unconfirmed-usage",
    unit: (month) => `unconfirmed:card-syntheticfixture:${month}`,
    key: (month) => `unconfirmed/card-syntheticfixture/${month}.json`,
    container: false,
  },
  {
    source: "smart-ex",
    parser: "smart-ex-points-history",
    version: "1.0.0",
    dataset: "points-history",
    unit: (month) => `points-history:${month}`,
    key: (month) => `points-history/${month}.json`,
    container: false,
  },
  {
    source: "wester",
    parser: "wester-points-history",
    version: "1.0.0",
    dataset: "points-history",
    unit: (month) => `points-history:${month}`,
    key: (month) => `points-history/${month}.json`,
    container: false,
  },
];

test("every listed parser is covered here", () => {
  expect(PARSERS.map(({ parser }) => parser)).toEqual([...UNIT_CAPTURE_PARSERS]);
});

interface Capture {
  run: number;
  artifact: number;
}

/** One run that holds `month` once; `texts` are its rows, or null for no published parse. */
function capture(
  s: QualityStore,
  p: UnitParser,
  month: string,
  at: string,
  texts: readonly string[] | null,
  unit: "success" | "failed" = "success",
): Capture {
  const stored = s.run({
    source: p.source,
    at,
    outcome: unit === "success" ? "success" : "partial",
    units: { [p.unit(month)]: { outcome: unit } },
    artifacts: [{ key: p.key(month), dataset: p.dataset, unit: p.unit(month) }],
  });
  const artifact = stored.artifacts[0]!;
  if (texts === null) s.parse(artifact, p.parser, { kind: "pending" });
  else publish(s, p, artifact, `${p.source}/${p.dataset}/unit=${p.unit(month)}`, texts);
  return { run: stored.run, artifact };
}

function publish(
  s: QualityStore,
  p: UnitParser,
  artifact: number,
  scope: string,
  texts: readonly string[],
): void {
  const parse = s.id();
  s.db.run(
    "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2099-04-01','pending','[]')",
    [parse, artifact, p.parser, p.version],
  );
  for (const [row, text] of texts.entries())
    s.db.run(
      `INSERT INTO transaction_observations(parse_run_id,source_account,amount_text,amount_scale,currency,description,as_of,raw_locator,extra_json)
       VALUES(?,'synthetic:member','1',0,'JPY',?,'2099-01-02',?,'{}')`,
      [parse, text, `json:$.rows[${row}]`],
    );
  if (p.container)
    s.db.run(
      `INSERT INTO parse_coverage_claims(parse_run_id,claim_id,scope_key,mode,completeness,membership_complete,observed_count,
        evidence_refs_json,policy_version,failure_cause,absence_meaning,parent_run_status,parent_run_failure_count)
       VALUES(?,?,?,'complete-container','complete',1,?,'[]','coverage-v1',NULL,?,'success',0)`,
      [
        parse,
        `claim-${parse}`,
        scope,
        texts.length,
        texts.length > 0 ? "not-applicable" : "complete-empty",
      ],
    );
  s.db.run("UPDATE parse_runs SET status='ok' WHERE id=?", [parse]);
  s.db.run(
    "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,NULL,?,'normal','pipeline','parse_ok','2099-04-01')",
    [artifact, p.parser, parse],
  );
  s.db.run(
    "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,?,'2099-04-01','normal')",
    [artifact, p.parser, parse, p.version],
  );
}

function shown(s: QualityStore, p: UnitParser): string[] {
  const page = transactionsSql({ source: p.source }, 0);
  return s
    .all<{ description: string }>(page.sql, page.args as (string | number)[])
    .map((row) => row.description)
    .sort();
}

/** The run the collection quality read calls current, by unit key. */
function cells(s: QualityStore, p: UnitParser): Map<string | null, number | null> {
  return new Map(
    s
      .all<CellQualityRow>(CELL_QUALITY_SQL, [p.source, 0])
      .map((row) => [row.fetch_unit_key, row.current_run_id]),
  );
}

describe.each(PARSERS.map((p) => [p.parser, p] as const))("unit captures of %s", (_name, p) => {
  test("a unit captured again shows its newest rows once, and other units stay", () => {
    const s = new QualityStore();
    // Two identical rows of one capture are two occurrences and both stay.
    capture(s, p, "2099-01", "2099-02-01T00:00:00Z", ["same", "same", "corrected-later"]);
    const other = capture(s, p, "2098-12", "2099-02-01T00:00:00Z", ["other-month"]);
    const newest = capture(s, p, "2099-01", "2099-02-02T00:00:00Z", ["same", "same", "corrected"]);
    expect(shown(s, p)).toEqual(["corrected", "other-month", "same", "same"]);
    expect(cells(s, p)).toEqual(
      new Map([
        [p.unit("2099-01"), newest.run],
        [p.unit("2098-12"), other.run],
      ]),
    );
    s.db.close();
  });

  test("a pending, failed or empty newer capture never hides rows", () => {
    const s = new QualityStore();
    const rows = capture(s, p, "2099-01", "2099-02-01T00:00:00Z", ["row"]);
    capture(s, p, "2099-01", "2099-02-02T00:00:00Z", null);
    capture(s, p, "2099-01", "2099-02-03T00:00:00Z", ["never-eligible"], "failed");
    expect(shown(s, p)).toEqual(["row"]);
    expect(cells(s, p).get(p.unit("2099-01"))).toBe(rows.run);
    const empty = capture(s, p, "2099-01", "2099-02-04T00:00:00Z", []);
    expect(shown(s, p)).toEqual(["row"]);
    // The documented difference: without a container policy the cell names the
    // empty capture.
    expect(cells(s, p).get(p.unit("2099-01"))).toBe(p.container ? rows.run : empty.run);
    capture(s, p, "2099-01", "2099-02-05T00:00:00Z", ["newer"]);
    expect(shown(s, p)).toEqual(["newer"]);
    s.db.close();
  });

  test("random stores: the rows of the newest eligible capture with rows, as the quality read names it", () => {
    const db = fullCoreSchema();
    for (let seed = 1; seed <= 12; seed += 1) {
      db.exec("BEGIN");
      let state = seed;
      const next = (): number => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return state / 2 ** 32;
      };
      const s = new QualityStore({ db });
      type Held = { at: string; run: number; rows: string[] };
      const withRows = new Map<string, Held>();
      const newest = new Map<string, Held>();
      for (let index = 0; index < 10; index += 1) {
        const month = next() < 0.5 ? "2099-01" : "2098-12";
        // Equal capture times exercise the artifact id tiebreak.
        const at = `2099-02-0${1 + Math.floor(next() * 4)}T00:00:00Z`;
        const kind = next();
        const rows = Array.from({ length: Math.floor(next() * 3) }, () => `${seed}-${index}`);
        const pending = kind < 0.15;
        const failed = !pending && kind < 0.3;
        const { run } = capture(
          s,
          p,
          month,
          at,
          pending ? null : rows,
          failed ? "failed" : "success",
        );
        if (pending || failed) continue;
        for (const [model, applies] of [
          [withRows, rows.length > 0],
          [newest, true],
        ] as const) {
          const held = model.get(month);
          if (applies && (held === undefined || at >= held.at)) model.set(month, { at, run, rows });
        }
      }
      expect(shown(s, p)).toEqual([...withRows.values()].flatMap((entry) => entry.rows).sort());
      const quality = cells(s, p);
      for (const [month, entry] of p.container ? withRows : newest)
        expect(quality.get(p.unit(month))).toBe(entry.run);
      db.exec("ROLLBACK");
    }
    db.close();
  });
});

describe("a card's month before and after its bill is confirmed", () => {
  const of = (name: string) => PARSERS.find(({ parser }) => parser === `mufg-card-${name}-usage`)!;
  const [confirmed, unconfirmed] = [of("confirmed"), of("unconfirmed")];

  test("shows the confirmed rows alone, whichever was captured last", () => {
    const s = new QualityStore();
    capture(s, unconfirmed, "2099-01", "2099-02-01T00:00:00Z", ["pending", "cancelled"]);
    capture(s, unconfirmed, "2099-02", "2099-02-01T00:00:00Z", ["next-month"]);
    capture(s, confirmed, "2098-12", "2099-02-01T00:00:00Z", ["last-month"]);
    expect(shown(s, confirmed)).toEqual(["cancelled", "last-month", "next-month", "pending"]);
    capture(s, confirmed, "2099-01", "2099-02-02T00:00:00Z", ["billed"]);
    expect(shown(s, confirmed)).toEqual(["billed", "last-month", "next-month"]);
    capture(s, unconfirmed, "2099-01", "2099-02-03T00:00:00Z", ["late"]);
    expect(shown(s, confirmed)).toEqual(["billed", "last-month", "next-month"]);
    s.db.close();
  });

  test("keeps the unconfirmed rows while no confirmed capture has rows", () => {
    const s = new QualityStore();
    capture(s, unconfirmed, "2099-01", "2099-02-01T00:00:00Z", ["pending"]);
    capture(s, confirmed, "2099-01", "2099-02-02T00:00:00Z", null);
    capture(s, confirmed, "2099-01", "2099-02-03T00:00:00Z", ["never-eligible"], "failed");
    expect(shown(s, confirmed)).toEqual(["pending"]);
    s.db.close();
  });

  test("of another card is another month", () => {
    const s = new QualityStore();
    const other = {
      ...confirmed,
      unit: (month: string) => `confirmed:card-syntheticseconds:${month}`,
      key: (month: string) => `confirmed/card-syntheticseconds/${month}.json`,
    };
    capture(s, unconfirmed, "2099-01", "2099-02-01T00:00:00Z", ["pending"]);
    capture(s, other, "2099-01", "2099-02-02T00:00:00Z", ["other-card"]);
    expect(shown(s, confirmed)).toEqual(["other-card", "pending"]);
    s.db.close();
  });
});

test("the selection starts at the parser in the publication index and reaches the rest by key", () => {
  const s = new QualityStore();
  for (const p of PARSERS) capture(s, p, "2099-01", "2099-02-01T00:00:00Z", ["row"]);
  const steps = explain(
    s.db,
    `WITH ${UNIT_CAPTURE_CTES} SELECT fetch_artifact_id FROM current_unit_captures`,
    [],
  );
  expect(steps.filter((step) => step.detail === PUBLISHED_CAPTURE_SEARCH)).toHaveLength(1);
  expect(unboundedScans(steps, ["ranked_unit_captures", "current_unit_captures"])).toEqual([]);
  expect(transactionsSql({}, 0).sql).toContain(UNIT_CAPTURE_CTES);
  s.db.close();
});
