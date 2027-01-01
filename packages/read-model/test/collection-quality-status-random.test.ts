// The status view's two statements against the detail cell page, row for row,
// on random stores of the shapes collection-quality-differential.test.ts has
// not: several files in a cell, several parsers and versions of an artifact,
// excluded runs, files with their own capture time, unadopted parses, and the
// sources whose snapshot rules read metadata, containers or unit aliases.
import { beforeAll, expect, test } from "bun:test";

import {
  CELL_QUALITY_SQL,
  type CellQualityRow,
  type StatusCellRow,
} from "../src/collection-quality";
import { fullCoreSchema } from "./card-usage-scale-fixture";
import {
  type ArtifactSpec,
  byCell,
  expectedStatusCells,
  QualityStore,
  type RunSpec,
  statusCells,
} from "./collection-quality-fixture";

beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

const SEED_COUNT = Number(process.env["KOGANE_RANDOM_SEEDS"] ?? 24);
const SEEDS = Array.from({ length: SEED_COUNT }, (_, index) => 11 + index * 104_729);

/** Mulberry32: a small deterministic generator, so a failing seed replays. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

interface Shape {
  source: string;
  units: readonly string[];
  artifacts: readonly ArtifactSpec[];
  /** The dataset's own parser first; another one now and then names the artifact as well. */
  parsers: (dataset: string | null) => readonly string[];
}

const file = (key: string, dataset: string | null, unit?: string): ArtifactSpec => ({
  key,
  dataset,
  ...(unit === undefined ? {} : { unit }),
});

const SHAPES: readonly Shape[] = [
  {
    // Period and state from metadata; connections in the key.
    source: "myjcb",
    units: ["connection-a", "connection-b"],
    artifacts: ["connection-a", "connection-b"].flatMap((unit) => [
      file(`${unit}/credit-ledger-00.json`, "credit-ledger", unit),
      file(`${unit}/credit-ledger-01.json`, "credit-ledger", unit),
      file(`${unit}/past-months.json`, "credit-past-months", unit),
    ]),
    parsers: (dataset) =>
      dataset === "credit-ledger"
        ? ["myjcb-credit-ledger", "synthetic-other"]
        : ["myjcb-credit-past-month-balances", "myjcb-credit-ledger"],
  },
  {
    source: "moneyforward-me",
    units: ["moneyforward-account-v2-a", "moneyforward-account-v2-b"],
    artifacts: ["moneyforward-account-v2-a", "moneyforward-account-v2-b"].flatMap((unit) => [
      file(`${unit}/2099-01.html`, "monthly-transactions", unit),
      file(`${unit}/2099-02.html`, "monthly-transactions", unit),
      file(`${unit}/detail.html`, "account-detail", unit),
    ]),
    parsers: (dataset) =>
      dataset === "monthly-transactions"
        ? ["moneyforward-monthly-transactions", "synthetic-other"]
        : ["moneyforward-detail-balances", "synthetic-other"],
  },
  {
    // An artifact container: the same file, stored with and without a dataset.
    source: "mizuho-bank",
    units: ["account-list"],
    artifacts: [
      file("account-list.html", null, "account-list"),
      file("account-list.html", "mizuho-account-list-html", "account-list"),
      file("other.html", "mizuho-account-list-html", "account-list"),
    ],
    parsers: () => ["mizuho-account-list"],
  },
  {
    // A container policy whose snapshots rank across two names of one unit.
    source: "sbi-shinsei-bank",
    units: ["primary"],
    artifacts: [
      file("deposit-a.json", "yen-deposit-account", "primary"),
      file("deposit-b.json", "yen-deposit-account"),
    ],
    parsers: () => ["sbi-shinsei-yen-deposit-account"],
  },
  {
    // Three files in one cell, so a run can be published in part.
    source: "sony-bank",
    units: [],
    artifacts: ["a", "b", "c"].map((key) => file(`${key}.json`, "synthetic-several")),
    parsers: () => ["synthetic-several-parser", "synthetic-other"],
  },
  {
    source: "v-point",
    units: [],
    artifacts: [
      file("balance.json", "balance-info"),
      file("point.json", "smfg-point"),
      file("history-1.json", "history-page-0001"),
    ],
    parsers: (dataset) =>
      dataset === "balance-info"
        ? ["v-point-balance-info"]
        : dataset === "smfg-point"
          ? ["v-point-smfg-point"]
          : ["v-point-history-page"],
  },
  {
    source: "vpass",
    units: ["card-a", "card-b"],
    artifacts: ["card-a", "card-b"].flatMap((unit) => [
      file(`months/209901/top-${unit}.json`, "statement-page", unit),
      file(`months/209901/second-${unit}.json`, "statement-page", unit),
      file(`months/209902/top-${unit}.json`, "statement-page", unit),
    ]),
    parsers: () => ["vpass-statement-page", "synthetic-other"],
  },
  {
    source: "smbc-bank",
    units: ["account-a", "account-b"],
    artifacts: [
      file("requests/1.json", "transactions-normalized", "account-a"),
      file("requests/2.json", "transactions-normalized", "account-b"),
    ],
    parsers: () => ["smbc-direct-transactions"],
  },
];

