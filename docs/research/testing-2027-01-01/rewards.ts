// Dated replay for rewards.md. Use the two checkouts named there.
// Construct only synthetic, in-memory stores. No D1 or provider connections.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import type { Statement } from "bun:sqlite";

const profiles = ["ponta", "wester", "v-point-pay", "sparse"] as const;
type Profile = (typeof profiles)[number];
const [previous, mode = "--quick", ...extra] = process.argv.slice(2);
assert.ok(
  previous && (mode === "--quick" || mode === "--full") && !extra.length,
  "Pass the pre-fix checkout and optionally --quick or --full",
);

const file = (name: string) => pathToFileURL(resolve("packages/read-model", name)).href;
const { QualityStore } = await import(file("test/collection-quality-fixture.ts"));
const { storeMemo } = await import(file("test/snapshot-memo-fixture.ts"));
const {
  currentRewardBucketsSql,
  CURRENT_REWARD_HOLDINGS_PAGE_SQL,
  REWARD_READ_RELEASE: release,
} = await import(file("src/rewards.ts"));
// Load the pre-fix SQL from its original tree, including its imports.
const old = await import(
  pathToFileURL(resolve(previous, "packages/read-model/src/rewards.ts")).href
);
assert.equal(old.REWARD_READ_RELEASE, release);
const before: string = old.currentRewardBucketsSql();
const inline: string = currentRewardBucketsSql();
const allReads = [inline, currentRewardBucketsSql("memo"), CURRENT_REWARD_HOLDINGS_PAGE_SQL];
const orderings = (indices: number[]): number[][] =>
  indices.length === 0
    ? [[]]
    : indices.flatMap((x, i) =>
        orderings(indices.filter((_, j) => j !== i)).map((rest) => [x, ...rest]),
      );
const orders = orderings([0, 1, 2, 3]);
assert.equal(new Set(orders.map((p) => p.join(""))).size, 24);

// Snapshot tie winners in the current instant are C, B, A. For an event
// stream A has the greatest evidence row ID, so A, B, C. D is a day older
// despite having the greatest artifact ID. Neither list depends on SQL or
// claim insertion order.
const rules = {
  ponta: [
    "balance",
    "ponta-balance",
    "displayed_ponta_points",
    "PONTA_POINT",
    "ponta:member:points",
    "points:ponta",
    "member",
    "unclassified",
  ],
  wester: [
    "points-balance",
    "wester-points-balance",
    "displayed_wester_basic",
    "WESTER_POINT",
    "wester:member:points:basic",
    "points:wester",
    "member",
    "regular",
  ],
  "v-point-pay": [
    "notification-event",
    "v-point-pay-notification-event",
    "prepaid_balance_after_event",
    "JPY",
    "v-point-pay:prepaid-yen",
    "JPY",
    "prepaid-yen",
    "regular",
  ],
} as const;
const programFor = (p: Profile) => (p === "sparse" ? "ponta" : p);

type Capture = { run: number; artifact: number; parse: number; replacement: number; at: string };
type Claim = { index: number; holder: string; bucket: string; fact: number; quantity: string };
type Projection = [string, string, number, number, string];
type Winner = {
  holding_ref: string;
  bucket_ref: string;
  parse_run_id: number;
  source_fact_id: number;
  quantity_coefficient: string;
};
const encode = (rows: Projection[]) => JSON.stringify(rows);
function read(query: Statement, program: string | null): Projection[] {
  return (query.all(release, program, 0) as Winner[]).map((r) => [
    r.holding_ref,
    r.bucket_ref,
    r.parse_run_id,
    r.source_fact_id,
    r.quantity_coefficient,
  ]);
}

function probes(profile: Profile) {
  // Check textual anchors. If the query changes, do not report that an
  // unchanged statement survived a mutation.
  const result: Record<string, string> = {
    prior: before,
    ignoreVisibility: inline.replace(
      "CROSS JOIN financial_fetch_runs visible ON visible.id = artifact.fetch_run_id\n  CROSS JOIN published_parse_runs head",
      "CROSS JOIN published_parse_runs head",
    ),
    wrongInstant: inline.replace("tied.observed_at = c.observed_at AND ", ""),
    reverseWinner: inline.replace(
      profile === "v-point-pay"
        ? "DESC, tied.source_fact_id DESC, tied.id DESC LIMIT 1"
        : "ORDER BY CASE WHEN policy.snapshot_selection = 1 THEN pub.fetch_artifact_id ELSE 0 END DESC",
      profile === "v-point-pay"
        ? "DESC, tied.source_fact_id ASC, tied.id DESC LIMIT 1"
        : "ORDER BY CASE WHEN policy.snapshot_selection = 1 THEN pub.fetch_artifact_id ELSE 0 END ASC",
    ),
  };
  if (profile === "sparse" || profile === "wester") {
    result.wrongSlot = inline.replace("tied.bucket_ref = c.bucket_ref AND ", "");
    if (profile === "sparse")
      result.wrongHolder = inline.replace("AND tied.holding_ref = c.holding_ref", "");
  }
  if (profile === "v-point-pay")
    result.artifactFirst = inline.replaceAll("policy.snapshot_selection = 1", "1=1");
  else result.factOnly = inline.replaceAll("policy.snapshot_selection = 1", "0=1");
  for (const [key, sql] of Object.entries(result))
    assert.ok(sql.trim() !== inline.trim(), "Control did not change SQL: " + key);
  return result;
}

