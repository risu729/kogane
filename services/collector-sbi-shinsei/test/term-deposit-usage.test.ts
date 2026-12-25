import { expect, test } from "bun:test";
import { termDepositUsage } from "../src/term-deposit-usage";
import type { JsonObject } from "../src/types";
import { foreignHoldings, NO_CONTRACT, yenHoldings } from "./holdings-fixture";

const ROW = { synthetic: { nested: "1" } };
const outcomes = (termDeposits: unknown, yenDeposit?: JsonObject): Record<string, string> =>
  Object.fromEntries(
    termDepositUsage(termDeposits, yenDeposit).map(({ reportRef, outcome }) => [
      reportRef.replace("usage-check.", ""),
      outcome,
    ]),
  );
const both = (outcome: string) => ({
  "foreign-term-deposit": outcome,
  "yen-term-deposit": outcome,
});

test.each([
  ["both lists empty", NO_CONTRACT, "success"],
  ["a time deposit", { tdDetails: [ROW], sdDetails: [] }, "partial"],
  ["a structured deposit", { tdDetails: [], sdDetails: [ROW] }, "partial"],
  ["a time deposit without the other list", { tdDetails: [ROW] }, "partial"],
  [
    "a time deposit beside an unknown field",
    { ...NO_CONTRACT, tdDetails: [ROW], x: {} },
    "partial",
  ],
  ["one list missing", { tdDetails: [] }, "failed"],
  ["a list that is no array", { tdDetails: [], sdDetails: null }, "failed"],
  ["no list", {}, "failed"],
])("%s", (_name, lists, outcome) => {
  expect(
    outcomes({
      yen: JSON.stringify(yenHoldings(lists)),
      foreign: JSON.stringify(foreignHoldings(lists)),
    }),
  ).toEqual(both(outcome));
});

test.each([
  ["not read", ""],
  ["no text", 1],
  ["no JSON", "<html>synthetic</html>"],
  ["null", "null"],
  [
    "a provider error",
    JSON.stringify({ ...foreignHoldings(NO_CONTRACT), header: { adapterResultCode: "1" } }),
  ],
  ["no holdings", JSON.stringify({ ...foreignHoldings({}), responseParam: {} })],
])("an answer that is %s is unreadable", (_name, raw) => {
  expect(outcomes({ yen: raw, foreign: raw })).toEqual(both("failed"));
});

test("a handoff without the lists is unreadable, and each list answers alone", () => {
  expect(outcomes(undefined)).toEqual(both("failed"));
  expect(outcomes({ yen: JSON.stringify(yenHoldings(NO_CONTRACT)), foreign: "" })).toEqual({
    "foreign-term-deposit": "failed",
    "yen-term-deposit": "success",
  });
});

test("a contract in the core yen response is in use, but its empty lists prove nothing", () => {
  const lists = { foreign: JSON.stringify(foreignHoldings(NO_CONTRACT)) };
  const empty = { ...lists, yen: JSON.stringify(yenHoldings(NO_CONTRACT)) };
  const yen = (termDeposits: object, core: object) =>
    outcomes(termDeposits, { responseParam: core })["yen-term-deposit"];
  for (const core of [
    { ...NO_CONTRACT, tdDetails: [ROW] },
    { ...NO_CONTRACT, sdDetails: [ROW] },
  ]) {
    expect(yen(empty, core)).toBe("partial");
    expect(yen({ ...lists, yen: "" }, core)).toBe("partial");
  }
  expect(yen({ ...lists, yen: "" }, NO_CONTRACT)).toBe("failed");
});
