// Synthetic pages in the markup the provider's pages had on 2026-12-24. Every
// value is invented.
import {
  cardOverview,
  confirmedUsage,
  testCard,
  unconfirmedUsage,
} from "../../../packages/parsers/test/mufg-card-fixture";

export const connection = {
  card: testCard,
  userId: "syntheticuser",
  password: "syntheticpass",
  phoneLast4: "7391",
};
export const otherCard = "card-syntheticseconds";

/** The view a page function returns, without the alias the Worker adds. */
export function overviewView() {
  const { card: _card, ...view } = cardOverview();
  return view;
}
export function monthView(month = "2096-02", state: "confirmed" | "unconfirmed" = "confirmed") {
  const { card: _card, ...view } = state === "confirmed" ? confirmedUsage() : unconfirmedUsage();
  const [year, number] = month.split("-");
  return {
    ...view,
    payment: ["お支払日", `${year}年${number}月09日`],
    rows: view.rows.map(([, ...cells]) => [`${year}/${number}/04`, ...cells]),
  };
}

export const LOGIN = `
<div class="error_message" id="errMsgText" style="display:none"><p></p></div>
<form action="/newsplus/loginaction.html" method="POST" id="loginFormNavi">
  <input type="text" name="webId"><input type="password" name="webPassword">
  <input type="hidden" name="cardBrand" id="cardBrand" value="0011">
  <input id="submit1" name="submit1" type="submit" class="addAuthPU button00" value="ログイン">
</form>
<span id="addAuthPU" style="display:none"><h2 class="title11">追加確認項目の入力</h2>
  <p id="errorText1" style="display:none"></p>
  <form action="/newsplus/loginaction.html" method="POST" id="loginFormNaviPU">
    <input id="webId2" type="text" name="webId" style="display:none">
    <input id="webPassword2" type="password" name="webPassword" style="display:none">
    <p id="errorText2" style="display:none"></p>
    <dl><dt><input type="radio" id="addAuthSelect2" name="webAddAuthType" value="2">&nbsp;生年月日（西暦）の生年月</dt>
      <dt><input type="text" id="webBirthDay" name="webBirthDay" maxlength="6">（半角数字6桁）</dt></dl>
    <dl><dt><input type="radio" id="addAuthSelect1" name="webAddAuthType" value="3" onclick="choosePhone()">&nbsp;電話番号下4桁 </dt>
      <dt><input type="text" id="webPhoneNum" name="webPhoneNum" maxlength="4">（半角数字4桁）</dt></dl>
    <input id="submit" name="submit" type="submit" class="addAuthLogin button00" value="ログイン">
  </form></span>
<script>
  const at = (id) => document.getElementById(id);
  function choosePhone() { at("webPhoneNum").disabled = false; at("webBirthDay").disabled = true; }
  // As the provider's own handlers do: a failed answer is taken for one without
  // an error, and an answer without the marker lets the button post its form.
  function ask(fields, pattern) {
    const request = new XMLHttpRequest();
    request.open("POST", "/newsplus/loginaction.html", false);
    request.send(new URLSearchParams({ ...fields, cardBrand: at("cardBrand").value }));
    return request.status === 200 ? request.responseText.match(pattern)[1] : "";
  }
  at("submit1").addEventListener("click", (event) => {
    const form = at("loginFormNavi");
    const fields = { webId: form.webId.value, webPassword: form.webPassword.value };
    const message = ask({ ...fields, webAddAuthVFlg: "1" }, /errMsgb(.*)errMsga/);
    event.preventDefault();
    if (message) {
      form.webId.value = form.webPassword.value = "";
      at("errMsgText").textContent = message;
    }
    at("webId2").value = form.webId.value;
    at("webPassword2").value = form.webPassword.value;
    at(message ? "errMsgText" : "addAuthPU").style.display = "";
  });
  at("submit").addEventListener("click", (event) => {
    const form = at("loginFormNaviPU");
    const fields = { webAddAuthType: form.webAddAuthType.value, webPhoneNum: form.webPhoneNum.value };
    const message = ask({ ...fields, webAddAuthVFlg: "2" }, /errAAMsgb(.*)errAAMsga/);
    if (!message) return;
    event.preventDefault();
    at("errorText2").textContent = message;
    at("errorText2").style.display = "";
  });
</script>`;

