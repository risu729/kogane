// Synthetic provider pages. The structure follows the observed layout in
// docs/sources/yodobashi.md. No value comes from an account.
export const ORIGIN = "https://order.yodobashi.com";

export const FORM = `<form method="post" id="js_i_form" action="/yc/login/action.html" autocomplete="off">
  <input type="hidden" name="postToken" value="synthetic-token">
  <input type="radio" name="loginType" id="a01" value="002" checked>
  <input type="text" id="memberId" name="memberId" value="">
  <input type="password" id="password" name="password" value="">
  <input type="radio" name="loginType" id="a02" value="003">
  <input type="text" id="mailAddress" name="mailAddress" value="">
  <a href="javascript:void(0)" class="btnRed" id="js_i_login0"><span><strong>ログイン</strong></span></a>
  </form>
  <script>document.querySelector("#js_i_login0").addEventListener("click", () => {
    const form = document.querySelector("#js_i_form");
    form.insertAdjacentHTML("beforeend", '<input type="hidden" name="login" value="login">');
    form.submit();
  });</script>`;

/** The provider asks a member who is already known for the password only. */
export const PASSWORD_AGAIN = `<form method="post" id="js_i_form" action="/yc/login/action.html">
  <input type="password" id="password" name="password">
  <a href="javascript:void(0)" id="js_i_login2">ログイン</a></form>`;

export const GOLD_POINT = `<div class="gPoint"><span class="num">1200</span><span class="unit">ゴールドポイント</span></div>`;
export const EXPIRATION = `<div class="expiration"><span>2096年4月30日</span><span>まで有効</span></div>`;

export function accountPage(points = GOLD_POINT, expiration = EXPIRATION, extra = ""): string {
  return `<header><span>1200</span> ゴールドポイント</header>
    <div class="pointInfoWidget"><div class="gpDetailBox"><div class="gpUnit"><table><tr>
    <th>ゴールドポイント</th><td class="txtArea">${points}${expiration}</td></tr></table></div>${extra}</div></div>`;
}

export const HEADING = "<h1>ゴールドポイントご利用履歴一覧</h1>";
export const EMPTY_HISTORY = `${HEADING}<form id="js_i_form"><div class="nb">ゴールドポイントご利用履歴はございません。</div></form>`;
export const ACTIVE_HISTORY = `${HEADING}<form id="js_i_form"><table><tr><td>2096年1月2日</td><td>SYNTHETIC ROW</td></tr></table></form>`;
