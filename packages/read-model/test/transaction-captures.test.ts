// Transactions starts from the published captures whose rows it shows instead
// of from every stored observation (ADR 0129's amendment of 2027-01-01). The
// start may only decide where the read begins, never what it returns. So the
// shipped text is rebuilt from the current one and pinned by its SHA-256, both
// are run on random stores that draw every kind of rule the read has for a
// parser, and the plan is checked without table statistics, as D1 has none.
// Synthetic only: invented keys, accounts, months and placeholder amounts.
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { createHash } from "node:crypto";
import { beforeAll, describe, expect, test } from "bun:test";
import type { CollectionScope } from "../src/scope";
import { transactionsSql, undatedTransactionsSql } from "../src/sql";
import { explain } from "./card-usage-plan";
import { fullCoreSchema } from "./card-usage-scale-fixture";
import { beforeTransactionCaptures } from "./captures-before-index";
import { type ArtifactSpec, QualityStore } from "./collection-quality-fixture";

beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

const WINDOW = { from: "2099-01-01", to: "2099-01-31" };
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

describe("the rebuilt text is the shipped one", () => {
  // Taken from the texts of 0cf58d59, before the change.
  test.each([
    [{}, "d53d66de75b999236d3f5a4fedda31d2b3a3d40dba3a6317cc70936f5002c3ad"],
    [{ source: "paypay" }, "f04431d704c91d8c89dfe64fc30746477f2b1a62f0ebcd4c479410eaca79c419"],
    [
      { source: "paypay", account: "a", ...WINDOW, q: "x" },
      "3d7a9b08bf6d1cb0fd48ea618e1aadaa6a33651f12b7944c11aefa167d08317c",
    ],
  ] as [CollectionScope, string][])("the page of %j", (scope, digest) => {
    expect(sha256(beforeTransactionCaptures(transactionsSql(scope, 0).sql))).toBe(digest);
  });

  test.each([
    [{}, "a73dd7ac8b4813be1e3f582b2e31c86a0c44847729b5e40b405abdfdab6fde8c"],
    [{ source: "paypay" }, "1b8dc7075e47b83c289e3ee083ca0e3cd5bc1beec0cef2242fa652b1d2891ee0"],
    [
      { source: "paypay", account: "a", q: "x" },
      "5a4a1d9cda2e866f10d2e6b53a3303a0b7c5b216945ebe86a2337483afc2a996",
    ],
  ] as [CollectionScope, string][])("the undated count of %j", (scope, digest) => {
    expect(sha256(beforeTransactionCaptures(undatedTransactionsSql(scope).sql))).toBe(digest);
  });
});

/** A parser family: where its captures live and what its rows carry. */
interface Family {
  parser: string;
  source: string;
  dataset: string | null;
  key(pick: Pick): string;
  unit?(pick: Pick): string;
  versions?: readonly string[];
  extra?(pick: Pick): Record<string, unknown>;
}
type Pick = <T>(items: readonly T[]) => T;

const MONTHS = ["2099-01", "2099-02"] as const;
const view = (pick: Pick) => {
  const sourceView = pick([null, "historical", "recent", "official-csv", "provider-json"]);
  return sourceView === null ? {} : { _kogane: { sourceView } };
};
const movement = (pick: Pick) => {
  const key = pick([null, "XXXX567:JPY:2099-01-02:1:0", "XXXX567:JPY:2099-01-02:2:0"]);
  return key === null ? {} : { _kogane: { movementKey: key } };
};
const vpoint = (parser: string, dataset: string): Family => ({
  parser,
  source: "v-point",
  dataset,
  key: () => `${dataset}.json`,
});
const sonyHistory = (parser: string): Family => ({
  parser,
  source: "sony-bank",
  dataset: null,
  key: (pick) => `history-${pick(MONTHS)}`,
  extra: view,
});
const shinsei = (parser: string): Family => ({
  parser,
  source: "sbi-shinsei-bank",
  dataset: null,
  key: () => parser,
});
const unitMonth = (parser: string, source: string, prefix = ""): Family => ({
  parser,
  source,
  dataset: null,
  key: (pick) => `${parser}-${pick(MONTHS)}`,
  unit: (pick) => `${prefix}${pick(MONTHS)}`,
});

