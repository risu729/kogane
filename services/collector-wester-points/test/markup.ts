import { westerFixture } from "../../../packages/parsers/test/wester-fixture";

export { westerFixture };

const heading = (text: string) => `<h3>${text}</h3>`;
const table = (rows: string[][]) =>
  `<table class="typeP widthFix"><tbody>${rows
    .map(
      ([label, amount], index) =>
        `<tr>${index === 0 ? `<th>${label}</th>` : `<td>${label}</td>`}<td class="point_count${index === 0 ? " yourPoint" : ""}">${amount!.replace("ポイント", " ポイント")}</td></tr>`,
    )
    .join("")}</tbody></table>`;

/** The member inquiry as observed on 2026-12-24, with synthetic amounts. */
export function inquiryPage(sections = westerFixture().sections, extra = "", kigen = ""): string {
  const [total, basic, limited] = sections;
  return `<main id="contents"><h2>WESTERポイント照会<span class="fs3"></span></h2>
    <div class="contentMain"><h3>WESTERポイント履歴（当月を含め過去13ヶ月）</h3>
      <p>履歴を確認したい年月を選択して<span>【検索】</span>ボタンをクリックしてください。</p></div>
    <div class="content">${heading("架空 会員" + total!.heading)}${table(total!.rows)}
      ${heading(basic!.heading)}${table(basic!.rows)}
      ${heading(limited!.heading)}
      <div id="kigenDiv" class="tableWrap js-accordionWrap last">${table(limited!.rows)}${kigen}</div>${extra}
      <table class="typeB bgGray mb50"><tbody><tr><td class="itemName">年/月
        <select id="ymref" name="ymref"><option value="209603">2096/03</option></select>
        <input class="btn_submit01" type="button" value="検索"></td><td>
        <span>※</span>1ページにつき最大100件まで表示できます。</td></tr></tbody></table>
      <div id="submitBtn"><p><a href="#"><img alt="戻る"></a></p></div><p><a href="#">↑表の一番上へ</a></p></div></main>`;
}

export const ERROR_PAGE = `<main id="contents"><h2>エラー</h2><div class="content">
  <p>処理が失敗しました。おそれいりますが最初からやりなおしてください。</p></div></main>`;

/** The sign-in form, with the two buttons for other member numbers. */
export const FORM = `<form id="loginForm" action="/" method="post">
  <input type="hidden" name="_csrf" value="synthetic">
  <p><strong><span id="msg"></span></strong></p>
  <input autocomplete="webauthn" id="label-westerid" name="westerId" type="text" maxlength="12" inputmode="numeric">
  <input id="textPassword" name="password" type="password" maxlength="64">
  <input type="checkbox" name="passshow">
  <button type="button" onclick="loginAction()"><span>ログイン</span></button>
  <button type="button" onclick="exAction()"><span>EX会員IDでログイン</span></button>
  <button type="button" onclick="jrKyushuAction()"><span>JR九州Web会員IDでログイン</span></button></form>
  <script>
    function submitTo(path) { const f = document.getElementById("loginForm"); f.action = path; f.submit(); }
    function loginAction() { submitTo("/web/v1/login/do_login"); }
    function exAction() { submitTo("/web/v1/login/do_login_exid"); }
    function jrKyushuAction() { submitTo("/web/v1/login/do_login_kid"); }
  </script>`;

/** What the page's own script does when it loads. The address is the observed
 * one; the form that carries the answer is made up. */
export const LOGIN_PAGE = `${FORM}
  <form id="passkey" method="post" action="/web/v1/login/do_login_passkey"><input type="hidden" name="answer"></form>
  <script>
    const waiting = new AbortController();
    addEventListener("load", async () => {
      if (!(await PublicKeyCredential.isConditionalMediationAvailable())) return;
      const answer = await navigator.credentials.get({ mediation: "conditional", signal: waiting.signal, publicKey: {
        challenge: new Uint8Array(32).fill(7), rpId: "auth.westjr.co.jp", userVerification: "required" } });
      const form = document.querySelector("#passkey");
      form.elements.answer.value = JSON.stringify(answer);
      form.submit();
    });
  </script>`;