const PERIODS = [
  "detailMonth-0",
  "detailMonth-1",
  "detailMonth-2",
  "2099-02",
  "２０９９年２月",
  'é "1"',
];

/** Every state a seed may draw; the last test checks that the seeds drew each. */
const drawn = new Set<string>();

class RandomStatusStore {
  readonly store = new QualityStore();
  private readonly random: () => number;
  private readonly bias: number;

  constructor(seed: number) {
    this.random = generator(seed);
    this.bias = this.pick([0.4, 0.7, 0.9]);
    for (const shape of SHAPES) this.fill(shape);
  }

  private pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.random() * values.length)]!;
  }

  private chance(probability: number, state?: string): boolean {
    const hit = this.random() < probability;
    if (hit && state !== undefined) drawn.add(state);
    return hit;
  }

  /** A time in a few days, with a tie or a millisecond between two now and then. */
  private time(days: number): string {
    return new Date(
      Date.UTC(2099, 0, 10 + Math.floor(this.random() * days), 12, 0, 0, this.pick([0, 0, 1])),
    ).toISOString();
  }

  private artifacts(shape: Shape): ArtifactSpec[] {
    const keys = new Set<string>();
    return [...shape.artifacts]
      .sort(() => this.random() - 0.5)
      .filter(({ key }) => this.chance(0.8) && !keys.has(key) && keys.add(key))
      .map((artifact) => {
        const spec = { ...artifact };
        if (this.chance(0.07, "no-unit")) delete spec.unit;
        if (spec.dataset === "credit-ledger") {
          spec.state = this.pick(["confirmed", "unconfirmed"]);
          if (this.chance(0.95)) spec.period = this.pick(PERIODS);
          else drawn.add("no-period");
        }
        if (this.chance(0.2, "own-time")) spec.at = this.time(6);
        else if (this.chance(0.06, "no-time")) spec.at = null;
        return spec;
      });
  }

  private fill(shape: Shape): void {
    const captures = 2 + Math.floor(this.random() * 6);
    for (let capture = 0; capture < captures; capture += 1) {
      const last = capture >= captures - 2;
      const artifacts = this.artifacts(shape);
      const units: NonNullable<RunSpec["units"]> = {};
      for (const unit of shape.units)
        if (artifacts.some((artifact) => artifact.unit === unit) || this.chance(0.5, "unit-only"))
          units[unit] = this.chance(0.12, "unit-failed")
            ? { outcome: "failed", code: "provider_error" }
            : { outcome: "success" };
      const run = this.store.run({
        source: shape.source,
        at: this.time(captures * 2),
        outcome: this.chance(0.1, "run-partial") ? "partial" : "success",
        units,
        artifacts,
      });
      run.artifacts.forEach((artifact, index) => {
        const [own, other] = shape.parsers(artifacts[index]!.dataset);
        // The newest captures fail more often, so an older one is current.
        if (this.chance(0.92)) this.parse(artifact, own!, last ? 0.3 : this.bias);
        else drawn.add("no-parser");
        if (other !== undefined && this.chance(0.15, "second-parser"))
          this.parse(artifact, other, this.bias);
      });
      // Annotated after its parses, as an operator would exclude it.
      if (this.chance(0.08, "excluded-run"))
        this.store.db.run(
          "INSERT INTO fetch_run_annotations VALUES(?,'exclude_from_financial_views','synthetic',0)",
          [run.run],
        );
    }
  }

  /** One or two versions of a parse, each with a job or none, adopted or not. */
  private parse(artifact: number, parser: string, published: number): void {
    const db = this.store.db;
    const done: { id: number; version: string }[] = [];
    for (const version of this.chance(0.3, "two-versions") ? ["1.0.0", "1.1.0"] : ["1.0.0"]) {
      const state = this.chance(published)
        ? "ok"
        : this.pick(["error", "pending-run", "job-only"] as const);
      drawn.add(state);
      if (state !== "job-only") {
        const id = this.store.id();
        db.run(
          `INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,error,warnings_json)
           VALUES(?,?,?,?,'2099-01-01',?,?,'[]')`,
          [
            id,
            artifact,
            parser,
            version,
            state === "error" ? "error" : "pending",
            state === "error" ? "parser_rejected" : null,
          ],
        );
        if (state === "ok") {
          if (this.chance(0.85))
            this.store.claim(
              id,
              artifact,
              this.chance(0.9)
                ? { completeness: "complete" }
                : { completeness: "partial", cause: "page_missing" },
            );
          db.run("UPDATE parse_runs SET status='ok' WHERE id=?", [id]);
          done.push({ id, version });
        }
      }
      if (state === "job-only" || !this.chance(0.35, "no-job"))
        db.run(
          `INSERT INTO observation_parse_jobs(fetch_artifact_id,parser_name,parser_version,status,last_error_code,created_at_ms)
           VALUES(?,?,?,?,?,?)`,
          [
            artifact,
            parser,
            version,
            ...(state === "ok"
              ? (["done", null] as const)
              : this.pick([
                  ["pending", null],
                  ["failed", "parse_error"],
                  ["failed", "parser_version_retired"],
                ] as const)),
            this.store.id(),
          ],
        );
    }
    if (done.length === 0) return;
    if (this.chance(0.12, "unadopted")) return;
    const adopted = this.pick(done);
    db.run(
      `INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind)
       VALUES(?,?,?,?,'2099-01-01','normal')`,
      [artifact, parser, adopted.id, adopted.version],
    );
    for (const { id } of done)
      if (id !== adopted.id)
        db.run("UPDATE parse_runs SET superseded_by_parse_run_id=? WHERE id=?", [adopted.id, id]);
  }
}