/** One parser under two sources that share an account label: only the source tells its ids apart. */
const shared = (source: string): Family => ({
  parser: "sony-bank-wallet-history",
  source,
  dataset: null,
  key: (pick) => `wallet-${pick(MONTHS)}`,
});

const FAMILIES: readonly Family[] = [
  shared("wise"),
  shared("opal"),
  { parser: "synthetic-activity", source: "paypay", dataset: null, key: () => "activity" },
  sonyHistory("sony-bank-history-json"),
  sonyHistory("sony-bank-history-csv"),
  shinsei("sbi-shinsei-top-balances-and-activity"),
  shinsei("sbi-shinsei-savings-activity"),
  {
    parser: "prestia-bank-activity",
    source: "prestia",
    dataset: null,
    key: () => "activity",
    versions: ["1.0.0", "1.1.0"],
    extra: movement,
  },
  {
    parser: "prestia-bank-statement",
    source: "prestia",
    dataset: null,
    key: (pick) => `statement-${pick(MONTHS)}`,
    extra: movement,
  },
  {
    parser: "st-george-transactions",
    source: "st-george",
    dataset: null,
    key: () => "transactions",
    extra: (pick) => ({ balanceAfterMinor: pick([1, 2]), category: pick(["a", "b"]) }),
  },
  {
    parser: "myjcb-credit-ledger",
    source: "myjcb",
    dataset: "credit-ledger",
    key: (pick) => `conn-1/credit-ledger-0${pick(["0", "1"])}.json`,
  },
  {
    parser: "smbc-direct-transactions",
    source: "smbc-bank",
    dataset: "transactions-normalized",
    key: (pick) => `transactions-${pick(MONTHS)}.json`,
  },
  {
    parser: "global-pass-activity",
    source: "global-pass",
    dataset: "globalpass-activity",
    key: (pick) => `activity-${pick(MONTHS)}${pick(["", "-p2"])}.html`,
  },
  vpoint("v-point-balance-info", "balance-info"),
  vpoint("v-point-smfg-point", "smfg-point"),
  vpoint("v-point-history-page", "history-page-1"),
  {
    parser: "vpass-statement-page",
    source: "vpass",
    dataset: "statement-page",
    key: (pick) => `months/${pick(["209901", "209902"])}/page-${pick(["0", "1"])}.json`,
    unit: () => "card-001",
  },
  {
    parser: "moneyforward-monthly-transactions",
    source: "moneyforward-me",
    dataset: "monthly-transactions",
    key: (pick) => `transactions-${pick(MONTHS)}.json`,
    unit: (pick) => pick(["moneyforward-account-v1-a", "moneyforward-account-v2-b"]),
  },
  unitMonth("d-point-history", "d-point"),
  unitMonth("mufg-card-confirmed-usage", "mufg-card", "confirmed:"),
  unitMonth("mufg-card-unconfirmed-usage", "mufg-card", "unconfirmed:"),
];
const SOURCES = [...new Set(FAMILIES.map((family) => family.source))];

