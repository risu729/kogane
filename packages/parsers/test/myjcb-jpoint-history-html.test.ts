import { expect, test } from "bun:test";
import { normalizeJPointHistoryHtml as normalize } from "../src/parsers/myjcb-jpoint-history-html.ts";
import {
  syntheticJPointHistory,
  syntheticJPointHistoryHtml,
} from "./myjcb-jpoint-history-fixture.ts";
test("raw server tables validate across all tabs without generated scroll wrappers or double publication", () => {
  const input = syntheticJPointHistory();
  const html = syntheticJPointHistoryHtml(input);
  expect(html).not.toContain("js-scrollable-tbl-body");
  expect(html).not.toContain("js-scrollable-tbl-head");
  expect(normalize(html, input.reportedTotal)).toEqual(input);
  expect(normalize(html, input.reportedTotal).rows).toHaveLength(3);
  expect(normalize(html, input.reportedTotal).rows[0]?.remaining).toBe("60");
});
test("raw table membership and labelled detail totals must agree, without reconstructing remaining quantities", () => {
  const html = syntheticJPointHistoryHtml();
  for (const input of [
    html.replace('<div class="inner">90', '<div class="inner">91'),
    html.replace("<th>失効予定月</th>", "<th>Unknown</th>"),
    html.replace("<dd>60</dd>", "<dd>60ポイント</dd>"),
    html.replace("<dd>60</dd>", "<dd>61</dd>"),
    html.replace("<dt>通常獲得ポイント</dt>", "<dt>Unknown</dt>"),
    html.replace("2099/06", "2099/13"),
    html.replace("<td>有効</td>", "<td>-</td>"),
    html.replace("<td>有効</td>", "<td>Unknown</td>"),
    html.replace('<dl class="detail">', '<ul class="link-list"></ul><dl class="detail">'),
    html.replace("</dl>", "</dl><p>Unknown</p>"),
    html.replace(">開く</td>", ">Unknown</td>"),
    html.replace('<div class="tab-panel">', '<div class="other">'),
    html.replace("</body>", ""),
    html.replace("</html>", ""),
    html.slice(0, html.indexOf('<div class="tab-panel">') + 100),
    html.replace("90</td>", "9,000</td>"),
    html.replace("90</td>", "9,0</td>"),
    html.replace("90</td>", "0,090</td>"),
    html.replace('class="sp-fnt10px">2099/01/15', 'class="sp-fnt10px">2099/02/30'),
    html.replace('<br class="sp-block">', "<br>"),
    html.replace("</tbody></table></div></div>", "</tbody></table></div>"),
  ])
    expect(() => normalize(input, "100")).toThrow();
  expect(() => normalize(html, "101")).toThrow("overview_total_mismatch");
});

test("the markup of the 2026-12-23 page: split labels, commas, breakdown links and a pending row", () => {
  const input = syntheticJPointHistory();
  const [pending, ...rest] = input.rows;
  const data = {
    ...input,
    reportedTotal: "1240",
    rows: [
      { ...pending!, earned: "1230", remaining: "1200", bonus: "1160", status: "集計中" as const },
      ...rest,
    ],
  };
  const html = syntheticJPointHistoryHtml(data)
    .replaceAll("<th>獲得月（支払月）</th>", "<th>獲得月<br> <span>\n（支払月）\n</span>\n</th>")
    .replace("<th>獲得ポイント</th>", "<th>\n獲得<br>ポイント\n</th>")
    .replace("<th>失効予定月</th>", "<th>\n失効<br>予定月\n</th>")
    .replaceAll("1230<", "1,230<")
    .replaceAll("1200<", "1,200<")
    .replaceAll("1160<", "1,160<")
    .replaceAll(">開く</td>", "></td>")
    .replace("</dl>", '</dl><ul class="link-list"><li><a>内訳</a></li></ul>');
  expect(html).toContain("1,230<");
  expect(normalize(html, "1240")).toEqual(data);
  // The pending row's points are part of the reported total.
  expect(() => normalize(html, "40")).toThrow("overview_total_mismatch");
});
test("every status the page's own legend lists is read as displayed", () => {
  for (const status of ["集計中", "有効", "期限迫る", "当月失効"] as const) {
    const input = syntheticJPointHistory();
    input.rows[1]!.status = status;
    expect(normalize(syntheticJPointHistoryHtml(input), "100").rows[1]?.status).toBe(status);
  }
});
test("a debit card's page names the month of granting in all three tables, or none", () => {
  const input = { ...syntheticJPointHistory(), paymentTextBasis: "granted" as const };
  const html = syntheticJPointHistoryHtml(input);
  expect(html.match(/獲得月（付与月）/gu)).toHaveLength(3);
  expect(html).not.toContain("支払月");
  expect(normalize(html, input.reportedTotal)).toEqual(input);
  expect(normalize(syntheticJPointHistoryHtml(), "100")).not.toHaveProperty("paymentTextBasis");
  expect(() => normalize(html.replace("付与月", "支払月"), "100")).toThrow("header_unsupported");
  expect(() => normalize(html.replaceAll("付与月", "利用月"), "100")).toThrow("header_unsupported");
});