/** The order of a cell's failure codes means nothing, and the two reads build it differently. */
const comparable = (rows: readonly StatusCellRow[]): StatusCellRow[] =>
  byCell(rows).map((row) => ({
    ...row,
    failure_codes_json: JSON.stringify((JSON.parse(row.failure_codes_json) as unknown[]).sort()),
  }));

for (const seed of SEEDS)
  test(`the status cells are the detail page's on a random store, seed ${String(seed)}`, () => {
    const { store } = new RandomStatusStore(seed);
    try {
      const sources = SHAPES.map(({ source }) => source);
      const expected = sources.flatMap((source) =>
        expectedStatusCells(source, store.all<CellQualityRow>(CELL_QUALITY_SQL, [source, 0])),
      );
      for (const row of expected)
        if (row.published === 0 && row.current_run_id !== null)
          drawn.add(`current:${row.current_rule}`);
      expect(comparable(statusCells(store, sources))).toEqual(comparable(expected));
    } finally {
      store.db.close();
    }
  });

test("the seeds drew every state and looked up an older capture under every rule", () => {
  expect([...drawn].sort()).toEqual(
    [
      "no-unit",
      "no-period",
      "own-time",
      "no-time",
      "unit-only",
      "unit-failed",
      "run-partial",
      "no-parser",
      "second-parser",
      "excluded-run",
      "two-versions",
      "ok",
      "error",
      "pending-run",
      "job-only",
      "no-job",
      "unadopted",
      "current:container-snapshot",
      "current:moneyforward-account-month",
      "current:myjcb-connection",
      "current:myjcb-statement-slot",
      "current:published-eligible",
      "current:smbc-request-key",
      "current:v-point-complete-run",
      "current:vpass-card-month",
    ].sort(),
  );
});