export const MEMBER = `<p>架空 会員様</p><a href="/newsplus/logout.html">ログアウト</a>
<a href="/newsplus/seamless_login.html?siteCd=0002" target="_blank">ご請求額・利用明細照会</a>
<a href="/newsplus/seamless_login.html?siteCd=0004" target="_blank">ポイント照会</a>`;

/** The hop between the two hosts posts itself. */
export const HOP = `<form method="post" action="https://www2.mufgcard.com/inet/dy/meisaisyokai/index.html"></form>
<script>addEventListener("load", () => document.forms[0].submit());</script>`;

const labelled = (label: string, value: string) =>
  `<dl><dt class="sp">${label}</dt><dd>${value}</dd></dl>`;
const HEAD = `<style>.sp { display: none }</style><h1><img alt="My Digital Connect"></h1>`;

export function overviewPage(bills = cardOverview().bills, plan = "未登録", cards = "") {
  const row = ([state, day, amount]: string[]) => `<tr><th>${state}</th>
    <td>${labelled("お支払日", day!)}</td><td>${labelled("お支払合計額", amount!)}</td>
    <td>${labelled("ご利用明細", `<a class="btn-details" href="/inet/dy/meisaisyokai/detail.html?tag=1&selectdt=${state === "確定分" ? "209602" : "209603"}">ご利用明細</a>`)}</td>
    <td>${labelled("お支払方法", state === "確定分" ? "架空振替" : "")}</td></tr>`;
  return `${HEAD}<h1 class="h1">請求額・利用明細照会</h1><h2 class="h2">請求額一覧</h2>
  <table><tr><th>カード名称</th><td>架空カード</td></tr><tr><th>カード番号</th><td>9999-99XX-XXXX-99XX</td></tr>${cards}</table>
  <table><thead><tr><td></td><th>お支払日</th><th>お支払合計額</th><th>ご利用明細</th><th>お支払方法</th></tr></thead>
    <tbody>${bills.map(row).join("")}</tbody></table>
  <form name="expiredForm" method="post" action="/inet/dy/meisaisyokai/detail.html"><table>
    <thead><tr><td></td><th>ご請求月</th><th>ご利用明細</th></tr></thead>
    <tr><th>確定分（過去）</th><td><select name="selectdt"><option value="209601">2096年01月</option></select></td>
      <td><a class="btn-details" href="#">ご利用明細</a></td></tr></table></form>
  <h3 class="h3">登録型リボ「楽Ｐａｙ」</h3>
  <table><tr><th>登録型リボ「楽Ｐａｙ」</th><td>${plan}</td></tr></table>
  <table><tr><th>変更締切日</th><td>2096年2月2日 17時まで</td></tr></table>
  <table><tr><th>交換可能ポイント</th><td>${labelled("交換可能ポイント", "13ポイント")}</td><td><a href="#">ポイント照会</a></td></tr>
    <tr class="sp"><td><a href="#">ポイント照会</a></td></tr></table>
  <h2 class="h2">ご利用明細のダウンロード</h2>`;
}

export const MONTHS = ["209603", "209602", "209601", "209512"];
function monthSelect(selected: string, months = MONTHS) {
  return `<form method="post" action="/inet/dy/meisaisyokai/detail.html"><input type="hidden" name="tag" value="1">
  <table><tr><th>ご請求月</th><td><select name="selectdt">${months
    .map(
      (value) =>
        `<option value="${value}"${value === selected ? " selected" : ""}>${value.slice(0, 4)}年${Number(value.slice(4))}月</option>`,
    )
    .join("")}</select><input type="submit" value="照会"></td></tr></table></form>`;
}

export function emptyPage(month: string, months = MONTHS) {
  return `${HEAD}<h1 class="h1">請求額・利用明細照会</h1>${monthSelect(month, months)}
  <div class="mod-box box-red"><p><strong>${month.slice(0, 4)}年${Number(month.slice(4))}月のご請求はございません。</strong></p></div>`;
}

