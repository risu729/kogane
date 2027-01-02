// Dated experiment for parsers.md. Run from the checkout under test.
// The fixture, all amounts, dates and merchant names are synthetic.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const load = (file) => import(pathToFileURL(resolve("packages/parsers", file)).href);
const { mufgCardConfirmedUsage } = await load("src/parsers/mufg-card.ts");
const { confirmedUsage } = await load("test/mufg-card-fixture.ts");
const fixture = confirmedUsage();
const artifact = {
  sourceId: "mufg-card",
  id: 1,
  runStatus: "success",
  runFailureCount: 0,
  url: null,
  mime: "application/json",
  fetchedAt: "2096-02-04T08:30:00.000Z",
  sha256: "0".repeat(64),
  dataset: "confirmed-usage",
  artifactKey: `confirmed/${fixture.card}/2096-02.json`,
  fetchUnitKey: `confirmed:${fixture.card}:2096-02`,
  period: "2096-02",
};
const limit = BigInt(Number.MAX_SAFE_INTEGER);
const yen = [
  -(10n ** 19n),
  -limit - 1n,
  -limit,
  -1200n,
  -1n,
  0n,
  999n,
  1200n,
  limit - 1n,
  limit,
  limit + 1n,
  10n ** 19n,
];
// Positions 0 and 2 denote the two occurrences of one purchase. All three
// placements of the other purchase keep the first occurrence before the second.
const orders = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
];
const pad = (n) => String(n).padStart(2, "0");
const monthLabel = (s) => String(s).replace(/[0-9]/g, (d) => "０１２３４５６７８９"[d]) + "月分";
const grouped = new Intl.NumberFormat("en-US");
const encoder = new TextEncoder();
let statements = 0;

function compare(day, month, base) {
  const amounts = [base, base + 1n, base];
  // One baseline per logical row, shared by all renderings of this group.
  const ids = new Map();
  for (const order of orders) {
    for (const padded of [true, false]) {
      const date = padded ? `2096/01/${pad(day)}` : `2096/1/${day}`;
      const note = month ? monthLabel(padded ? pad(month) : month) : "";
      for (const counted of [true, false]) {
        const headers = counted
          ? fixture.headers
          : [["ご利用日", "ご利用店名", "ご利用金額（円）", "摘要"], fixture.headers[1]];
        const rows = order.map((slot) => [
          date,
          "架空ショップ",
          ...(counted ? ["１", ""] : []),
          padded ? grouped.format(amounts[slot]) : String(amounts[slot]),
          note,
          "",
          "",
          "",
          "",
        ]);
        const bytes = encoder.encode(JSON.stringify({ ...fixture, headers, rows }));
        const { coverage, observations } = mufgCardConfirmedUsage.parse(bytes, artifact);
        assert.equal(coverage.length, 1);
        assert.equal(coverage[0].completeness, "complete");
        assert.equal(coverage[0].observedCount, 3);
        assert.equal(observations.length, 3);
        observations.forEach((row, index) => {
          const slot = order[index];
          const value = amounts[slot];
          assert.equal(row.kind, "transaction");
          assert.equal(row.amountText, String(value));
          if (-limit <= value && value <= limit) assert.equal(row.amountMinor, Number(value));
          else assert.ok(!Object.hasOwn(row, "amountMinor"));
          assert.equal(row.asOf, `2096-01-${pad(day)}`);
          assert.equal(row.rawLocator, `json:$.rows[${index}]`);
          assert.equal(row.extra._kogane.paymentCount, counted ? 1 : null);
          assert.equal(row.extra._kogane.note, month ? monthLabel(month) : null);
          assert.ok(row.externalId);
          if (!ids.has(slot)) ids.set(slot, row.externalId);
          assert.equal(row.externalId, ids.get(slot));
        });
        assert.equal(new Set(ids.values()).size, 3);
        statements++;
      }
    }
  }
}

for (let day = 1; day <= 31; day++) {
  for (let month = 0; month <= 12; month++) {
    for (const base of yen) {
      try {
        compare(day, month, base);
      } catch (error) {
        console.error({ day, month, base });
        throw error;
      }
    }
  }
}
assert.equal(statements, 31 * 13 * yen.length * orders.length * 2 * 2);
console.log({ groups: 31 * 13 * yen.length, statements, observations: 3 * statements });
