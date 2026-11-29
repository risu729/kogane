// The persist boundary of `aggregator_link_status` rows (ADR 0132): the kind
// reaches the processor through a cast, so `linkStatusRows` is what refuses
// a row of any other parser or shape before anything is written.
import { expect, test } from "bun:test";
import { linkStatusRows } from "../src/worker.ts";

const PARSER = "moneyforward-link-status";
const ok = {
  kind: "aggregator_link_status",
  ordinal: 1,
  linkState: "ok",
  reason: null,
  providerLastFetchedAt: "2099-11-28T06:37:00.000Z",
  providerFailedAt: null,
  observedAt: "2099-11-28T21:15:32.611Z",
  rawLocator: "html:accounts-index:row-1",
};
const error = {
  ...ok,
  ordinal: 2,
  linkState: "error",
  reason: "setting_error_access_expired",
  providerLastFetchedAt: "2099-09-21T17:45:00.000Z",
  providerFailedAt: "2099-10-31T17:31:00.000Z",
};

test("the declared shapes pass, and other kinds are left to their own checks", () => {
  expect(() =>
    linkStatusRows(PARSER, [
      ok,
      error,
      { ...ok, linkState: "unrecognized" },
      { ...ok, providerLastFetchedAt: null },
      { ...error, providerLastFetchedAt: null },
      { kind: "balance" },
    ]),
  ).not.toThrow();
});

test("any other parser, key, code or instant fails the parse", () => {
  expect(() => linkStatusRows("moneyforward-detail-balances", [ok])).toThrow(
    "parse_contract_invalid",
  );
  const { reason: _, ...missing } = ok;
  for (const row of [
    missing,
    { ...ok, extra: {} },
    { ...ok, ordinal: 0 },
    { ...ok, ordinal: 1.5 },
    { ...ok, ordinal: 65 },
    { ...ok, linkState: "正常" },
    { ...ok, reason: "error_other" },
    { ...error, reason: null },
    { ...error, reason: "設定エラー" },
    { ...ok, providerLastFetchedAt: "11/28 15:37" },
    { ...ok, providerLastFetchedAt: "2099-11-28T06:37:00Z" },
    { ...ok, providerFailedAt: "2099-11-29T00:00:00.000Z" },
    { ...error, providerFailedAt: "2099-01-01T00:00:00.000Z" },
    { ...ok, observedAt: "" },
    { ...ok, rawLocator: 1 },
  ])
    expect(() => linkStatusRows(PARSER, [row])).toThrow("parse_contract_invalid");
});
