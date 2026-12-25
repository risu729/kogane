import { jmbActivityTable, jmbFixture } from "../../../packages/parsers/test/jmb-fixture";

/** The activity block: the form with the period and the table below it. The form
 * is sent a little late, so that a reader that doesn't wait gets the old table. */
function activity(whole: boolean): string {
  const cells = (row: string[]) =>
    row.map(
      (cell, index) => `<td${row.length === 8 && index === 1 ? ' colspan="4"' : ""}>${cell}</td>`,
    );
  return `<form name="CnfMlgActionForm_ja" method="post" action="/JmbWeb/JR/CnfMlg_ja.do">
      <input type="hidden" name="org.apache.struts.taglib.html.TOKEN" value="synthetic">
      <select name="strAcuSrchTrm" onchange="setTimeout(() => this.form.submit(), 300)"><option value="">2095年12月01日　～　2096年03月01日</option>
        <option value="20950901-20951130">2095年09月01日　～　2095年11月30日　を表示</option>
        <option value="20950301-20960301"${whole ? " selected" : ""}>まとめて表示</option></select>
      <input type="hidden" name="oneceFlg" value=""></form>
    <table class="tableA02 mileTable"><thead><tr><th rowspan="2">日付</th><th colspan="4" rowspan="2">内容</th>
      <th rowspan="2">マイル</th><th rowspan="2">ボーナス<br>
        マイル</th><th rowspan="2">合計
        マイル <span>＋</span></th><th rowspan="2">有効マイル</th><th colspan="2">FLY ON</th></tr>
      <tr><th>ポイント</th><th>回数</th></tr></thead>
      <tbody>${jmbActivityTable(whole)
        .rows.map((row) => `<tr>${cells(row).join("")}</tr>`)
        .join("")}</tbody></table>`;
}

/** The mileage detail page as observed on 2026-12-24, with invented values. The
 * member's name and number and the lifetime miles show that they are not read. */
export function detailPage(sample = jmbFixture(), whole = false): string {
  const [label, day, amount] = sample.balance;
  const bucket = (name: string, column: number) =>
    sample.expiry.buckets
      .map((row) => `<input type="hidden" name="${name}" value="${row[column]}">`)
      .join("");
  return `<title>JALマイレージバンク - マイル詳細</title>
    <p>架空 会員 様 900000001</p>
    <div id="maincontents"><div id="maincontentsLeft"><h2 class="blueBox">個人</h2><div class="blueBoxBg">
      <dl class="balancemile"><dt><em>${label}</em>
        ${day}</dt><dd><span class="s5"><em>${amount!.replace("マイル", "")}</em></span> マイル</dd></dl>
      <table class="tableA02 termmile"><thead><tr><th colspan="5">有効期限別マイル（<a href="#">有効期限別マイル詳細</a>）</th></tr></thead>
        <tbody>${sample.expiry.lines.map((line) => `<tr><td colspan="5">${line}</td></tr>`).join("")}</tbody></table>
      <dl class="balancemile"><dt><em>生涯マイル</em>（2096年03月01日現在）</dt><dd><span>98,765</span>マイル</dd></dl></div></div>
      <div class="resultInfoBlockA01">${activity(whole)}</div></div>
    <form name="mlgDetails" method="post" action="/JmbWeb/JR/ExpMlgDetails_ja.do">${bucket("expMlg", 1)}${bucket("expMlgDate", 0)}</form>`;
}

const note = (text: string) =>
  `<div class="ds-inlineNote" role="alert"><p class="ds-text">${text}</p></div>`;

/**
 * The sign-in page: one document whose script swaps the password form, the
 * passkey form and what the provider answers. It asks the browser for the
 * passkey itself, as the real page does.
 */
export const LOGIN_PAGE = `<title>JAL | 会員ログイン</title><div id="contents">
  <h1>会員ログイン</h1><div id="JS_error"></div>
  <div class="formPanel"><div class="formPanel__inner"><h2>パスワードでログインする</h2>
    <form name="form"><input type="text" id="LB_input-jmbnumber-1" name="id"><input type="password" name="password">
    <button type="button">ログイン</button></form></div>
  <div class="formPanel__inner"><h2>パスキーでログインする</h2><button type="button" id="open">ログイン</button>
    <button type="button"><img alt="LINEでログイン"></button></div></div></div>
  <script>
    const contents = document.getElementById("contents");
    const send = (fields) => fetch("/account/login", { method: "POST", body: new URLSearchParams(fields) }).then((r) => r.json());
    const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const fail = (text) => { document.getElementById("JS_error").innerHTML = ${JSON.stringify(note("TEXT"))}.replace("TEXT", text); };
    // The page sends one request by itself when it opens. What it holds was not recorded.
    send({ opened: "1" });
    async function login() {
      const first = await send({ ID: document.getElementById("LB_input-jmbnumber").value });
      if (first.resultCode !== "CO-SC0002") return fail("認証に失敗しました。");
      let credential;
      try {
        credential = await navigator.credentials.get({ publicKey: { rpId: "jallogin.jal.co.jp", userVerification: "required",
          challenge: bytes(first.challenge), allowCredentials: [] } });
      } catch { return fail("パスキー認証が中断されました。"); }
      const second = await send({ Fs2AuthenticationResponse: credential.id, user: new TextDecoder().decode(credential.response.userHandle),
        signature: btoa(String.fromCharCode(...new Uint8Array(credential.response.signature))),
        counter: new DataView(credential.response.authenticatorData).getUint32(33) });
      if (second.html) contents.innerHTML = second.html;
      else if (second.next) location.href = second.next;
      else fail("認証に失敗しました。");
    }
    document.getElementById("open").onclick = () => {
      contents.innerHTML = '<h1>パスキーで会員ログイン</h1><div id="JS_error"></div><div class="formPanel__inner"><form name="form">' +
        '<input type="text" id="LB_input-jmbnumber" name="id" maxlength="9"><button type="button" id="go">ログイン</button></form>' +
        '<button type="button">パスワードでログイン</button></div>';
      document.getElementById("go").onclick = login;
    };
  </script>`;

export const OTP_SCREEN = `<h1>ワンタイムパスワード入力</h1><input type="text" name="otp"><button type="button">送信</button>`;
