// Parse invented bills through both deployed adapters. Capture, publication and
// effective month are independent axes, even when the statement total falls.
import type { SQLQueryBindings } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { myJcbCreditStatement } from "../../parsers/src/parsers/myjcb";
import { vpassStatementPage } from "../../parsers/src/parsers/vpass";
import type { ArtifactMeta } from "../../parsers/src/types";
import { latestBalanceCandidatesSql, latestBalancesSql } from "../src/sql";
import { myjcbStatementHtml, vpassHeader } from "./card-statement-history";
import { webPayload } from "./card-usage-fixture";
import { fullCoreSchema } from "./card-usage-scale-fixture";
import { QualityStore } from "./collection-quality-fixture";
import { storeMemo } from "./snapshot-memo-fixture";
import { publishObservations } from "./published-observations";

beforeAll(() => {
  fullCoreSchema().close();
}, 60_000);

type Source = "myjcb" | "vpass";

function capture(
  store: QualityStore,
  source: Source,
  day: number,
  amount: number,
  month = "209901",
  due?: string,
): (shape?: "current" | "undated") => void {
  const vpass = source === "vpass";
  const parser = vpass ? vpassStatementPage : myJcbCreditStatement;
  const dataset = vpass ? "statement-page" : "credit-detail";
  const key = vpass ? `months/${month}/top-000.json` : "conn-a/credit-detail-01.html";
  const period = `${month.slice(0, 4)}-${month.slice(4)}`;
  const at = `2099-02-0${day}T00:00:00.000Z`;
  const id = store.run({
    source,
    at,
    ...(vpass ? { units: { "card-001": { outcome: "success" } } } : {}),
    artifacts: [
      vpass ? { key, dataset, unit: "card-001" } : { key, dataset, state: "confirmed", period },
    ],
  }).artifacts[0]!;
  const meta: ArtifactMeta = {
    id,
    sourceId: source,
    runStatus: "success",
    runFailureCount: 0,
    dataset,
    artifactKey: key,
    url: null,
    mime: vpass ? "application/json" : "text/html",
    fetchedAt: at,
    sha256: "c".repeat(64),
    ...(vpass ? { fetchUnitKey: "card-001" } : { statementState: "confirmed", period }),
  };
  expect(parser.accepts(meta)).toBe(true);
  const body = vpass
    ? webPayload([], { ...vpassHeader(source, month), payTotal: String(amount) })
    : myjcbStatementHtml(month, amount, due);
  return (shape = "current") => {
    const rows = parser.parse(body, meta).observations;
    if (shape === "undated") {
      // Model retained metadata from before the payment date was recorded.
      for (const row of rows) {
        if (row.kind !== "balance") continue;
        const metadata = row.extra["_kogane"] as Record<string, unknown>;
        delete metadata["paymentDate"];
      }
    }
    publishObservations(store, id, parser.name, rows, parser.version);
  };
}

function checkReads(store: QualityStore, expected: number): void {
  const page = latestBalancesSql({}, 0, 501);
  function amounts(sql: string, args: unknown[] = []): string[] {
    return store.db
      .query<{ amount_text: string }, SQLQueryBindings[]>(sql)
      .all(...(args as SQLQueryBindings[]))
      .map((row) => row.amount_text);
  }
  storeMemo(store.db);
  const bill = [String(expected)];
  expect({
    settlements: amounts(`SELECT b.amount_text FROM card_statement_facts f
      JOIN balance_observations b ON b.id = f.id WHERE f.position = 1 AND f.period = '2099-01'`),
    balances: amounts(page.sql, page.args),
    inline: amounts(latestBalanceCandidatesSql()),
    memo: amounts(latestBalanceCandidatesSql("memo")),
  }).toEqual({ settlements: bill, balances: bill, inline: bill, memo: bill });
}

test("a MyJCB correction can move the payment date earlier within its statement month", () => {
  const store = new QualityStore();
  try {
    const original = capture(store, "myjcb", 1, 250);
    const corrected = capture(store, "myjcb", 2, 125, "209901", "2099-01-09");
    corrected();
    original();
    checkReads(store, 125);
    capture(store, "myjcb", 3, 300, "209812", "2098-12-31")();
    checkReads(store, 125);
  } finally {
    store.db.close();
  }
});

test("MyJCB captures tied in time still compare dated corrections from an earlier day", () => {
  const store = new QualityStore();
  try {
    capture(store, "myjcb", 1, 250)();
    capture(store, "myjcb", 1, 125, "209901", "2099-01-09")();
    checkReads(store, 125);
  } finally {
    store.db.close();
  }
});

for (const source of ["vpass", "myjcb"] as const) {
  describe(source, () => {
    for (const order of ["123", "132", "213", "231", "312", "321"]) {
      test(`every prefix of publication order ${order} uses the newest captured bill`, () => {
        const store = new QualityStore();
        try {
          const amounts = [100, 200, 50];
          const publish = amounts.map((amount, index) => capture(store, source, index + 1, amount));
          let newest = 0;
          for (const day of order) {
            publish[Number(day) - 1]!();
            newest = Math.max(newest, Number(day));
            checkReads(store, amounts[newest - 1]!);
          }
        } finally {
          store.db.close();
        }
      });
    }

    test("a later fetch of an earlier month leaves the latest month in place", () => {
      const store = new QualityStore();
      try {
        capture(store, source, 1, 300)();
        capture(store, source, 2, 400, "209812")();
        checkReads(store, 300);
      } finally {
        store.db.close();
      }
    });

    test("only a capture tie prefers a payment date, then a higher observation id", () => {
      const store = new QualityStore();
      try {
        capture(store, source, 1, 100)();
        capture(store, source, 1, 200)();
        checkReads(store, 200);
        capture(store, source, 1, 300)("undated");
        checkReads(store, 200);
        capture(store, source, 2, 400)("undated");
        checkReads(store, 400);
      } finally {
        store.db.close();
      }
    });
  });
}
