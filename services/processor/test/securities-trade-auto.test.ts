// Rule `securities-trade-auto-v1` (services/processor/src/securities-trade-auto.ts,
// ADR 0157) on the complete CORE schema and the real identity policy: a listed
// execution becomes one sealed `trade` event; a listing read again writes
// nothing; the newest run that covers a date decides it, so a row it lists in
// place of another takes over that one's event first, and a row that is only
// missing keeps its event; an account or security recorded anew writes the
// event again; and a run whose inputs moved after the read writes nothing.
// Every value is synthetic.
import { afterAll, beforeAll, expect } from "bun:test";
import {
  SECURITIES_TRADE_ACTOR,
  SECURITIES_TRADE_WRITER_RELEASE,
} from "../../../packages/domain/src/securities-trade.ts";
import { resolveIdentity } from "../../../packages/identity/src/index.ts";
import { fullCoreDatabase } from "../../../packages/storage-d1/test/sqlite.ts";
import { planOf, tableScans } from "../../../packages/storage-d1/test/plan-check.ts";
import { identifyParse } from "../src/identity-store.ts";
import {
  SECURITIES_TRADE_ACCOUNTS_SQL,
  SECURITIES_TRADE_CURSOR_SQL,
  SECURITIES_TRADE_GUARD_SQL,
  SECURITIES_TRADE_HEADS_SQL,
  SECURITIES_TRADE_MARKS_SQL,
  SECURITIES_TRADE_PER_RUN,
  SECURITIES_TRADE_PRODUCER,
  SECURITIES_TRADE_READS,
  SECURITIES_TRADE_ROWS_SQL,
  SECURITIES_TRADE_TOUCHED_SQL,
  SECURITIES_TRADE_WINDOWS_SQL,
  securitiesTradeAutoLane,
  type SecuritiesTradeAutoResult,
} from "../src/securities-trade-auto.ts";
import { publishParse, seedArtifact, startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

// The cases share one store and build on each other's writes
// (docs/ci.md, Miniflare under Bun; test/support/settle.ts).
const { mf, env } = await startPipeline();
const db = env.DB;
const test = settledTest();
afterAll(async () => {
  await mf.dispose();
});

let clock = Date.parse("2098-06-01T00:00:00.000Z");
/** Later than every earlier one: captures and runs are ordered by it. */
const tick = () => new Date((clock += 1000));

interface Trade {
  id: string;
  day: string;
  type?: string;
  /** 預り of a domestic row, `specificAccountCode` of a foreign one. */
  custody?: string;
  quantity?: string;
  code?: string;
}
interface Capture {
  market?: "domestic" | "foreign";
  from?: string;
  to?: string;
  producer?: string;
  unpublished?: boolean;
  warnings?: string[];
}
let parse = 1000;

async function store(
  dataset: string,
  parser: string,
  rows: (id: number) => D1PreparedStatement[],
  { producer = SECURITIES_TRADE_PRODUCER, unpublished, warnings = [] }: Capture = {},
) {
  const id = ++parse;
  await seedArtifact(
    env,
    id,
    "sbi-securities",
    dataset,
    `synthetic-${id}`,
    { id },
    true,
    tick().getTime(),
    undefined,
    producer,
  );
  await db.batch([
    db
      .prepare(
        "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'0.1.0','2098-05-31','ok',?)",
      )
      .bind(id, id, parser, JSON.stringify(warnings)),
    ...rows(id),
  ]);
  if (unpublished !== true) await publishParse(db, id);
  await identifyParse(
    db,
    {
      id,
      artifact_id: id,
      source_id: "sbi-securities",
      producer_id: producer,
      fetch_run_id: id,
    },
    resolveIdentity,
  );
  return id;
}

/** One run with one listing of the period `from` to `to`, by default a complete one. */
async function listing(rows: readonly Trade[], options: Capture = {}) {
  const { market = "domestic", from = "2098-01-01", to = "2098-03-31" } = options;
  return store(
    `${market}-trade-records`,
    `sbi-${market}-trade-records`,
    (id) => [
      db
        .prepare(
          "INSERT INTO fetch_run_ranges(fetch_run_id,range_key,range_kind,precision,start_value,end_value,start_inclusive,end_inclusive) VALUES(?,?,'requested','date',?,?,1,1)",
        )
        .bind(id, `synthetic-${id}:requested`, from, to),
      ...rows.map((row, index) => {
        const code = row.code ?? "0001";
        const extra =
          market === "domestic"
            ? {
                tradeType: row.type ?? "株式現物買",
                accountLabel: row.custody ?? "特定",
                quantity: row.quantity ?? "100",
                valueDate: "2098-04-02",
                issueCode: code,
                marketLabel: "東証",
              }
            : {
                tradeRecordTypeCode: row.type ?? "TRADE_BUY",
                specificAccountCode: row.custody ?? "SPECIFIC",
                tradeCurrencyCode: "USD",
                settlementCurrencyCode: "USD",
                securities: { securitiesCode: code, countryCode: "US" },
                _kogane: { quantityText: row.quantity ?? "1.5", valueDate: "2098-04-02" },
              };
        return db
          .prepare(
            `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,amount_text,amount_scale,currency,description,as_of,raw_locator,extra_json)
 VALUES(?,?,?,'1000',0,?,'synthetic',?,?,?)`,
          )
          .bind(
            id,
            `sbi-securities:${market}`,
            row.id,
            market === "domestic" ? "JPY" : "USD",
            row.day,
            `synthetic-${index}`,
            JSON.stringify(extra),
          );
      }),
    ],
    options,
  );
}

/** One capture of the holdings page of a custody: what makes its account known. */
const holdings = (deposit: string) =>
  store("domestic-cash-positions", "sbi-domestic-cash-positions", (id) => [
    db
      .prepare(
        "INSERT INTO position_observations(parse_run_id,source_account,security_code,market,quantity_text,quantity_scale,currency,raw_locator,extra_json) VALUES(?,?,'0001','XTKS','100',0,'JPY','synthetic',?)",
      )
      .bind(
        id,
        `sbi-securities:domestic:deposit-type=${deposit}`,
        JSON.stringify({ depositTypeCode: deposit }),
      ),
  ]);

const lane = (database: D1Database = db) => securitiesTradeAutoLane(database, tick().toISOString());
const zero: SecuritiesTradeAutoResult = {
  listed: 0,
  recognized: 0,
  revised: 0,
  withdrawn: 0,
  unlisted: 0,
  refused: 0,
  skipped: {},
};
const count = async (sql: string) => (await db.prepare(sql).first<{ n: number }>())!.n;
const cursorRow = () => db.prepare(SECURITIES_TRADE_CURSOR_SQL).first();
/** The cursor once this release has judged by everything stored. */
const readAll = async () => {
  const { identity_epoch: _epoch, ...marks } = (await db
    .prepare(SECURITIES_TRADE_MARKS_SQL)
    .first())!;
  return { ...marks, reads: SECURITIES_TRADE_READS };
};
/** Every row with a live claim: its id and the event revision that holds it. */
const held = async () =>
  Object.fromEntries(
    (
      await db
        .prepare(
          `SELECT json_extract(c.consumption_key,'$[4]') AS id,r.revision FROM economic_event_revisions r
 JOIN economic_claims c ON c.event_id=r.event_id AND c.revision=r.revision WHERE r.superseded_by IS NULL ORDER BY 1`,
        )
        .all<{ id: string; revision: number }>()
    ).results.map((row) => [row.id, row.revision]),
  );
/** `db`, running `before` once, ahead of the first batch: between the run's reads and its write. */
function racing(before: () => Promise<unknown>): D1Database {
  let moved = false;
  return new Proxy(db, {
    get(target, property) {
      if (property !== "batch") {
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (statements: D1PreparedStatement[]) => {
        if (!moved) {
          moved = true;
          await before();
        }
        return target.batch(statements);
      };
    },
  });
}

/** A newer parse of a listing, published and not identified. */
async function reparse(id: number, warnings: readonly string[]) {
  const next = id + 5000;
  await db
    .prepare(
      "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,'sbi-domestic-trade-records','0.2.0','2098-06-02','ok',?)",
    )
    .bind(next, id, JSON.stringify(warnings))
    .run();
  await publishParse(db, next);
}

const BUY: Trade = { id: "buy", day: "2098-02-10" };
const SELL: Trade = { id: "sell", day: "2098-02-12", type: "株式現物売", custody: "NISA(成)" };
const ABROAD: Trade = { id: "abroad", day: "2098-02-12" };

beforeAll(async () => {
  await holdings("0");
}, 60000);

test("with no listing it reads only its marks", async () => {
  expect(await lane()).toEqual(zero);
  expect(await cursorRow()).toEqual(await readAll());
}, 60000);

test("a listed execution becomes one sealed and logged trade; one that cannot be read is counted", async () => {
  await listing([BUY, SELL, { id: "margin", day: "2098-02-12", type: "信用新規買" }]);
  expect(await lane()).toEqual({
    ...zero,
    listed: 3,
    recognized: 1,
    // No holdings page of the sale's custody was stored yet.
    skipped: { trade_type_unmapped: 1, account_unresolved: 1 },
  });
  const event = await db
    .prepare(`SELECT r.revision,r.kind,r.state,r.basis,r.effective_time_json,d.method,d.actor_id,d.decision_kind,d.operation_id,
 s.writer_release,s.leg_count,s.claim_count,s.time_count,s.effect_count,s.identity_pins_json,l.kind AS commit_kind,l.principal,
 g.subject_ref,g.coefficient,g.scale,g.role,g.basis AS leg_basis,
 (SELECT json_group_array(key) FROM json_each(s.identity_pins_json) WHERE key IN (
   SELECT 'instrument_mapping:'||g.unit_ref UNION ALL
   SELECT 'account_mapping:'||m.source_account_id FROM account_mappings m WHERE g.subject_ref='account:'||m.account_id)) AS pinned
 FROM economic_event_revisions r JOIN decision_revisions d ON d.id=r.decision_revision_id
 JOIN economic_revision_seals s ON s.event_id=r.event_id AND s.revision=r.revision
 JOIN economic_commit_log l ON l.core_epoch=s.core_epoch AND l.commit_seq=s.commit_seq
 JOIN economic_legs g ON g.event_id=r.event_id AND g.revision=r.revision`)
    .first<Record<string, unknown>>();
  expect(event).toMatchObject({
    revision: 1,
    kind: "trade",
    state: "executed",
    basis: "trade-date",
    method: "rule",
    actor_id: SECURITIES_TRADE_ACTOR,
    decision_kind: "accept",
    operation_id: null,
    writer_release: SECURITIES_TRADE_WRITER_RELEASE,
    leg_count: 1,
    claim_count: 1,
    time_count: 2,
    effect_count: 0,
    commit_kind: "securities-trade.recognize",
    principal: SECURITIES_TRADE_ACTOR,
    coefficient: "100",
    scale: 0,
    role: "increase",
    leg_basis: "trade-date",
  });
  expect(JSON.parse(event!["pinned"] as string)).toHaveLength(2);
  // The account is the one the holdings of this custody are listed under.
  expect(event!["subject_ref"]).toBe(
    `account:${
      (await db
        .prepare(
          `SELECT m.account_id FROM account_mappings m JOIN source_accounts s ON s.id=m.source_account_id WHERE s.reference_json='["sbi-securities:domestic:deposit-type=0"]'`,
        )
        .first<{ account_id: string }>())!.account_id
    }`,
  );
  expect(
    (
      await db
        .prepare(
          "SELECT role,json_extract(temporal_json,'$.value') AS value FROM economic_event_times ORDER BY role",
        )
        .all()
    ).results,
  ).toEqual([
    { role: "settlement", value: "2098-04-02" },
    { role: "trade", value: "2098-02-10" },
  ]);
  expect(await count("SELECT count(*) AS n FROM unlogged_economic_revisions")).toBe(0);
  expect(await lane()).toEqual(zero);
}, 60000);

test("the holdings page of its custody names the account later: the sale is recognised then", async () => {
  await holdings("H");
  expect(await lane()).toMatchObject({ listed: 3, recognized: 1, revised: 0 });
  expect(await held()).toEqual({ buy: 1, sell: 1 });
}, 60000);

test("a foreign execution is recognised under its own custody", async () => {
  await listing([ABROAD], { market: "foreign" });
  expect(await lane()).toMatchObject({ recognized: 1, revised: 0, withdrawn: 0 });
  expect(await held()).toEqual({ abroad: 1, buy: 1, sell: 1 });
  expect(
    await db
      .prepare("SELECT coefficient,scale,role FROM economic_legs WHERE scale=1")
      .first<object>(),
  ).toEqual({ coefficient: "15", scale: 1, role: "increase" });
}, 60000);

test("the same rows captured again write nothing, and neither does another release's cursor", async () => {
  await listing([BUY, SELL]);
  await listing([ABROAD], { market: "foreign" });
  expect(await lane()).toEqual({ ...zero, listed: 3 });
  await db.prepare("UPDATE securities_trade_cursor SET reads='another release'").run();
  expect(await lane()).toEqual({ ...zero, listed: 3 });
  expect(await cursorRow()).toEqual(await readAll());
}, 60000);

test("an execution that only left the period keeps its event, and a listing that cannot be read decides nothing", async () => {
  await listing([], { from: "2098-02-12", to: "2098-03-31" });
  // The sale is on the first day of that period: the older run still decides it.
  expect(await lane()).toEqual({ ...zero, listed: 3 });
  // Another producer's rows have other keys.
  await listing([{ ...BUY, id: "copy" }], { producer: "collector-r2-importer" });
  await listing([ABROAD], { market: "foreign" });
  expect(await lane()).toEqual({ ...zero, listed: 3 });
  // A parse with a warning may be cut, and an unpublished one was not accepted:
  // their dates are not judged, not even by the run before.
  await listing([{ ...BUY, id: "cut" }], { warnings: ["synthetic"] });
  expect(await lane()).toEqual({ ...zero, listed: 1 });
  await listing([{ ...BUY, id: "candidate" }], { unpublished: true });
  await holdings("0");
  await db.prepare("UPDATE securities_trade_cursor SET reads=''").run();
  expect(await lane()).toEqual({ ...zero, listed: 1 });
  expect(await held()).toEqual({ abroad: 1, buy: 1, sell: 1 });
}, 60000);

test("an execution on the last day of the period waits for a run that covers the next day", async () => {
  const late: Trade = { id: "late", day: "2098-03-31" };
  await listing([BUY, SELL, late]);
  expect(await lane()).toEqual({ ...zero, listed: 3 });
  await listing([BUY, SELL, late], { to: "2098-04-01" });
  expect(await lane()).toMatchObject({ listed: 4, recognized: 1 });
  expect(await held()).toEqual({ abroad: 1, buy: 1, late: 1, sell: 1 });
}, 60000);

test("a row that is only missing keeps its event, and its date takes no new one it could be", async () => {
  await listing([]);
  expect(await lane()).toEqual({ ...zero, listed: 2, unlisted: 2 });
  // Two rows of one day, of which the next listing has neither but one new row.
  const day = "2098-02-20";
  const pair = [
    { id: "pair-1", day },
    { id: "pair-2", day },
  ];
  await listing([BUY, SELL, ...pair]);
  expect(await lane()).toMatchObject({ recognized: 2, unlisted: 0 });
  const other = { id: "other", day: "2098-02-21" };
  await listing([BUY, SELL, { id: "pair-3", day }, other]);
  expect(await lane()).toMatchObject({ withdrawn: 0, recognized: 1, unlisted: 2 });
  expect(await held()).toEqual({
    abroad: 1,
    buy: 1,
    late: 1,
    other: 1,
    "pair-1": 1,
    "pair-2": 1,
    sell: 1,
  });
  // The second one's replacement appears too.
  await listing([BUY, SELL, { id: "pair-3", day }, { id: "pair-4", day }, other]);
  expect(await lane()).toMatchObject({ withdrawn: 2, recognized: 2, unlisted: 0 });
  // Back to the rows the next cases start from.
  await listing([BUY, SELL, ...pair, other]);
  expect(await lane()).toMatchObject({ withdrawn: 2, recognized: 2 });
}, 60000);

/** The rows of the case above, listed unchanged from here on. */
const SETTLED: readonly Trade[] = [
  { id: "pair-1", day: "2098-02-20" },
  { id: "pair-2", day: "2098-02-20" },
  { id: "other", day: "2098-02-21" },
];
const settled = { other: 1, "pair-1": 3, "pair-2": 3 };

test("a row the provider changed: the old event is withdrawn, the new row recognised, never both", async () => {
  await listing([{ ...BUY, id: "buy-2", quantity: "200" }, SELL, ...SETTLED]);
  expect(await lane()).toMatchObject({ withdrawn: 1, recognized: 1 });
  // `late` is on the last day of the new run's period, so the older run decides it.
  expect(await held()).toEqual({ abroad: 1, "buy-2": 1, late: 1, sell: 1, ...settled });
  const withdrawn = await db
    .prepare(`SELECT r.revision,r.state,r.unknown_reason,l.kind,json_array_length(l.released_json) AS released,
 (SELECT count(*) FROM economic_legs g WHERE g.event_id=r.event_id AND g.revision=r.revision) AS legs
 FROM economic_event_revisions r JOIN economic_revision_seals s ON s.event_id=r.event_id AND s.revision=r.revision
 JOIN economic_commit_log l ON l.core_epoch=s.core_epoch AND l.commit_seq=s.commit_seq
 WHERE r.superseded_by IS NULL AND r.state='unknown'`)
    .first<object>();
  expect(withdrawn).toEqual({
    revision: 2,
    state: "unknown",
    unknown_reason: "conflicting_evidence",
    kind: "securities-trade.withdraw",
    released: 1,
    legs: 0,
  });
  // The first row comes back: its event goes on where it stopped.
  await listing([BUY, SELL, ...SETTLED]);
  expect(await lane()).toMatchObject({ withdrawn: 1, recognized: 1 });
  expect(await held()).toEqual({ abroad: 1, buy: 3, late: 1, sell: 1, ...settled });
  expect(await count("SELECT count(*) AS n FROM unlogged_economic_revisions")).toBe(0);
}, 60000);

test("a withdrawal that writes nothing keeps the changed row from being recognised", async () => {
  await listing([{ ...BUY, id: "buy-3" }, SELL, ...SETTLED]);
  // An account is recorded between the read and the write.
  expect(await lane(racing(() => holdings("9")))).toMatchObject({
    withdrawn: 0,
    recognized: 0,
    refused: 1,
  });
  expect(await held()).toEqual({ abroad: 1, buy: 3, late: 1, sell: 1, ...settled });
  const failing = racing(() => Promise.reject(new Error("synthetic failure")));
  await expect(lane(failing)).rejects.toThrow("synthetic failure");
  expect(await held()).toEqual({ abroad: 1, buy: 3, late: 1, sell: 1, ...settled });
  expect(await lane()).toMatchObject({ withdrawn: 1, recognized: 1, refused: 0 });
  expect(await held()).toEqual({ abroad: 1, "buy-3": 1, late: 1, sell: 1, ...settled });
}, 60000);

test("a listing whose publication moved after the read decides nothing", async () => {
  const id = await listing([BUY, SELL, ...SETTLED]);
  expect(await lane(racing(() => reparse(id, ["synthetic"])))).toMatchObject({
    withdrawn: 0,
    recognized: 0,
    refused: 1,
  });
  // Its dates are not judged now; `late` and the foreign one are on other runs.
  expect(await lane()).toEqual({ ...zero, listed: 2 });
  expect(await held()).toEqual({ abroad: 1, "buy-3": 1, late: 1, sell: 1, ...settled });
}, 60000);

test("a new parse of the newest listing does not bring back what an older one lists", async () => {
  await listing([BUY, SELL, ...SETTLED]);
  const id = await listing([{ ...BUY, id: "buy-3" }, SELL, ...SETTLED]);
  expect(await lane()).toEqual({ ...zero, listed: 7 });
  // Published, and not identified yet: the older listing has BUY.
  await reparse(id, []);
  await db.prepare("UPDATE securities_trade_cursor SET reads=''").run();
  expect(await lane()).toEqual({ ...zero, listed: 2 });
  expect(await held()).toEqual({ abroad: 1, "buy-3": 1, late: 1, sell: 1, ...settled });
}, 60000);

test("a publication that moves back to an identified parse is noticed without a new identity", async () => {
  await listing([BUY, SELL, ...SETTLED]);
  const id = await listing([{ ...BUY, id: "buy-3" }, SELL, ...SETTLED]);
  await reparse(id, ["synthetic"]);
  expect(await lane()).toEqual({ ...zero, listed: 2 });
  await publishParse(db, id);
  expect(await lane()).toEqual({ ...zero, listed: 7 });
}, 60000);

test("an account recorded anew: the event is written again under it, and only that one", async () => {
  await db
    .prepare(`INSERT INTO account_mappings(id,source_account_id,revision,account_id,method,reason,policy_version,created_at,label,status)
 SELECT 'synthetic-mapping',m.source_account_id,m.revision+1,m.account_id,m.method,m.reason,m.policy_version,m.created_at,m.label,m.status
 FROM account_mappings m JOIN source_accounts s ON s.id=m.source_account_id WHERE s.reference_json='["sbi-securities:domestic:deposit-type=H"]'`)
    .run();
  expect(await lane()).toEqual({ ...zero, listed: 7, revised: 1 });
  expect(await held()).toEqual({ abroad: 1, "buy-3": 1, late: 1, sell: 2, ...settled });
  expect(await lane()).toEqual(zero);
}, 60000);

test("at most ten writes a run; the rest at the next, and nothing new before the last withdrawal", async () => {
  const many = (name: string) =>
    Array.from({ length: SECURITIES_TRADE_PER_RUN + 2 }, (_, index) => ({
      id: `${name}-${index}`,
      day: "2098-02-25",
    }));
  const kept = [{ ...BUY, id: "buy-3" }, SELL, ...SETTLED];
  await listing([...kept, ...many("a")]);
  const cursor = await cursorRow();
  expect(await lane()).toMatchObject({ recognized: SECURITIES_TRADE_PER_RUN });
  expect(await cursorRow()).toEqual(cursor);
  expect(await lane()).toMatchObject({ recognized: 2 });
  expect(await cursorRow()).toEqual(await readAll());
  await listing([...kept, ...many("b")]);
  expect(await lane()).toMatchObject({ withdrawn: SECURITIES_TRADE_PER_RUN, recognized: 0 });
  expect(await lane()).toMatchObject({ withdrawn: 2, recognized: SECURITIES_TRADE_PER_RUN - 2 });
  expect(await lane()).toMatchObject({ withdrawn: 0, recognized: 4 });
  expect(Object.keys(await held()).filter((id) => /^[ab]-/u.test(id))).toEqual(
    many("b")
      .map((row) => row.id)
      .sort(),
  );
  expect(await lane()).toEqual(zero);
}, 60000);

test("every read seeks an index", () => {
  const core = fullCoreDatabase();
  try {
    for (const sql of [
      SECURITIES_TRADE_MARKS_SQL,
      SECURITIES_TRADE_CURSOR_SQL,
      SECURITIES_TRADE_TOUCHED_SQL,
      SECURITIES_TRADE_WINDOWS_SQL,
      SECURITIES_TRADE_ROWS_SQL,
      SECURITIES_TRADE_ACCOUNTS_SQL,
      SECURITIES_TRADE_HEADS_SQL,
      `SELECT 1 WHERE ${SECURITIES_TRADE_GUARD_SQL}`,
    ])
      expect({ sql, scans: tableScans(core, sql, planOf(core, sql)) }).toEqual({ sql, scans: [] });
  } finally {
    core.close();
  }
});
