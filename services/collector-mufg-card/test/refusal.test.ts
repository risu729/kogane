import { expect, test } from "bun:test";
import { refusedParts } from "../src/refusal";
import { monthView, overviewView } from "./markup";

test("a view the readers accept has no refused part", () => {
  expect(refusedParts(monthView())).toEqual({});
  expect(refusedParts(overviewView())).toEqual({});
});

test("the unconfirmed month is tried under its own heading", () => {
  const view = monthView("2096-03", "unconfirmed");
  expect(refusedParts(view, "unconfirmed")).toEqual({});
  expect(refusedParts(view, "confirmed")).toEqual({ heading: 1 });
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

test("a month without the payment count is tried with its own columns", () => {
  const view = monthView();
  const headers = [["ご利用日", "ご利用店名", "ご利用金額（円）", "摘要"], view.headers[1]];
  const line = ["2096/01/04", "架空ショップ", "1,200", "", "", "", "", ""];
  expect(refusedParts({ ...view, headers, rows: [line] })).toEqual({});
  expect(refusedParts({ ...view, headers, rows: [line.with(3, "架空"), view.rows[0]] })).toEqual({
    note: 1,
    columns: 1,
  });
});

test("each refused part of an overview is named", () => {
  expect(refusedParts({ ...overviewView(), points: ["架空", ""], bills: [] })).toEqual({
    bills: 1,
    points: 1,
  });
});
