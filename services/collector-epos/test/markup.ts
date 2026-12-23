import type { Target } from "../src/inquiry";
import { sample } from "./fixture";

function table(headers: string[], rows: string[][]) {
  return `<table class="table01 narrow">
    <tr>${headers.map((h) => `<th>${h}</th>`).join("")}</tr>
    ${rows.map((row) => `<tr>${row.length === 1 ? `<td colspan="${headers.length}">${row[0]}</td>` : row.map((s) => `<td>${s}</td>`).join("")}</tr>`).join("")}
    </table>`;
}

/** Synthetic member page markup for one scope. */
export function render(target: Target): string {
  const value = sample(target);
  if (value.shopping) {
    const [year, month] = value.month.split("-");
    return `<h1 class="heading01">月別ご利用履歴照会</h1>
      <form name="useHistoryPForm" method="post" action="/memberservice/pc/usehistoryreference/use_history_dispatch.do">
      <select name="monthSelectTagsDateYear"><option value="${year}">${year}年</option></select>
      <select name="monthSelectTagsDateMonth"><option value="${month}">${Number(month)}月</option></select>
      <a href="javascript:void(0)" onclick="this.closest('form').requestSubmit()">履歴照会</a>
      </form><div class="js-moreTblWrap">${table(value.shopping.headers, value.shopping.rows)}</div>
      <div class="js-moreTblWrap">${table(value.cashAdvances.headers, value.cashAdvances.rows)}</div>`;
  }
  if (value.columns) return table(value.columns, [value.dates, value.amounts, ["other settings"]]);
  if (value.headers) return table(value.headers, value.rows);
  if (value.months)
    return `<div class="refColL">${value.label}</div><div class="refColR">${value.balance}</div>
    <div class="point-toggle-wrap">${value.months
      .map(
        (row) => `<div class="point-toggle-trigger">
    <span class="point-date">${row.month}</span><span class="point-increase">${row.credit}</span>
    <span class="point-decrease">${row.debit}</span></div>`,
      )
      .join("")}</div>`;
  return `<table class="mc37table"><tr><th>${value.label}</th><td>${value.balance}</td></tr></table>`;
}