export function usageRow([day, place, count, installment, amount, note]: string[]) {
  return `<tr><td>${labelled("ご利用日", day!)}</td><td>${labelled("ご利用店名", place!)}</td>
    <td><dl><dt class="sp">支払回数</dt><dd>${count}</dd><dt class="sp">何回目</dt><dd class="sp">${installment}</dd></dl></td>
    <td>${installment}</td><td>${labelled("ご利用金額（円）", amount!)}</td><td colspan="3">${note}</td></tr>`;
}
export const HOLDER = usageRow(["", "架空 会員", "", "", "", ""]);

/** A line of the table that names the card first and has no payment count. */
export function summedRow([user, day, place, amount, note]: string[]) {
  return `<tr><td>${labelled("ご利用者", user!)}</td><td>${labelled("ご利用日", day!)}</td>
    <td>${labelled("ご利用店名", place!)}</td><td>${labelled("ご利用金額（円）", amount!)}</td>
    <td colspan="3">${note}</td></tr>`;
}
export const SUMMED_HOLDER = summedRow(["", "", "架空 会員", "", ""]);
/** The page's own line under the others. */
export const sumRow = (amount: string, note = "架空", label = "通常払いご利用合計") =>
  summedRow(["", "", label, amount, note]);

export function detailPage(
  month: string,
  {
    rows = HOLDER +
      monthView(month.slice(0, 4) + "-" + month.slice(4))
        .rows.map(usageRow)
        .join(""),
    total = "2,400円",
    other = "",
    after = "",
    state = "確定分",
    summed = false,
  } = {},
) {
  const blank = (first = "") =>
    `<tr><th>${first}</th><td>${labelled("前月お支払後残高（円）", "")}</td><td colspan="2"></td>
     <td>${labelled("ご請求金額（円）", first && "900")}</td><td colspan="4"></td></tr>`;
  // The page of the open month has this section above its bill (2026-12-29).
  const plan = `<h2 class="h2">リボ払いのご案内</h2>
    <table><tr><th>返済方式</th><td>定額方式</td></tr><tr><th>返済コース</th><td>５千円コース</td></tr></table>`;
  return `${HEAD}<h1 class="h1">ご利用明細の照会(${state})</h1>${monthSelect(month)}
  ${state === "確定分" ? "" : plan}
  <table><tr><th>お支払日</th><td>${month.slice(0, 4)}年${month.slice(4)}月09日</td></tr></table>
  <table><tr><th>当月お支払合計額</th><td>${total}</td></tr><tr><th>当月ご請求額</th><td>${total}</td></tr>
    <tr><th>事前お支払額</th><td>0円</td></tr><tr class="pc"><th></th><td></td></tr><tr><th>合計</th><td>${total}</td></tr></table>
  <table><tr><th>カード発行会社</th><td>架空</td></tr></table>
  <h2 class="h2">ご請求明細</h2><table><thead><tr><th rowspan="2">ご利用区分</th><th rowspan="2">ご請求金額（円）</th></tr><tr><th>元金（円）</th></tr></thead>
    <tbody><tr><th>通常払い</th><td colspan="3"></td><td>${labelled("ご請求金額（円）", total)}</td><td colspan="4"></td></tr>
    ${blank(other)}${blank()}<tr><th></th><td></td><td class="sp-inline-table-wrapper sp"><table><tr><th colspan="2"></th></tr><tr><th>残高（円）</th><td></td></tr></table></td></tr></tbody></table>
  <h2 class="h2">ご利用明細</h2><table><thead>
    <tr>${summed ? '<th rowspan="2">ご利用者</th>' : ""}<th rowspan="2">ご利用日</th><th>ご利用店名</th>${summed ? "" : '<th rowspan="2">支払回数</th><th rowspan="2">何回目</th>'}<th rowspan="2">ご利用金額（円）</th><th colspan="3">摘要</th></tr>
    <tr><th>海外ご利用店名/海外都市名</th><th>現地通貨額</th><th>通貨名称</th><th>換算レート</th></tr></thead>
    <tbody>${rows}</tbody></table>${after}<h2 class="h2">ご利用明細のダウンロード</h2>
  <form name="downloadForm" action="/inet/dy/meisaisyokai/detail.html"><input type="hidden" name="selectdt" value="${month}"></form>`;
}