/** The looked-up capture of each unpublished cell, after the same rows were checked against the detail page's. */
function currentRuns(store: QualityStore, source: string): (number | null)[] {
  const status = statusCells(store, [source]);
  expect(comparable(status)).toEqual(
    comparable(
      expectedStatusCells(source, store.all<CellQualityRow>(CELL_QUALITY_SQL, [source, 0])),
    ),
  );
  return status
    .filter((row) => row.published === 0 && row.parser_name !== null)
    .map((row) => row.current_run_id);
}

test("of two captures at one time the later stored is current, and a run is as new as its newest file", () => {
  const store = new QualityStore();
  try {
    const capture = (at: string, files: Record<string, { at?: string; ok: boolean }>) => {
      const run = store.run({
        source: "sony-bank",
        at,
        artifacts: Object.entries(files).map(([key, { at: own }]) => ({
          key,
          dataset: "synthetic-several",
          ...(own === undefined ? {} : { at: own }),
        })),
      });
      Object.values(files).forEach(({ ok }, index) =>
        store.parse(
          run.artifacts[index]!,
          "synthetic-parser",
          ok ? { kind: "published" } : { kind: "failed", code: "parse_error" },
        ),
      );
      return run.run;
    };
    capture("2099-01-02T10:00:00.000Z", { a: { ok: true } });
    const later = capture("2099-01-02T10:00:00.000Z", { a: { ok: true } });
    capture("2099-01-05T10:00:00.000Z", { a: { ok: false } });
    expect(currentRuns(store, "sony-bank")).toEqual([later]);

    // Published file at 08:00 on the 3rd, failed file at 12:00: the run is of
    // 12:00, so it is newer than one published whole at 10:00.
    const part = capture("2099-01-03T12:00:00.000Z", {
      a: { at: "2099-01-03T08:00:00.000Z", ok: true },
      b: { ok: false },
    });
    capture("2099-01-03T10:00:00.000Z", { a: { ok: true }, b: { ok: true } });
    expect(currentRuns(store, "sony-bank")).toEqual([part]);
  } finally {
    store.db.close();
  }
});

test("a container captured later without its dataset still replaces the older one", () => {
  const store = new QualityStore();
  try {
    const capture = (day: number, dataset: string | null, ok: boolean) => {
      const run = store.run({
        source: "mizuho-bank",
        at: new Date(Date.UTC(2099, 0, day)).toISOString(),
        units: { "account-list": { outcome: "success" } },
        artifacts: [file("account-list.html", dataset, "account-list")],
      });
      store.parse(
        run.artifacts[0]!,
        "mizuho-account-list",
        ok
          ? { kind: "published", claim: { completeness: "complete" } }
          : { kind: "failed", code: "parse_error" },
      );
      return run.run;
    };
    const first = capture(1, "mizuho-account-list-html", true);
    capture(3, "mizuho-account-list-html", false);
    expect(currentRuns(store, "mizuho-bank")).toEqual([first]);
    capture(2, null, true);
    expect(currentRuns(store, "mizuho-bank")).toEqual([null]);
  } finally {
    store.db.close();
  }
});

test("a file one parser published is still unpublished for another that a job or only a recorded parse names", () => {
  for (const other of [
    { kind: "failed", code: "parse_error" },
    { kind: "error-run", code: "parse_error" },
  ] as const) {
    const store = new QualityStore();
    try {
      const run = store.run({
        source: "sony-bank",
        at: "2099-01-02T10:00:00.000Z",
        artifacts: [file("a.json", "synthetic-several")],
      });
      store.parse(run.artifacts[0]!, "synthetic-parser", { kind: "published" });
      expect(currentRuns(store, "sony-bank")).toEqual([]);
      store.parse(run.artifacts[0]!, "synthetic-other", other);
      expect(currentRuns(store, "sony-bank")).toEqual([null]);
    } finally {
      store.db.close();
    }
  }
});
