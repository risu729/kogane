// Synthetic pages with the structure recorded in docs/sources/recruit-point.md
// and docs/sources/ponta.md. The member name, links and other balances stand
// for what must never leave the page.
import { recruitBalancesFixture } from "../../../packages/parsers/test/recruit-point-fixture.ts";
import { pontaFixture } from "../../../packages/parsers/test/ponta-fixture.ts";
import type { Source } from "../src/inquiry";

export const sample = (source: Source) =>
  source === "ponta" ? pontaFixture() : recruitBalancesFixture();

export const FORM = `<form method="post" name="member_OIDCLoginActionForm" action="/member/OIDCLogin/doAuth" novalidate>
  <input type="hidden" name="redirect_uri" value="/member/loginDelegate/done/">
  <input type="email" name="mainEmail" id="mainEmail"><input type="password" name="passwd" id="passwordText">
  <button type="submit" id="sbmbtn">ログイン</button></form>`;

/** The login page asks for a passkey by itself. What it does with the answer is
 * not recorded, so the address and the form are made up. */
export const PASSKEY_POST = "/member/passkey/synthetic/";
export const LOGIN_PAGE = `${FORM}<form method="post" id="passkey" action="${PASSKEY_POST}"><input type="hidden" name="answer"></form>
  <script>onload = async () => {
    if (!(await PublicKeyCredential.isConditionalMediationAvailable())) return;
    const answer = await navigator.credentials.get({ mediation: "conditional", publicKey: {
      challenge: new Uint8Array(32).fill(7), rpId: "point.recruit.co.jp", allowCredentials: [], userVerification: "required" } });
    const form = document.querySelector("#passkey");
    form.elements.answer.value = JSON.stringify(answer);
    form.submit();
  }</script>`;

export function siteRow(row: {
  site: string;
  points: string;
  earliestExpiry: string;
  noPoint: boolean;
}) {
  return `<li class="list-item${row.noPoint ? " no-point" : ""}">
    <div class="site"><div class="logo"><img alt="${row.site}"></div></div>
    <div class="limited-point"><span class="pt-val-s">${row.points}</span></div>
    <div class="date-shortest">${row.earliestExpiry}</div>
    <div class="point"><span class="pt-val total-point">8,888</span></div>
    <div class="use"><a href="/synthetic-redemption">synthetic action</a></div></li>`;
}

function recruitPage() {
  const { total, common, limited, headers, sites } = recruitBalancesFixture();
  return `<style>div { min-height: 18px } img { width: 120px; height: 20px }</style>
    <div class="member">private-member-name</div>
    <div class="pc-left"><div class="total-point"><div class="block-shadow">
      <div class="point-total"><span class="text">${total.label}</span>
      <span class="pt-val-l">${total.points}</span></div>
      <ul class="list">
        <li class="ins-recruit-point">
          <div class="list-left"><div class="list-point-type">${common.label}</div>
          <div class="list-limit">${common.expiry}</div></div>
          <div class="list-right"><span class="pt-val-s">${common.points}</span></div></li>
        <li><div class="list-left"><div class="list-point-type">${limited.label}</div></div>
          <div class="list-right"><span class="pt-val-s">${limited.points}</span></div></li>
      </ul>
      <div class="point-connect"><ul class="list"><li>Ponta <span class="pt-val-s">777</span></li></ul></div>
    </div></div></div>
    <div class="site-list">
      <div class="list-head"><div class="list-item">${headers.map((name) => `<div>${name}</div>`).join("")}</div></div>
      <ul class="list-body">${sites.map(siteRow).join("")}</ul>
    </div>
    <div class="js-selva-connect site-limited-point-list"><span class="total-point">9,999</span></div>`;
}

function pontaPage() {
  const { heading, summary, detail } = pontaFixture();
  return `<div class="member">private-member-name</div><h2>${heading}</h2>
    <ul><li class="messageBalanceref01"><strong class="pontaPoint01">${summary.label}</strong>
      <strong>${summary.amount.replace("ポイント", "")}</strong><span>ポイント</span> ${summary.through}</li>
    <li class="messageBalanceref01"><strong class="recruitPoint01">リクルートポイント</strong> 777ポイント</li></ul>
    <div class="pointDetailPonta"><p class="pointType">${detail.label}</p>
      <p class="usablePoint"><strong>${detail.amount.replace("ポイント", "")}</strong>ポイント</p>
      <p class="limitday">${detail.through}</p></div>`;
}

export const render = (source: Source) => (source === "ponta" ? pontaPage() : recruitPage());
