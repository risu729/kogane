// The pages as observed on 2026-12-24, with synthetic values.
import {
  smartExBalance,
  smartExEmptyMonth,
  smartExMonth,
} from "../../../packages/parsers/test/smart-ex-fixture";

/** The sign-in form, with the registration button beside it. */
export const FORM = `<form action="https://shinkansen2.jr-central.co.jp/RSV_P/ClientService" method="post" name="main" autocomplete="off" novalidate>
  <input type="hidden" name="_PageID" value="RSWP100P211"><input type="hidden" name="_ActionID" value="">
  <input type="tel" name="01" id="pw-2" value="" maxlength="10" placeholder="数字10桁（半角）">
  <input type="password" name="02" id="pw-1" maxlength="8">
  <input type="submit" class="designed" rel="log-but-1" value="ログイン" onclick="JavaScript:cfEXPY_doAction('RSWP100AIDP008');return false;" />
  <button type="submit" class="designed" rel="log-but-2" onclick="JavaScript:cfEXPY_doAction('RSWP100AIDP007');return false;">スマートEX 会員登録</button>
  </form><script>
    function cfEXPY_doAction(id) { document.main._ActionID.value = id; document.main.submit(); }
  </script>`;

/** The member menu: a booking control beside the travel site's link. */
export const MENU = `<h1>メニュー</h1><p>架空 会員 様</p>
  <form action="/RSV_P/p98/ClientService" method="post" name="main"><input type="hidden" name="_ActionID" value="">
  <a href="#" name="b-1" onclick="cfEXPY_doAction('RSWP120AIDP001');return false;">新規予約</a>
  <a href="#" name="b-20" onclick="if(cfEXPY_checkLoadEnd()){window.open('/RSV_P/p98/jsp/new_window.html','New_Screen');cfEXPY_doNoCheckAction('RSWP120AIDP044','New_Screen');}return false;">EX旅先予約</a></form>
  <script>
    let loaded = false; addEventListener("load", () => { loaded = true; });
    function cfEXPY_checkLoadEnd() { return loaded; }
    function cfEXPY_doNoCheckAction(id, target) {
      document.main._ActionID.value = id; document.main.target = target; document.main.submit();
    }
  </script>`;

const points = (size: string, amount: string, unit: string) =>
  `<span class="c-text-point"><span class="color-secondary ${size}">${amount}</span><span class="c-text-point_unit">${unit}</span></span>`;

export function balancePage(value = smartExBalance()): string {
  return `<header><p>カクウ カイイン様のマイページ</p><div class="c-box-point_value">${value.amount}</div></header>
  <div id="pntGrp" class="is-active"><dl id="crntRiyoPsblPntGrp">
    <dt id="crntRiyoPsblPntLbl">${value.label}</dt>
    <dd id="riyoPsblPnt"><span class="color-secondary">${value.amount}</span><span class="c-text-point_unit">${value.unit}</span></dd></dl>
  <div id="riyoPsblPntGrp"><ul class="c-point-balance">${value.categories
    .map(
      (part, index) => `
    <li class="c-point-balance_item"><div class="c-point-balance_title"><span class="${index ? "c-label-point-limit" : "c-label-point-normal"}">${part.label}</span>
      ${points("fz-pc-26", part.amount, part.unit)}</div>
      <ul class="c-point-balance_detail">${part.rows
        .map(
          (row) => `
        <li class="c-point-balance_detail_item"><div class="c-point-balance_expire"><span class="c-point-balance_expire_title">${row.label}</span>
          <span class="c-point-balance_expire_date">${row.through}</span></div>
          <div class="c-point-balance_point">${points("", row.amount, row.unit)}</div></li>`,
        )
        .join("")}</ul></li>`,
    )
    .join("")}</ul></div>
  <button type="button">LINEと連携する</button></div>`;
}

export function historyPage(
  value: ReturnType<typeof smartExMonth> | ReturnType<typeof smartExEmptyMonth>,
): string {
  const label = value.emptyMessage ?? "ポイントの反映にはお時間がかかる場合がございます。";
  const months = ["2096/03", "2096/02", "2096/01", "2095/12"];
  return `<header><p>カクウ カイイン様のマイページ</p></header>
  <div id="pntHstLbl" class="c-datatable_header"><span>${label}</span>
  <select class="c-select-sm" name="select4">${months
    .map(
      (month) =>
        `<option value="${month.replace("/", "")}"${month === value.month ? " selected" : ""}>${month}</option>`,
    )
    .join("")}</select></div>${
    value.rows.length === 0
      ? ""
      : `<ul class="c-point-history"><li class="c-point-history_item c-point-history_item--header"><div>反映日</div><div>内容</div></li>${value.rows
          .map(
            (row) => `
      <li class="c-point-history_item c-point-history_body_item"><div class="c-point-history_date sp">${row.reflectedDate}</div>
        <div class="c-point-history_date pc">${row.reflectedDate}</div>
        <div class="c-point-history_type"><span class="c-label-point-get">${row.action}</span></div>
        <div class="c-point-history_category"><span>${row.category.replace("(", '<br class="sp">(')}</span></div>
        <div class="c-point-history_point"><span>${row.amount}</span></div>
        <div class="c-point-history_desc"><span>${row.reason.replaceAll("\n", "<br>\n")}</span></div></li>`,
          )
          .join("")}</ul>
    <ul class="c-pager">${'<li class="c-pager_item"><span>1</span></li>'.repeat(value.pagerItems)}</ul>`
  }`;
}
