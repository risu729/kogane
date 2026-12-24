// The `account_connection_review` lane (src/account-connection-review.ts, ADR
// 0133) over every CORE migration on the minimal Layer A stub. MoneyForward
// detail pages, SMBC normalized balances and PRESTIA pages are seeded as raw
// objects of sealed runs; every name and number is invented.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import { sanitizePrestiaBankPage } from "../../../packages/parsers/src/parsers/prestia-bank-html.ts";
import { prestiaBankHtml } from "../../../packages/parsers/test/prestia-bank-fixture.ts";
import { listAccountConnections } from "../../../packages/application/src/query/account-connections.ts";
import { LINK_STATUS_PARSER } from "../../../packages/read-model/src/collection-quality.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import {
  INSTITUTION_TOTAL_METRIC,
  INSTITUTION_TOTAL_PARSER,
  INSTITUTION_TOTALS_SQL,
  PRODUCT_MISSING_LOCATOR,
} from "../../../packages/read-model/src/institution-totals.ts";
import {
  ACCOUNT_CONNECTION_REVIEW_SQL,
  accountConnectionReviewLane,
} from "../src/account-connection-review.ts";
import { migratedDatabase } from "../../../packages/application/test/sqlite-store.ts";
import { startPipeline } from "./harness.ts";

const MF = "collector-moneyforward-me";
const IMPORTER = "collector-r2-importer";
const SMBC_KEY = `moneyforward-account-v2-${"a".repeat(64)}`;
const PRESTIA_KEY = `moneyforward-account-v2-${"b".repeat(64)}`;
const CARD_KEY = `moneyforward-account-v2-${"c".repeat(64)}`;

let mf: Miniflare;
let env: Env;
let nextId = 100;

beforeAll(async () => {
  ({ mf, env } = await startPipeline());
  // The card connection's related source, as in production's sources table.
  await env.DB.prepare("INSERT INTO sources (id,provider) VALUES('vpass','vpass')").run();
}, 120_000);
afterAll(async () => {
  await mf.dispose();
});

async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** One sealed run of `source` whose units each hold artifacts of raw text. */
const terminalReport = (runId: number, outcome: "success" | "partial" = "success") =>
  env.DB.prepare("INSERT INTO fetch_run_reports VALUES(?,'terminal',?,?,?)").bind(
    runId,
    outcome,
    Date.now(),
    Date.now(),
  );

async function seedRun(run: {
  source: string;
  producer: string;
  outcome?: "success" | "partial";
  /** False leaves the run without its terminal report, as while it is registered. */
  terminal?: boolean;
  units: {
    key: string;
    /** Default success; a failed unit with a partial run is a sibling failure. */
    outcome?: "success" | "failed";
    /** `key` is the artifact's own; without one it is named after its dataset and id. */
    artifacts: { dataset: string; text: string; key?: string }[];
  }[];
}): Promise<{ runId: number; artifactIds: number[] }> {
  const runId = nextId++;
  const now = Date.now();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("INSERT OR IGNORE INTO sources (id,provider) VALUES(?,?)").bind(
      run.source,
      run.source,
    ),
    env.DB.prepare("INSERT OR IGNORE INTO producers VALUES(?)").bind(run.producer),
    env.DB.prepare("INSERT INTO acquisition_sessions(id,external_session_id) VALUES(?,?)").bind(
      runId,
      `run-${String(runId)}`,
    ),
    env.DB.prepare(
      "INSERT INTO fetch_runs(id,source_id,acquisition_session_id,producer_id,first_recorded_at_ms) VALUES(?,?,?,?,?)",
    ).bind(runId, run.source, runId, run.producer, now),
  ];
  if (run.terminal !== false) statements.push(terminalReport(runId, run.outcome ?? "success"));
  const artifactIds: number[] = [];
  for (const unit of run.units) {
    const unitId = nextId++;
    statements.push(
      env.DB.prepare(
        "INSERT INTO fetch_units(id,fetch_run_id,unit_key,unit_kind) VALUES(?,?,?,'connection')",
      ).bind(unitId, runId, unit.key),
      env.DB.prepare(
        "INSERT INTO fetch_unit_reports(fetch_unit_id,report_kind,normalized_outcome,safe_failure_code) VALUES(?,'terminal',?,NULL)",
      ).bind(unitId, unit.outcome ?? "success"),
    );
    for (const artifact of unit.artifacts) {
      const id = nextId++;
      const bytes = new TextEncoder().encode(artifact.text);
      const sha = await digest(bytes);
      await env.EVIDENCE.put(sha, bytes);
      artifactIds.push(id);
      statements.push(
        env.DB.prepare("INSERT OR IGNORE INTO raw_objects VALUES(?,?,?)").bind(
          sha,
          bytes.length,
          sha,
        ),
        env.DB.prepare(
          "INSERT INTO fetch_artifacts(id,fetch_run_id,source_id,dataset,artifact_key,fetch_unit_id,declared_media_type,fetched_at_ms,recorded_at_ms,sha256,artifact_role) VALUES(?,?,?,?,?,?,'text/html',?,?,?,'provider_response')",
        ).bind(
          id,
          runId,
          run.source,
          artifact.dataset,
          artifact.key ?? `${artifact.dataset}-${String(id)}`,
          unitId,
          now,
          now,
          sha,
        ),
      );
    }
  }
  await env.DB.batch(statements);
  await env.DB.prepare("INSERT INTO fetch_run_seals(fetch_run_id,sealed_at_ms) VALUES(?,?)")
    .bind(runId, now)
    .run();
  return { runId, artifactIds };
}