function random(seed: number): () => number {
  let state = Math.imul(seed, 104_729) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A parse of `artifact` with a few rows; only some are published, some of those twice. */
function parse(
  s: QualityStore,
  family: Family,
  artifact: number,
  next: () => number,
  pick: Pick,
): void {
  const previous = s.db
    .query(
      "SELECT parse_run_id AS id FROM published_parse_runs WHERE fetch_artifact_id=? AND parser_name=?",
    )
    .get(artifact, family.parser) as { id: number } | null;
  const id = s.id();
  // A parser has one parse per version and artifact; the suffix keeps them apart.
  const parsed = s.db
    .query("SELECT 1 FROM parse_runs WHERE fetch_artifact_id=? AND parser_name=?")
    .get(artifact, family.parser);
  const version = parsed === null ? pick(family.versions ?? ["1.0.0"]) : `1.0.${String(id)}`;
  s.db
    .query(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2099-06-01','pending','[]')",
    )
    .run(id, artifact, family.parser, version);
  const insert = s.db.query<unknown, SQLQueryBindings[]>(
    `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,amount_minor,amount_text,currency,description,as_of,raw_locator,extra_json)
     VALUES(?,?,?,?,?,'XTS',?,?,?,?)`,
  );
  const rows = next() < 0.2 ? 0 : 1 + Math.floor(next() * 5);
  for (let row = 0; row < rows; row += 1) {
    const amount = pick([1, 2]);
    insert.run(
      id,
      pick([`${family.source}:account-1`, `${family.source}:account-2`, "shared-account"]),
      pick([null, "id-1", "id-2", "id-3"]),
      amount,
      pick([String(amount), `${String(amount)}.00`]),
      pick(["one line", "oneline", "other"]),
      pick(["2099-01-02", "2099-01-02T10:00:00", "2099-02-03", "2099-01", null]),
      `row ${String(row)}`,
      JSON.stringify(family.extra?.(pick) ?? {}),
    );
  }
  s.db.query("UPDATE parse_runs SET status='ok' WHERE id=?").run(id);
  if (next() < 0.15) return;
  s.db
    .query(
      "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,?,?,'normal','pipeline','parse_ok','2099-06-01')",
    )
    .run(artifact, family.parser, previous?.id ?? null, id);
  if (previous === null)
    s.db
      .query(
        "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,?,'2099-06-01','normal')",
      )
      .run(artifact, family.parser, id, version);
  else
    s.db
      .query("UPDATE published_parse_runs SET parse_run_id=?,parser_version=? WHERE parse_run_id=?")
      .run(id, version, previous.id);
}

function randomStore(seed: number): QualityStore {
  const next = random(seed);
  const pick: Pick = (items) => items[Math.floor(next() * items.length)]!;
  const s = new QualityStore();
  for (const source of SOURCES) {
    const families = FAMILIES.filter((family) => family.source === source);
    for (let index = 0; index < 3; index += 1) {
      const specs = new Map<string, { family: Family; spec: ArtifactSpec }>();
      const units = new Set<string>();
      // V Point is current only when one run holds all of its pages.
      const captures = source === "v-point" ? families : [...families, pick(families)];
      for (const family of captures) {
        const unit = family.unit?.(pick);
        const key = family.key(pick);
        if (unit !== undefined) units.add(unit);
        specs.set(`${unit ?? ""}/${key}`, {
          family,
          spec: {
            key: unit === undefined ? key : `${key.startsWith("months/") ? "" : `${unit}/`}${key}`,
            dataset: family.dataset,
            ...(unit === undefined ? {} : { unit }),
            ...(family.parser === "myjcb-credit-ledger"
              ? {
                  period: pick([...MONTHS, "detailMonth-0"]),
                  state: pick(["confirmed", "unconfirmed"]),
                }
              : {}),
          },
        });
      }
      const chosen = [...specs.values()];
      const { run, artifacts } = s.run({
        source,
        at: `2099-0${String(1 + Math.floor(next() * 2))}-1${String(Math.floor(next() * 4))}T00:00:00.000Z`,
        outcome: next() < 0.85 ? "success" : "partial",
        units: Object.fromEntries(
          [...units].map((unit) => [
            unit,
            { outcome: next() < 0.85 ? ("success" as const) : ("failed" as const) },
          ]),
        ),
        artifacts: chosen.map(({ spec }) => spec),
      });
      artifacts.forEach((artifact, at) => {
        const { family } = chosen[at]!;
        if (next() < 0.92) parse(s, family, artifact, next, pick);
        if (next() < 0.2) parse(s, family, artifact, next, pick);
      });
      if (next() < 0.08)
        s.db
          .query(
            "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind,reason_code,recorded_at_ms) VALUES(?,'exclude_from_financial_views','synthetic-hide',0)",
          )
          .run(run);
    }
  }
  return s;
}

/** Lets a succeeded unit of a partial Vpass run count, as an operator does per dataset. */
function unitScope(db: Database): void {
  db.query(
    `INSERT INTO dataset_snapshot_policies(source_id,dataset,parser_name,policy_id,policy_version,required_parser_version,
       replaces_previous_on_complete_empty,unit_scope,updated_at_ms,snapshot_selection)
     SELECT 'vpass','statement-page','synthetic-other-parser',policy_id,policy_version,'1.0.0',
       replaces_previous_on_complete_empty,'unit',0,snapshot_selection FROM dataset_snapshot_policies LIMIT 1`,
  ).run();
}

const SEEDS = Array.from(
  { length: Number(process.env["KOGANE_RANDOM_SEEDS"] ?? 16) },
  (_, index) => index + 1,
);
const SCOPES: readonly CollectionScope[] = [
  {},
  WINDOW,
  ...SOURCES.map((source) => ({ source })),
  { source: "prestia", ...WINDOW },
  { account: "sony-bank:account-1" },
  { account: "shared-account" },
  { source: "st-george", account: "st-george:account-2", q: "one" },
  { q: "VPASS" },
  { source: "no-such-source" },
];

describe("the start returns what the shipped text returns", () => {
  const shown = new Set<string>();
  const ranked = new Set<string>();

  const same = (db: Database): void => {
    const all = (sql: string, args: readonly unknown[]) =>
      db.query(sql).all(...(args as SQLQueryBindings[])) as { parser?: string }[];
    for (const scope of SCOPES) {
      for (const offset of [0, 7]) {
        const page = transactionsSql(scope, offset);
        const rows = all(page.sql, page.args);
        expect(rows).toEqual(all(beforeTransactionCaptures(page.sql), page.args));
        for (const row of rows) shown.add(row.parser!.split("@")[0]!);
      }
      const { from: _from, to: _to, ...undatedScope } = scope;
      const count = undatedTransactionsSql(undatedScope);
      expect(all(count.sql, count.args)).toEqual(
        all(beforeTransactionCaptures(count.sql), count.args),
      );
    }
    // A published row of a visible run that the read leaves out: a rule decided.
    for (const row of db
      .query(
        `SELECT DISTINCT p.parser_name AS parser FROM published_parse_runs p
         JOIN transaction_observations t ON t.parse_run_id = p.parse_run_id
         WHERE t.id NOT IN (SELECT id FROM (${transactionsSql({}, 0).sql}))`,
      )
      .all(0) as { parser: string }[])
      ranked.add(row.parser);
  };

  for (const seed of SEEDS)
    test(`seed ${String(seed)}`, () => {
      const s = randomStore(seed);
      try {
        same(s.db);
        unitScope(s.db);
        same(s.db);
      } finally {
        s.db.close();
      }
    }, 30_000);

  test.if(SEEDS.length >= 16)("the stores drew every family, shown and left out", () => {
    const names = [...new Set(FAMILIES.map((family) => family.parser))].sort();
    expect([...ranked].sort()).toEqual(names);
    // ADR 0092: the JSON history is never listed.
    expect([...shown].sort()).toEqual(names.filter((name) => name !== "sony-bank-history-json"));
  });
});

describe("the plan without table statistics", () => {
  const OBSERVATIONS = /^(?:SCAN|SEARCH) (?:t|parse_row|unit_row|earlier)\b/u;

  test.each([
    ["page", transactionsSql(WINDOW, 0)],
    ["page of a source", transactionsSql({ source: "sony-bank", ...WINDOW }, 0)],
    ["undated count", undatedTransactionsSql({})],
    ["undated count of a source", undatedTransactionsSql({ source: "sony-bank" })],
  ])("%s reads observations by parse only", (_name, read) => {
    const db = fullCoreSchema();
    try {
      expect(
        db.query("SELECT name FROM sqlite_master WHERE name LIKE 'sqlite_stat%'").all(),
      ).toEqual([]);
      const plan = explain(db, read.sql, read.args).map((step) => step.detail);
      // `t` is also the alias of a run's terminal report inside the sealed views.
      const observations = plan.filter(
        (step) => OBSERVATIONS.test(step) && !step.includes("idx_fetch_run_reports"),
      );
      expect(observations.length).toBeGreaterThanOrEqual(3);
      for (const step of observations)
        expect(step).toMatch(/^SEARCH .* idx_txn_obs_parse_run \(parse_run_id=\?/u);
      // The rows come last: the captures drive them, and each is decided once.
      expect(plan.filter((step) => step === "SCAN capture")).toHaveLength(1);
      expect(plan.filter((step) => step === "MATERIALIZE transaction_captures")).toHaveLength(1);
      // The shipped text walked every stored observation.
      const before = explain(db, beforeTransactionCaptures(read.sql), read.args);
      expect(before.map((step) => step.detail)).toContain(
        "SCAN t USING INDEX idx_txn_obs_parse_run",
      );
    } finally {
      db.close();
    }
  });
});
