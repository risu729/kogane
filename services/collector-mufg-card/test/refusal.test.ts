import { expect, test } from "bun:test";
import { refusedParts } from "../src/refusal";
import { monthView, overviewView } from "./markup";

test("a view the readers accept has no refused part", () => {
  expect(refusedParts(monthView())).toEqual({});
  expect(refusedParts(overviewView())).toEqual({});
});

test("each refused part of a month is named once per line", () => {
  const { rows, ...rest } = monthView();
  const [line] = rows as [string[]];
  expect(
    refusedParts({
      ...rest,
      section: "架空",
      rows: [line, line.with(2, "３"), line.with(2, "1").with(7, "架空"), ["架空"]],
    }),
  ).toEqual({ section: 1, count: 2, "overseas-amount": 1, columns: 1 });
  expect(refusedParts({ ...rest, rows: [line.with(0, "9998/01/01")] })).toEqual({
    "day-after-payment": 1,
  });
  expect(refusedParts({ ...rest, rows: [] })).toEqual({ "row-count": 1 });
});

test("each refused part of an overview is named", () => {
  expect(refusedParts({ ...overviewView(), points: ["架空", ""], bills: [] })).toEqual({
    bills: 1,
    points: 1,
  });
});
