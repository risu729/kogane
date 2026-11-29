import { describe, expect, test } from "bun:test";
import { moneyForwardLinkStatus as parser } from "../src/parsers/moneyforward-link-status.ts";
import { PARSERS } from "../src/parsers/registry.ts";
import type { ArtifactMeta, ParseIssue } from "../src/types.ts";
import type { AggregatorLinkStatusObservation } from "../src/aggregator-link-status.ts";
import {
  errorStatus,
  linkStatusMeta as meta,
  okStatus,
  page,
  row,
  standard,
} from "./moneyforward-link-status-fixture.ts";
import { validParseIssue } from "../../domain/src/coverage.ts";

const parse = (html: string, overrides: Partial<ArtifactMeta> = {}) => {
  const result = parser.parse(new TextEncoder().encode(html), { ...meta, ...overrides });
  return {
    ...result,
    observations: result.observations as unknown as AggregatorLinkStatusObservation[],
  };
};

describe("moneyforward-link-status", () => {
  test("is registered for the accounts index only", () => {
    expect(PARSERS).toContain(parser);
    expect(parser.accepts(meta)).toBe(true);
    expect(parser.accepts({ ...meta, dataset: "account-detail" })).toBe(false);
    expect(parser.accepts({ ...meta, sourceId: "vpass" })).toBe(false);
  });

  test("names each link by the collector's sorted ordinal, with closed codes and instants", () => {
    const result = parse(standard);
    expect(result.issues).toEqual([]);
    expect(result.observations).toEqual([
      {
        kind: "aggregator_link_status",
        ordinal: 1,
        linkState: "ok",
        reason: null,
        providerFailedAt: null,
        providerLastFetchedAt: "2099-11-28T06:37:00.000Z",
        observedAt: meta.fetchedAt,
        rawLocator: "html:accounts-index:row-1",
      },
      {
        kind: "aggregator_link_status",
        ordinal: 2,
        linkState: "ok",
        reason: null,
        providerFailedAt: null,
        providerLastFetchedAt: "2099-11-28T03:10:00.000Z",
        observedAt: meta.fetchedAt,
        rawLocator: "html:accounts-index:row-2",
      },
      {
        kind: "aggregator_link_status",
        ordinal: 3,
        linkState: "error",
        reason: "setting_error_access_expired",
        providerFailedAt: "2099-10-31T17:31:00.000Z",
        providerLastFetchedAt: "2099-09-21T17:45:00.000Z",
        observedAt: meta.fetchedAt,
        rawLocator: "html:accounts-index:row-3",
      },
      {
        kind: "aggregator_link_status",
        ordinal: 4,
        linkState: "ok",
        reason: null,
        providerFailedAt: null,
        providerLastFetchedAt: "2099-11-26T07:56:00.000Z",
        observedAt: meta.fetchedAt,
        rawLocator: "html:accounts-index:row-4",
      },
    ]);
  });

  test("copies no provider text out of the page", () => {
    const out = JSON.stringify(parse(standard));
    for (const text of [
      "Synthetic",
      "1234",
      "1,000",
      "アクセス",
      "設定エラー",
      "正常",
      "zzPrestia",
    ])
      expect(out).not.toContain(text);
  });

  test("classifies other error titles and sentences without copying them", () => {
    const result = parse(
      page([
        row(
          "a1",
          "(11/28 15:37)",
          errorStatus("a1", "設定エラー", "Something else. 失敗日時：11/28 16:00"),
        ),
        row("b2", "(11/28 15:37)", errorStatus("b2", "要確認", "Another sentence")),
      ]),
    );
    expect(result.observations.map((o) => o.reason)).toEqual([
      "setting_error_other",
      "error_other",
    ]);
    expect(result.observations.map((o) => o.providerFailedAt)).toEqual([
      "2099-11-28T07:00:00.000Z",
      null,
    ]);
  });

  test("an unobserved status cell is one unrecognized row, not a refused page", () => {
    const shapes = [
      okStatus("a1", "更新中"),
      okStatus("a1", "正常", "error account-status"),
      `<td class="other">?</td>`,
      `<td><span>?</span></td>`,
      errorStatus("a1", "設定エラー", "失敗日時：13/45 99:99"),
      // The outer sentence span is the hidden one; the 更新中 span is shown.
      `<td class="normal account-status">
<span id="js-hidden-status-sentence-span-a1">更新中</span>
<span id="js-status-sentence-span-a1" style="display: none">
<span id="js-status-sentence-span-a1">正常</span>
</span>
</td>`,
      `<td><div data-popover-content="x" data-popover-title="設定エラー">別の表示</div></td>`,
    ];
    for (const shape of shapes) {
      const result = parse(
        page([row("a1", "(11/28 15:37)", shape), row("b2", "(11/28 15:37)", okStatus("b2"))]),
      );
      expect(result.observations).toHaveLength(2);
      expect(result.observations[0]).toMatchObject({
        ordinal: 1,
        linkState: "unrecognized",
        reason: null,
      });
      expect(result.observations[1]).toMatchObject({ ordinal: 2, linkState: "ok" });
      expect(result.issues).toEqual([
        {
          code: "row_unreadable",
          locator: "html:accounts-index:row-1",
          severity: "warning",
          impact: "field",
          message: "moneyforward_link_status_unrecognized",
        },
      ]);
      expect(result.issues!.every(validParseIssue)).toBe(true);
    }
  });

  test("infers the year from the capture and the registration date", () => {
    const at = (fetched: string, fetchedAt: string, registered = "2098/03/10") =>
      parse(page([row("a1", fetched, okStatus("a1"), registered)]), { fetchedAt }).observations[0]!
        .providerLastFetchedAt;
    // A December minute read at a January capture is the previous year.
    expect(at("(12/31 23:50)", "2099-01-01T00:30:00.000Z")).toBe("2098-12-31T14:50:00.000Z");
    // Up to ten minutes after the capture is clock skew, not last year.
    expect(at("(01/01 09:05)", "2099-01-01T00:00:00.000Z")).toBe("2099-01-01T00:05:00.000Z");
    expect(at("(01/01 09:15)", "2099-01-01T00:00:00.000Z", "2097/03/10")).toBe(
      "2098-01-01T00:15:00.000Z",
    );
    // 02/29 only exists in a leap year: 2096, not a rolled-over 2099-03-01.
    expect(at("(02/29 10:00)", "2099-06-01T00:00:00.000Z", "2090/01/01")).toBe(
      "2096-02-29T01:00:00.000Z",
    );
    // No year at or after the registration date fits: no last fetch.
    expect(at("(03/01 10:00)", "2099-06-01T00:00:00.000Z", "2099/03/10")).toBeNull();
    expect(at("(02/29 10:00)", "2099-06-01T00:00:00.000Z", "2097/01/01")).toBeNull();
  });

  test("bounds the last fetch's year by the failure time", () => {
    // Failing since 11/01 and last fetched 09/22, read at 2097-10-01: the
    // failure is last year's, so the fetch before it is too.
    const result = parse(
      page([
        row(
          "a1",
          "(09/22 02:45)",
          errorStatus("a1", "設定エラー", "x 失敗日時：11/01 02:31"),
          "2090/01/01",
        ),
      ]),
      { fetchedAt: "2097-10-01T00:00:00.000Z" },
    );
    expect(result.issues).toEqual([]);
    expect(result.observations[0]).toMatchObject({
      linkState: "error",
      providerFailedAt: "2096-10-31T17:31:00.000Z",
      providerLastFetchedAt: "2096-09-21T17:45:00.000Z",
    });
  });

  test("a last-fetch line that does not read keeps the row's status", () => {
    const issue: ParseIssue = {
      code: "row_unreadable",
      locator: "html:accounts-index:row-1",
      severity: "warning",
      impact: "field",
      message: "moneyforward_link_status_last_fetch_unrecognized",
    };
    for (const [fetched, status, state] of [
      ["(-)", okStatus("a1"), "ok"],
      ["", okStatus("a1"), "ok"],
      // No year at or after the registration date is before the failure.
      ["(11/28 15:37)", errorStatus("a1", "設定エラー", "x 失敗日時：11/01 00:00"), "error"],
    ] as const) {
      const result = parse(
        page([row("a1", fetched, status), row("b2", "(11/28 15:37)", okStatus("b2"))]),
      );
      expect(result.observations.map((o) => [o.linkState, o.providerLastFetchedAt])).toEqual([
        [state, null],
        ["ok", "2099-11-28T06:37:00.000Z"],
      ]);
      expect(result.issues).toEqual([issue]);
      expect(result.issues!.every(validParseIssue)).toBe(true);
    }
  });

  test("refuses a page whose structure it has not seen", () => {
    const cases: [string, string][] = [
      [standard.replace('<th class="edit">編集</th>', ""), "header_unsupported"],
      [standard.replace("更新状態", "状態"), "header_unsupported"],
      [
        page(
          [row("a1", "(11/28 15:37)", okStatus("a1"))],
          '<a href="/accounts/show/outside">x</a>',
        ),
        "row_identity_unsupported",
      ],
      [
        page([row("a1", "(11/28 15:37)", okStatus("a1")).replace('<tr id="a1">', '<tr id="b2">')]),
        "row_identity_unsupported",
      ],
      [
        page([
          row("a1", "(11/28 15:37)", okStatus("a1")),
          row("a1", "(11/28 15:37)", okStatus("a1")),
        ]),
        "row_identity_unsupported",
      ],
      [page([row("a1", "(11/28 15:37)", okStatus("a1"), "2099-03-10")]), "created_unsupported"],
      [page([row("a1", "(11/28 15:37)", okStatus("a1"), "2099/02/30")]), "time_unparsed"],
      [
        page([row("a1", "(11/28 15:37)", okStatus("a1")).replace('<td class="number">', "")]),
        "row_shape_unsupported",
      ],
      // A cell whose end tag is missing: parse5 would close it silently.
      [standard.replace("</p>", ""), "table_incomplete"],
    ];
    for (const [html, code] of cases)
      expect(() => parse(html)).toThrow(`moneyforward_link_status_${code}`);
  });

  test("keeps the frozen boundary's run and document checks", () => {
    expect(() => parse(standard, { runStatus: "partial", runFailureCount: 1 })).toThrow();
    expect(() => parse(standard.replace("</body></html>", ""))).toThrow();
    expect(() => parse(standard.replace('id="account-table"', 'id="other"'))).toThrow();
  });

  test("an index with no links is an empty, accepted page", () => {
    expect(parse(page([]))).toEqual({ observations: [], warnings: [], issues: [] });
  });
});
