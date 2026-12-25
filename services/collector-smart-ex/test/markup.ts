// The pages as observed on 2026-12-24, with synthetic values.
import {
  smartExBalance,
  smartExEmptyMonth,
  smartExMonth,
  smartExUsage,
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

/** The site's own functions: one submit for each page, by the action's code. */
const ACTIONS = `<script>
    let loaded = false, submitted = false; addEventListener("load", () => { loaded = true; });
    function cfEXPY_checkLoadEnd() { return loaded; }
    function cfEXPY_doAction(id) {
      if (!loaded || submitted) return false;
      submitted = true; document.main.target = "_self"; document.main._ActionID.value = id;
      setTimeout(() => document.main.submit(), 0);
    }
    function cfEXPY_doNoCheckAction(id, target) {
      document.main._ActionID.value = id; document.main.target = target; document.main.submit();
    }
  </script>`;

/** The member menu: a booking control beside the two links the collector uses. */
export const MENU = `<h1>メニュー</h1><p>架空 会員 様</p>
  <form action="/RSV_P/p98/ClientService" method="post" name="main"><input type="hidden" name="_PageID" value="RSWP120P101"><input type="hidden" name="_ActionID" value="">
  <a href="#" name="b-1" onclick="cfEXPY_doAction('RSWP120AIDP001');return false;">新規予約</a>
  <a href="#" name="b-10" onclick="JavaScript:cfEXPY_doAction('RSWP120AIDP010');return false;">ご利用履歴・領収書の発行</a>
  <a href="#" name="b-20" onclick="if(cfEXPY_checkLoadEnd()){window.open('/RSV_P/p98/jsp/new_window.html','New_Screen');cfEXPY_doNoCheckAction('RSWP120AIDP044','New_Screen');}return false;">EX旅先予約</a></form>${ACTIONS}`;

/** The usage history. It opens with a month, here without the search's result. */
export function usagePage(value = smartExUsage()): string {
  const options = (values: string[]) =>
    values.map((item) => `<option value="${item}">${item}</option>`).join("");
  const months = Array.from({ length: 16 }, (_, back) => {
    const month = new Date(Date.UTC(2096, 2 - back, 1)).toISOString();
    return month.slice(0, 4) + month.slice(5, 7);
  });
  const days = Array.from({ length: 31 }, (_, day) => String(day + 1).padStart(2, "0"));
  const cell = (name: string, title: string, text: string) =>
    `<table${name && ` class="${name}"`}><tr><td class="t">${title}</td><td class="c">
      ${text} </td></tr></table>`;
  let ordinal = 0;
  return `<p>架空 会員 様</p><form action="/RSV_P/p98/ClientService" method="post" name="main">
  <input type="hidden" name="_PageID" value="RSWP360P102"><input type="hidden" name="_ActionID" value="">
  <h2 class="f22_h2_rcpt">${value.offered.replace("（", "（ ").replace("〜", " 〜 ")} </h2>
  ${["sel-1", "sel-2", "sel-3", "sel-4"]
    .map(
      (name, index) =>
        `<select name="${name}" onchange="window.focus();">${options(index % 2 ? days : months)}</select>`,
    )
    .join("")}
  <button type="submit" class="re_search_btn" onclick="JavaScript:cfEXPY_doAction('RSWP360AIDP042');return false;">再検索</button>
  <div class="main-contents-wrap"><div class="stat"><p>${value.range.replace("〜", " 〜 ")}</p><p>${value.count.replace("計", "計 ").replace("件", " 件")}</p></div>
  ${value.emptyMessage === null ? "" : `<div class="stat2">${value.emptyMessage}</div>`}
  ${value.reservations
    .flatMap(({ number, rows }) =>
      rows.map(
        (row, index) => `<article${index ? ' style="display:none"' : ""}><div>
      ${index ? "" : `<h3 class="f22_h3_rcpt_num"><span class="number">${++ordinal}</span>${number.replace("：", "： ")}</h3>`}
      <div class="rcpt_wrap_1"><div class="rcpt_each"><div class="dat hakogumi">
        ${cell("date", "請求書記載日", row.billedOn)}${cell("genre", "内容", row.kind)}
        ${cell("ride", "乗車日", row.rideOn)}${cell("", "金額", row.amount)}
        <input type="submit" name="b1" value="領収書" onclick="cfEXPY_doAction('RSWP360AIDP043');return false;">
      </div></div></div></div></article>`,
      ),
    )
    .join("")}</div>
  <button type="submit" name="b5" onclick="JavaScript:cfEXPY_doAction('RSWP360AIDP020');return false;">戻る</button>
  </form>${ACTIONS}`;
}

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