function check(profile: Profile) {
  const s = new QualityStore(),
    db = s.db;
  try {
    const source = programFor(profile),
      program = "program:" + source;
    const [dataset, parser, metric, instrument, account, unit, holding, kind] = rules[source];
    const captures: Capture[] = [],
      claims: Claim[] = [];
    const add = db.query(`INSERT INTO balance_observations(
    id,parse_run_id,source_account,metric,amount_text,amount_scale,instrument,
    observed_at,raw_locator,extra_json) VALUES(?,?,?,?,?,0,?,?,'json:$.amount',?)`);
    const standby = db.query(`INSERT INTO parse_runs(
    id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
    VALUES(?,?,?,'1.0.1','2099-01-04','ok','[]')`);
    const hold = program + ":" + holding;
    const slot = program + ":" + account;
    const slots: [holder: string, bucket: string][] =
      profile === "sparse"
        ? [
            ["A", "bucket-1"],
            ["A", "bucket-2"],
            ["B", "bucket-1"],
          ]
        : profile === "wester"
          ? [
              [hold, slot + ":row-1"],
              [hold, slot + ":row-2"],
            ]
          : [[hold, slot]];
    for (const [index, amount] of [563, 49, 203, 971].entries()) {
      const at = index === 3 ? "2099-01-01T00:00:00.000Z" : "2099-01-02T00:00:00.000Z";
      const {
        run,
        artifacts: [artifact],
      } = s.run({ source, at, artifacts: [{ key: "balance.json", dataset }], outcome: "success" });
      const parse = s.parse(artifact, parser, { kind: "published" });
      assert.ok(typeof parse === "number");
      const replacement = s.id();
      standby.run(replacement, artifact, parser);
      captures.push({ run, artifact, parse, replacement, at });
      if (index > 0) assert.ok(captures[index - 1]!.artifact < artifact);
      // Deliberately sparse, contract-level keys in a Ponta-registered
      // programme. The slots here differ from those emitted by the Ponta parser.
      if (profile === "sparse") {
        for (const [holder, bucket] of slots) {
          if ((index === 1 && holder === "B") || (index === 2 && bucket === "bucket-2")) continue;
          const pos = Number(bucket.at(-1));
          const quantity = String(amount + pos + (holder === "A" ? 100 : 200));
          const fact = 1000 - 10 * index + claims.length;
          add.run(fact, parse, holder + "-" + pos, metric, quantity, instrument, at, "{}");
          claims.push({ index, holder, bucket, fact, quantity });
        }
        continue;
      }
      // WESTER's two dated rows share the same basic balance observation.
      const fact = profile === "v-point-pay" && index === 3 ? 1010 : 1000 - 10 * index;
      const parts = profile === "wester" ? [amount - 11 - index, 11 + index] : [amount];
      const extra =
        profile === "wester"
          ? {
              _kogane: {
                validThroughRows: parts.map((n, i) => ({
                  quantity: String(n),
                  validThrough: String(2100 + i) + "-03-31",
                })),
              },
            }
          : {};
      add.run(fact, parse, account, metric, String(amount), instrument, at, JSON.stringify(extra));
      for (const [i, [holder, bucket]] of slots.entries())
        claims.push({ index, holder, bucket, fact, quantity: String(parts[i]) });
    }
    assert.ok(
      claims.every((a) =>
        claims.every((b) => a.index >= b.index || b.index === 3 || a.fact > b.fact),
      ),
    );
    const insert = db.query(`INSERT INTO reward_bucket_claims_v2(
    claim_digest,parse_run_id,source_fact_kind,source_fact_id,program_id,
    holding_ref,bucket_ref,bucket_kind,restriction_refs_json,unit_ref,
    quantity_coefficient,quantity_scale,quantity_status,observed_at,promotion_release,recorded_at)
    VALUES(?,?,'balance',?,?,?,?,?,'[]',?,?,0,'exact',?,?,?)`);
    const publish =
      db.query(`INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at)
    VALUES(?,?,?,?,'normal','synthetic','synthetic_publish','2099-01-04')`);
    const point = db.query(
      "UPDATE published_parse_runs SET parse_run_id=?, parser_version='1.0.1' WHERE fetch_artifact_id=? AND parser_name=?",
    );
    const hide = db.query(
      "INSERT INTO fetch_run_annotations(fetch_run_id,annotation_kind,reason_code,recorded_at_ms) VALUES(?,'exclude_from_financial_views','fixture',0)",
    );
    const reads = allReads.map((sql) => db.query(sql));
    const controls = Object.entries(probes(profile)).map(([key, sql]) => ({
      key,
      stmt: db.query(sql),
      differences: 0,
    }));
    const first: Record<string, unknown> = {};
    let states = 0,
      comparisons = 0;
    const priority = profile === "v-point-pay" ? [0, 1, 2, 3] : [2, 1, 0, 3];
    const candidates = slots.map(([holder, bucket]) =>
      priority.flatMap((index) =>
        claims.filter((r) => r.index === index && r.holder === holder && r.bucket === bucket),
      ),
    );
    const expected = (missing: number) => {
      const result: Projection[] = [];
      for (const slot of candidates) {
        const match = slot.find((r) => (missing & (1 << r.index)) === 0);
        if (match)
          result.push([
            match.holder,
            match.bucket,
            captures[match.index]!.parse,
            match.fact,
            match.quantity,
          ]);
      }
      return result;
    };
    type Masks = [excluded: number, replaced: number];
    const fullMasks = Array.from({ length: 256 }, (_, n): Masks => [n >> 4, n & 15]);
    const quickMasks: Masks[] = [
      [0, 0],
      [1, 0],
      [4, 0],
      [0, 1],
      [0, 4],
      [5, 2],
      [15, 0],
      [0, 15],
    ];
    const masks = mode === "--full" ? fullMasks : quickMasks;
    for (const order of orders) {
      db.run("SAVEPOINT claim_order");
      for (const i of order) {
        const { parse, at } = captures[i]!;
        for (const c of claims.filter((c) => c.index === i)) {
          insert.run(
            [release, c.fact, c.bucket].join("-"),
            parse,
            c.fact,
            program,
            c.holder,
            c.bucket,
            kind,
            unit,
            c.quantity,
            at,
            release,
            at,
          );
        }
      }
      for (const [excluded, replaced] of masks) {
        db.run("SAVEPOINT mask");
        for (const [i, c] of captures.entries()) {
          if (replaced & (1 << i)) {
            publish.run(c.artifact, parser, c.parse, c.replacement);
            assert.equal(point.run(c.replacement, c.artifact, parser).changes, 1);
          }
          if (excluded & (1 << i)) assert.equal(hide.run(c.run).changes, 1);
        }
        storeMemo(db);
        const model = expected(excluded | replaced);
        const wanted = encode(model);
        for (const [path, query] of reads.entries())
          for (const filter of [null, program]) {
            const rows = read(query, filter);
            if (encode(rows) !== wanted)
              assert.deepEqual(
                rows,
                model,
                JSON.stringify({ profile, order, excluded, replaced, path, filter }),
              );
            comparisons++;
          }
        for (const c of controls) {
          const rows = read(c.stmt, program);
          if (encode(rows) !== wanted) {
            c.differences++;
            first[c.key] ??= { order, excluded, replaced, expected: model, actual: rows };
          }
        }
        states++;
        db.run("ROLLBACK TO mask");
        db.run("RELEASE mask");
      }
      db.run("ROLLBACK TO claim_order");
      db.run("RELEASE claim_order");
    }
    assert.equal(states, 24 * masks.length);
    assert.equal(comparisons, states * 6);
    const differences = Object.fromEntries(controls.map((c) => [c.key, c.differences]));
    const recorded = profile === "sparse" ? [68, 512] : [64, 496];
    assert.equal(differences.prior, recorded[mode === "--full" ? 1 : 0]);
    console.log(
      JSON.stringify({
        profile,
        mode,
        release,
        orders: orders.length,
        masks: masks.length,
        states,
        comparisons,
        differences,
        first,
      }),
    );
    for (const c of controls) assert.ok(c.differences > 0, profile + " control survived: " + c.key);
  } finally {
    db.close();
  }
}
for (const p of profiles) check(p);