const detailPage = (heading: string, rows: [string, string, string][]) =>
  `<html><body><h1>${heading}</h1><table class="table table-bordered"><tr><th>名称</th><th>種類</th><th>番号</th><th>残高</th></tr>${rows
    .map(
      ([name, product, number]) =>
        `<tr><td>${name}</td><td>${product}</td><td>${number}</td><td>0</td></tr>`,
    )
    .join("")}</table></body></html>`;

/** A MoneyForward run: its accounts index and one detail page per connection. */
function moneyForwardRun(smbcYen = "123456", terminal = true) {
  return seedRun({
    source: "moneyforward-me",
    producer: MF,
    terminal,
    units: [
      { key: "accounts-index", artifacts: [{ dataset: "accounts-index", text: "<html></html>" }] },
      {
        key: SMBC_KEY,
        artifacts: [
          {
            dataset: "account-detail",
            text: detailPage("三井住友銀行", [
              ["架空 支店", "残高別普通", smbcYen],
              ["架空 支店", "外貨", "765432"],
            ]),
          },
        ],
      },
      {
        key: PRESTIA_KEY,
        artifacts: [
          {
            dataset: "account-detail",
            text: detailPage("SMBC信託銀行プレスティア(旧シティバンク)", [
              ["架空", "円普通預金", "03141592"],
              ["架空", "プレスティア マルチマネー口座外貨普通預金", "24682468"],
            ]),
          },
        ],
      },
      {
        key: CARD_KEY,
        artifacts: [
          {
            dataset: "account-detail",
            text: detailPage("三井住友カード (VpassID)", [["", "架空カード", ""]]),
          },
        ],
      },
    ],
  });
}

async function sourceAccount(id: string, source: string, producer: string, reference: string) {
  await env.DB.prepare("INSERT OR IGNORE INTO producers VALUES(?)").bind(producer).run();
  await env.DB.prepare("INSERT OR IGNORE INTO sources (id,provider) VALUES(?,?)")
    .bind(source, source)
    .run();
  await env.DB.prepare("INSERT INTO source_accounts VALUES(?,?,?,?)")
    .bind(id, source, producer, JSON.stringify([reference]))
    .run();
}

interface V2Row {
  producer_id: string;
  connection_key: string;
  revision: number;
  status: string;
  related_source_id: string | null;
  reason_code: string;
  direct_reference_ids_json: string;
}
/** The `connection_contains` decisions recorded about one direct account, oldest first. */
const containment = async (toRef: string) =>
  (
    await env.DB.prepare(
      `SELECT r.status,d.method,d.actor_id AS actor,d.revision FROM entity_relations r
 JOIN decision_revisions d ON d.id=r.decision_revision_id
 WHERE r.kind='connection_contains' AND r.to_ref=? ORDER BY r.created_at,d.revision`,
    )
      .bind(toRef)
      .all()
  ).results;
const v2Rows = async () =>
  (
    await env.DB.prepare(
      "SELECT producer_id,connection_key,revision,status,related_source_id,reason_code,direct_reference_ids_json FROM account_connection_reviews_v2 ORDER BY id",
    ).all<V2Row>()
  ).results;

describe("account connection review lane", () => {
  test("does nothing before any MoneyForward run", async () => {
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      evaluated: false,
      written: 0,
    });
  });

  test("confirms SMBC and PRESTIA by number and keeps the card unresolved", async () => {
    await sourceAccount(
      "sa-smbc-yen",
      "smbc-bank",
      "collector-smbc-direct",
      "smbc-bank:ordinary-yen",
    );
    for (const [id, reference] of [
      ["sa-prestia-yen", "prestia-bank:account:3141592:JPY"],
      ["sa-prestia-mm-jpy", "prestia-bank:account:24682468:JPY"],
      ["sa-prestia-mm-eur", "prestia-bank:account:24682468:EUR"],
      ["sa-prestia-term", "prestia-bank:account:24682468:EUR:deposit:54321"],
      ["sa-prestia-chf", "prestia-bank:account:13571357:CHF"],
    ] as const)
      await sourceAccount(id, "prestia", "collector-prestia-bank", reference);
    await seedRun({
      source: "smbc-bank",
      producer: "collector-smbc-direct",
      units: [
        {
          key: "account",
          artifacts: [
            {
              dataset: "balance-normalized",
              text: JSON.stringify({
                observedAt: "2099-01-01T00:00:00.000Z",
                account: {
                  basis: "authenticated-request-v1",
                  accountType: "ordinary",
                  branchCode: "123",
                  accountNumber: "0123456",
                },
                currency: "JPY",
                amount: 1,
              }),
            },
          ],
        },
      ],
    });
    await seedRun({
      source: "prestia",
      producer: "collector-prestia-bank",
      units: [
        {
          key: "balance-summary",
          artifacts: [
            {
              dataset: "prestia-bank-balance-html",
              text: sanitizePrestiaBankPage(prestiaBankHtml()),
            },
          ],
        },
      ],
    });
    // An agent's proposal on one PRESTIA account is not a decision.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,reason,evidence_refs_json,created_at)
 VALUES('dr-proposal','relation','rel-proposal',1,'propose','ai','agent:test','proposed','[]','2000-01-01T00:00:00.000Z')`,
      ),
      env.DB.prepare(
        `INSERT INTO entity_relations(id,kind,from_ref,to_ref,status,decision_revision_id,evidence_refs_json,created_at)
 VALUES('rel-proposal','connection_contains','source_account:sa-agent-side','source_account:sa-prestia-term','proposed','dr-proposal','[]','2000-01-01T00:00:00.000Z')`,
      ),
    ]);
    await moneyForwardRun();
    const result = await accountConnectionReviewLane(env.DB, env.EVIDENCE);
    expect(result).toEqual({
      evaluated: true,
      connections: 3,
      confirmed: 2,
      unresolved: 1,
      unrecognized: 0,
      written: 3,
      kept: 0,
      // SMBC's yen account and PRESTIA's four rows, by rule.
      accepted: 5,
      withdrawn: 0,
      refused: 0,
    });
    expect(await containment("source_account:sa-prestia-term")).toEqual([
      { status: "proposed", method: "ai", actor: "agent:test", revision: 1 },
      { status: "accepted", method: "rule", actor: "rule:account-connection-auto-v1", revision: 1 },
    ]);
    const rows = await v2Rows();
    expect(rows.map((row) => [row.connection_key, row.status, row.reason_code])).toEqual([
      [SMBC_KEY, "confirmed", "number-match"],
      [PRESTIA_KEY, "confirmed", "number-match"],
      [CARD_KEY, "unresolved", "no-direct-number"],
    ]);
    expect(rows.every((row) => row.producer_id === MF && row.revision === 1)).toBe(true);
    expect(JSON.parse(rows[0]!.direct_reference_ids_json)).toEqual(["sa-smbc-yen"]);
    // Every row of a matched number, never the unmatched CHF account.
    expect(JSON.parse(rows[1]!.direct_reference_ids_json)).toEqual([
      "sa-prestia-mm-eur",
      "sa-prestia-mm-jpy",
      "sa-prestia-term",
      "sa-prestia-yen",
    ]);
    const connections = await listAccountConnections(d1Executor(env.DB));
    expect(connections.map((c) => [c.label, c.status])).toEqual([
      ["三井住友銀行（MoneyForward連携）", "confirmed"],
      ["SMBC信託銀行 PRESTIA（MoneyForward連携）", "confirmed"],
      ["三井住友カード（MoneyForward連携）", "unresolved"],
    ]);
  });

  test("evaluates once per MoneyForward run", async () => {
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      evaluated: false,
    });
    // The same claims from a newer run append nothing.
    await moneyForwardRun();
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      evaluated: true,
      written: 0,
    });
    expect((await v2Rows()).length).toBe(3);
  });

  // The lane's review joins the bank's total to the account it pinned (ADR
  // 0114, 2026-12-24 amendment), on D1's own SQLite.
  test("the pinned account reaches its bank's total through the newest accounts index", async () => {
    const { artifactIds } = await seedRun({
      source: "moneyforward-me",
      producer: MF,
      units: [
        {
          key: "accounts-index",
          artifacts: [{ dataset: "accounts-index", text: "<html></html>", key: "accounts.html" }],
        },
        ...[CARD_KEY, SMBC_KEY].map((key, index) => ({
          key,
          artifacts: [
            {
              dataset: "account-detail",
              text: `<html>${String(index)}</html>`,
              key: `account-detail-0${String(index + 1)}.html`,
            },
          ],
        })),
      ],
    });
    const published = async (artifact: number, parser: string) => {
      const id = nextId++;
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,'synthetic','2099-01-01','ok','[]')",
        ).bind(id, artifact, parser),
        env.DB.prepare(
          "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,'synthetic','2099-01-01','normal')",
        ).bind(artifact, parser, id),
      ]);
      return id;
    };
    const index = await published(artifactIds[0]!, LINK_STATUS_PARSER);
    const detail = await published(artifactIds[2]!, INSTITUTION_TOTAL_PARSER);
    await env.DB.batch([
      ...[1, 2].map((ordinal) =>
        env.DB.prepare(
          `INSERT INTO aggregator_link_status_observations(parse_run_id,ordinal,link_state,reason,provider_last_fetched_at,provider_failed_at,observed_at,raw_locator)
 VALUES(?,?,'ok',NULL,?,NULL,'2099-01-01','synthetic')`,
        ).bind(index, ordinal, `2099-01-01T0${String(ordinal)}:00:00.000Z`),
      ),
      env.DB.prepare(
        `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
 VALUES(?,?,?,1300,'1300',0,'JPY',NULL,NULL,'synthetic','{}')`,
      ).bind(detail, `moneyforward-me:${SMBC_KEY}`, INSTITUTION_TOTAL_METRIC),
      env.DB.prepare(
        "INSERT INTO parse_issues(parse_run_id,code,locator,severity,impact,message) VALUES(?,'row_unreadable',?,'warning','field','synthetic')",
      ).bind(detail, PRODUCT_MISSING_LOCATOR),
    ]);
    // The card connection is unresolved, so only the bank's is listed.
    expect(await d1Executor(env.DB).all(INSTITUTION_TOTALS_SQL, ["moneyforward-me"])).toEqual([
      {
        link_state: "ok",
        provider_last_fetched_at: "2099-01-01T02:00:00.000Z",
        related_source_id: "smbc-bank",
        accounts_json: '["smbc-bank:ordinary-yen"]',
        instrument: "JPY",
        value_status: "exact",
        coefficient: "1300",
        scale: 0,
        product_missing: 1,
      },
    ]);
  });

  test("a number that differs unconfirms; unreadable evidence never does", async () => {
    await moneyForwardRun("999999");
    // The rule withdraws its own acceptance of the account no longer pinned.
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      written: 1,
      accepted: 0,
      withdrawn: 1,
    });
    expect(await containment("source_account:sa-smbc-yen")).toEqual([
      { status: "accepted", method: "rule", actor: "rule:account-connection-auto-v1", revision: 1 },
      { status: "rejected", method: "rule", actor: "rule:account-connection-auto-v1", revision: 2 },
    ]);
    const smbc = (await v2Rows()).filter((row) => row.connection_key === SMBC_KEY);
    expect(smbc.map((row) => [row.revision, row.status, row.reason_code])).toEqual([
      [1, "confirmed", "number-match"],
      [2, "unresolved", "numbers-differ"],
    ]);
    // A PRESTIA page the parser refuses keeps PRESTIA's confirmed review.
    await seedRun({
      source: "prestia",
      producer: "collector-prestia-bank",
      units: [
        {
          key: "balance-summary",
          artifacts: [{ dataset: "prestia-bank-balance-html", text: "<html>unknown</html>" }],
        },
      ],
    });
    await moneyForwardRun("999999");
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      written: 0,
      kept: 1,
    });
  });

  test("an importer-era chain is continued, not duplicated", async () => {
    const key = `moneyforward-account-v2-${"d".repeat(64)}`;
    const { artifactIds } = await seedRun({
      source: "moneyforward-me",
      producer: IMPORTER,
      units: [
        {
          key,
          artifacts: [
            {
              dataset: "account-detail",
              text: detailPage("三井住友銀行", [["架空 支店", "残高別普通", "123456"]]),
            },
          ],
        },
      ],
    });
    await env.DB.prepare(
      `INSERT INTO account_connection_reviews(producer_id,connection_key,revision,label,status,related_source_id,direct_producer_id,reason,verifier_version,detail_artifact_id,direct_artifact_id,branch_artifact_id,direct_reference_ids_json,created_at) VALUES(?,?,1,'三井住友銀行（MoneyForward連携）','unresolved','smbc-bank',NULL,'old reason','mf-connection-proof-v1',?,NULL,NULL,'[]','2099')`,
    )
      .bind(IMPORTER, key, artifactIds[0])
      .run();
    await seedRun({
      source: "moneyforward-me",
      producer: MF,
      units: [
        {
          key: "accounts-index",
          artifacts: [{ dataset: "accounts-index", text: "<html></html>" }],
        },
        {
          key,
          artifacts: [
            {
              dataset: "account-detail",
              text: detailPage("三井住友銀行", [["架空 支店", "残高別普通", "123456"]]),
            },
          ],
        },
      ],
    });
    await accountConnectionReviewLane(env.DB, env.EVIDENCE);
    const rows = (await v2Rows()).filter((row) => row.connection_key === key);
    expect(rows.map((row) => [row.producer_id, row.revision, row.status])).toEqual([
      [IMPORTER, 2, "confirmed"],
    ]);
    const current = await env.DB.prepare(
      "SELECT revision,status FROM current_account_connection_reviews WHERE connection_key=?",
    )
      .bind(key)
      .all();
    expect(current.results).toEqual([{ revision: 2, status: "confirmed" }]);
  });

  test("a review whose pinned run is excluded is restated on newer evidence", async () => {
    const pinned = await env.DB.prepare(
      `SELECT a.fetch_run_id AS runId FROM current_account_connection_reviews c
 JOIN fetch_artifacts a ON a.id=c.direct_artifact_id WHERE c.connection_key=?`,
    )
      .bind(PRESTIA_KEY)
      .first<{ runId: number }>();
    await env.DB.prepare(
      "INSERT INTO fetch_run_annotations VALUES(?,'exclude_from_financial_views')",
    )
      .bind(pinned!.runId)
      .run();
    await seedRun({
      source: "prestia",
      producer: "collector-prestia-bank",
      units: [
        {
          key: "balance-summary",
          artifacts: [
            {
              dataset: "prestia-bank-balance-html",
              text: sanitizePrestiaBankPage(prestiaBankHtml()),
            },
          ],
        },
      ],
    });
    await moneyForwardRun("999999");
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      written: 1,
    });
    const current = await env.DB.prepare(
      "SELECT revision,status,evidence_eligible AS eligible FROM current_account_connection_reviews WHERE connection_key=?",
    )
      .bind(PRESTIA_KEY)
      .all();
    expect(current.results).toEqual([{ revision: 2, status: "confirmed", eligible: 1 }]);
  });

  test("a MoneyForward run is evaluated once it is complete, not while it is registered", async () => {
    const { runId } = await moneyForwardRun("123456", false);
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      evaluated: false,
    });
    await terminalReport(runId).run();
    const result = await accountConnectionReviewLane(env.DB, env.EVIDENCE);
    // Confirmed again, but a pair the rule withdrew waits for a person.
    expect(result).toMatchObject({ evaluated: true, written: 1, accepted: 0, withdrawn: 0 });
    const smbc = await env.DB.prepare(
      "SELECT status FROM current_account_connection_reviews WHERE connection_key=?",
    )
      .bind(SMBC_KEY)
      .first<{ status: string }>();
    expect(smbc?.status).toBe("confirmed");
  });

  test("a storage failure fails the lane and writes no review", async () => {
    await moneyForwardRun("999999");
    const failing = {
      get: () => Promise.reject(new Error("synthetic R2 outage")),
    } as unknown as R2Bucket;
    await expect(accountConnectionReviewLane(env.DB, failing)).rejects.toThrow("synthetic");
    expect((await v2Rows()).filter((row) => row.connection_key === SMBC_KEY).at(-1)?.status).toBe(
      "confirmed",
    );
  });

  test("pins SMBC's AUD account from a partial run's AUD unit and never drops it on missing evidence", async () => {
    await sourceAccount(
      "sa-smbc-aud",
      "smbc-bank",
      "collector-smbc-direct",
      "smbc-bank:ordinary-foreign-aud",
    );
    // The collector's AUD balance unit succeeded and its history unit failed,
    // so the run is partial; the yen balance stays the earlier capture.
    const audRun = (account: object | null) =>
      seedRun({
        source: "smbc-bank",
        producer: "collector-smbc-direct",
        outcome: "partial",
        units: [
          {
            key: "foreign-ordinary-aud-balance",
            artifacts: [
              {
                dataset: "foreign-ordinary-aud-balance",
                text: JSON.stringify({
                  currency: "AUD",
                  amount: "1.00",
                  yenEquivalent: "1",
                  referenceRate: "1.00",
                  observedAt: "2099-01-01T00:00:00.000Z",
                  ...(account ? { account } : {}),
                }),
              },
            ],
          },
          { key: "foreign-ordinary-aud-history", outcome: "failed", artifacts: [] },
        ],
      });
    const audAccount = (accountNumber: string) => ({
      basis: "authenticated-request-v1",
      accountType: "foreign-ordinary",
      branchCode: "4321",
      accountNumber,
    });
    const {
      artifactIds: [aud],
    } = await audRun(audAccount("765432"));
    await moneyForwardRun();
    // The yen account's acceptance was withdrawn above and waits for a person.
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      written: 1,
      accepted: 1,
      withdrawn: 0,
    });
    const current = () =>
      env.DB.prepare(
        `SELECT status,direct_reference_ids_json AS refs,foreign_artifact_id AS foreign_,
 evidence_eligible AS eligible,reason FROM current_account_connection_reviews WHERE connection_key=?`,
      )
        .bind(SMBC_KEY)
        .first<{
          status: string;
          refs: string;
          foreign_: number;
          eligible: number;
          reason: string;
        }>();
    expect(await current()).toMatchObject({
      status: "confirmed",
      refs: '["sa-smbc-aud","sa-smbc-yen"]',
      foreign_: aud,
      eligible: 1,
    });
    expect((await current())?.reason).toContain("外貨普通預金（AUD）");
    expect(await containment("source_account:sa-smbc-aud")).toEqual([
      { status: "accepted", method: "rule", actor: "rule:account-connection-auto-v1", revision: 1 },
    ]);
    // A newer AUD capture without the account selection is not compared: the
    // review keeps the AUD account and the rule keeps its acceptance.
    await audRun(null);
    await moneyForwardRun();
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      written: 0,
      kept: 1,
      withdrawn: 0,
    });
    expect((await current())?.refs).toBe('["sa-smbc-aud","sa-smbc-yen"]');
    // An AUD number MoneyForward does not show drops it.
    await audRun(audAccount("765433"));
    await moneyForwardRun();
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      written: 1,
      withdrawn: 1,
    });
    expect(await current()).toMatchObject({ refs: '["sa-smbc-yen"]', foreign_: null });
  });

  test("the store refuses a foreign artifact that is not an AUD balance capture", async () => {
    const row = await env.DB.prepare(
      `SELECT revision,detail_artifact_id AS detail,direct_artifact_id AS direct
 FROM current_account_connection_reviews WHERE connection_key=?`,
    )
      .bind(SMBC_KEY)
      .first<{ revision: number; detail: number; direct: number }>();
    await expect(
      env.DB.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.insert)
        .bind(
          MF,
          SMBC_KEY,
          row!.revision + 1,
          "三井住友銀行（MoneyForward連携）",
          "confirmed",
          "smbc-bank",
          "collector-smbc-direct",
          "x",
          "number-match",
          row!.detail,
          row!.direct,
          null,
          '["sa-smbc-yen"]',
          "2099",
          row!.direct,
        )
        .run(),
    ).rejects.toThrow("connection_evidence_invalid");
  });

  test("the store refuses a v2 confirmation without direct evidence of its source", async () => {
    const detail = await env.DB.prepare(
      "SELECT detail_artifact_id AS id FROM account_connection_reviews_v2 WHERE connection_key=? ORDER BY id DESC LIMIT 1",
    )
      .bind(CARD_KEY)
      .first<{ id: number }>();
    const insert = (direct: number | null) =>
      env.DB.prepare(ACCOUNT_CONNECTION_REVIEW_SQL.insert)
        .bind(
          MF,
          CARD_KEY,
          2,
          "三井住友カード（MoneyForward連携）",
          "confirmed",
          "smbc-bank",
          "collector-smbc-direct",
          "x",
          "number-match",
          detail!.id,
          direct,
          null,
          '["sa-smbc-yen"]',
          "2099",
          null,
        )
        .run();
    // A MoneyForward detail is not an SMBC balance.
    await expect(insert(detail!.id)).rejects.toThrow("connection_evidence_invalid");
    await expect(insert(null)).rejects.toThrow();
    await expect(
      env.DB.prepare("UPDATE account_connection_reviews_v2 SET reason='x'").run(),
    ).rejects.toThrow("append-only");
  });
  test("a listed EPOS institution supplies no direct card or account relation", async () => {
    await env.DB.prepare("INSERT OR IGNORE INTO sources(id,provider) VALUES('epos','epos')").run();
    const key = `moneyforward-account-v2-${"e".repeat(64)}`;
    await seedRun({
      source: "moneyforward-me",
      producer: MF,
      units: [
        {
          key: "accounts-index",
          artifacts: [{ dataset: "accounts-index", text: "<html></html>" }],
        },
        {
          key,
          artifacts: [
            {
              dataset: "account-detail",
              text: detailPage("エポスカード", [["", "架空カード", ""]]),
            },
          ],
        },
      ],
    });
    expect(await accountConnectionReviewLane(env.DB, env.EVIDENCE)).toMatchObject({
      confirmed: 0,
      unresolved: 1,
      accepted: 0,
      withdrawn: 0,
      written: 1,
    });
    expect((await v2Rows()).filter((row) => row.connection_key === key)).toMatchObject([
      {
        related_source_id: "epos",
        status: "unresolved",
        reason_code: "no-direct-number",
        direct_reference_ids_json: "[]",
      },
    ]);
  });
});

describe("the lane's reads on the whole CORE schema without statistics", () => {
  test("the gate and the evidence reads follow the newest runs and keys, never history", () => {
    const db = migratedDatabase();
    const plan = (sql: string, args: unknown[]) =>
      (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...(args as string[])) as { detail: string }[])
        .map((step) => step.detail)
        .join("\n");
    const latest = plan(ACCOUNT_CONNECTION_REVIEW_SQL.latest, [
      "moneyforward-me",
      "accounts-index",
    ]);
    expect(latest).toContain(
      "SEARCH fetch_runs USING COVERING INDEX idx_fetch_runs_source (source_id=?)",
    );
    const latestUnit = plan(ACCOUNT_CONNECTION_REVIEW_SQL.latestUnit, [
      "smbc-bank",
      "foreign-ordinary-aud-balance",
    ]);
    expect(latestUnit).toContain(
      "SEARCH fetch_runs USING COVERING INDEX idx_fetch_runs_source (source_id=?)",
    );
    const reviews = plan(ACCOUNT_CONNECTION_REVIEW_SQL.reviews, ["k"]);
    expect(reviews).toContain(
      "SEARCH account_connection_reviews_v2 USING INDEX idx_account_connection_reviews_v2_key (connection_key=?)",
    );
    for (const text of [
      latest,
      latestUnit,
      reviews,
      plan(ACCOUNT_CONNECTION_REVIEW_SQL.ofRun, [1, "s", "d"]),
    ])
      expect(text).not.toMatch(
        /SCAN (fetch_artifacts|fetch_runs|a|r|account_connection_reviews_v2)\b/u,
      );
    // The rule's reads and guards: relations by kind and reference, each
    // decision by key, the v2 reviews by key; never a range of the relation
    // history. The 0023 table, which no writer appends to any more, is the
    // only one a key-only probe scans (as the lane's own review read does).
    const containedBy = plan(ACCOUNT_CONNECTION_REVIEW_SQL.containedBy, ["connection:p/k"]);
    expect(containedBy).toContain("entity_relations_from (kind=? AND from_ref=?)");
    const containing = plan(ACCOUNT_CONNECTION_REVIEW_SQL.containing, ["source_account:x"]);
    expect(containing).toContain("entity_relations_to (kind=? AND to_ref=?)");
    expect(containing).toContain(
      "SEARCH d USING INDEX sqlite_autoindex_decision_revisions_1 (id=?)",
    );
    const tripleRows = plan(ACCOUNT_CONNECTION_REVIEW_SQL.tripleRows, [
      "connection:p/k",
      "source_account:x",
    ]);
    expect(tripleRows).toMatch(/entity_relations_(from|to) \(kind=\? AND (from|to)_ref=\?\)/u);
    const accept = plan(`SELECT 1 WHERE ${ACCOUNT_CONNECTION_REVIEW_SQL.acceptGuard}`, [
      "connection:p/k",
      "source_account:x",
      "0",
      "source_account:x",
      "k",
      "p",
      "x",
    ]);
    const withdraw = plan(`SELECT 1 WHERE ${ACCOUNT_CONNECTION_REVIEW_SQL.withdrawGuard}`, [
      "connection:p/k",
      "source_account:x",
      "1",
      "source_account:x",
      "t",
      "k",
      "p",
      "k",
      "x",
    ]);
    for (const text of [containedBy, containing, tripleRows, accept, withdraw]) {
      expect(text).not.toMatch(
        /SCAN (r|d|entity_relations|decision_revisions|account_connection_reviews_v2)\b/u,
      );
      expect(text).not.toMatch(/\(kind=\?\)/u);
      expect(text).not.toMatch(/observations/u);
    }
    expect(accept).toContain("SEARCH r USING INDEX entity_relations_to (kind=? AND to_ref=?)");
    db.close();
  });
});
