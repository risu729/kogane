// A synthetic copy of what the collector meets on the bank's site: a page that
// asks for a passkey, and pages that load their data from another host.
import {
  sumishinSbiBalance,
  sumishinSbiMonth,
} from "../../../packages/parsers/test/sumishin-sbi-bank-fixture";

export const CUSTOMER_NUMBER = "9900000001";
const API = "https://api.www.netbk.co.jp/web/";
/** Where the synthetic login page sends what it got from the passkey. */
export const SUBMIT = "https://authn.www.netbk.co.jp/auth/v2/notify/authenticationResult";
const HOME = "/contents/pages/wpl010002/i010002CT/DI01000200?CallerScreen=1";

const call = (name: string) => `fetch("${API}login/v1/${name}", { method: "POST", body: "{}" })`;

/** The link and the two calls of the login page, without a passkey request. */
export const loginLink = (pressed = "") =>
  `<a href="#" onclick='${call("doPasskeyLogin")};${pressed}'>パスキーでログイン</a>` +
  `<script>${call("doAutoFilLogin")}</script>`;

/** The page also asks by itself when it opens, as an offer beside its form. A
 * press before that is lost. */
export const LOGIN_PAGE = `<h1>ログイン</h1><a href="#" id="passkey"> パスキーで
ログイン </a><script>
const get = (extra) => navigator.credentials.get({
  publicKey: {
    challenge: new Uint8Array(32).fill(7), rpId: "netbk.co.jp", allowCredentials: [], userVerification: "required",
  }, ...extra,
});
const offer = new AbortController();
setTimeout(async () => {
  await ${call("doAutoFilLogin")};
  get({ mediation: "conditional", signal: offer.signal }).catch((error) => { window.offered = error.name; });
  document.querySelector("#passkey").onclick = signIn;
}, 500);
async function signIn(event) {
  event?.preventDefault();
  offer.abort();
  try {
    await ${call("doPasskeyLogin")};
    const credential = await get();
    if (!(credential instanceof PublicKeyCredential) || !(credential.response instanceof AuthenticatorAssertionResponse)) throw Error();
    const text = new TextDecoder();
    const sent = [credential.id, credential.type, ...["clientDataJSON", "authenticatorData", "signature", "userHandle"]
      .map((name) => text.decode(credential.response[name]))];
    const response = await fetch("${SUBMIT}", { method: "POST", body: JSON.stringify(sent) });
    location.href = (await response.json()).next;
  } catch { document.body.append("ログインできません"); }
}
</script>`;

/** Loads one address when it opens and draws nothing. */
export const dataPage = (path: string, method = "GET") =>
  `<h1>x</h1><script>fetch("${API}${path}", { method: "${method}", headers: { "x-page": "1" } })</script>`;

export const STATEMENT_PAGE = `<a href="#" onclick="go(-1)">前の月</a><a href="#" onclick="go(1)">次の月</a><script>
let shown = new Date(Date.UTC(2096, 1, 1)), busy = false;
const ask = (path) => fetch("${API}wpl020201/" + path, { headers: { "x-page": "1" } });
ask("v2/doInit?crncyCode=01");
async function go(step) {
  event.preventDefault();
  if (busy) { document.body.replaceChildren(); return; }
  busy = true;
  shown.setUTCMonth(shown.getUTCMonth() + step);
  const month = shown.toISOString().slice(0, 7).replace("-", "");
  await ask("v1/doMonthlyShow?crncyCode=01&dspYearMonth=" + month + "&procMethod=2&scStartKey=&acctBusPdCode=0101001");
  setTimeout(() => { busy = false; }, 200);
}
</script>`;

const answer = (params: object) => ({ params: { customerNumber: CUSTOMER_NUMBER, ...params } });

export const balanceAnswer = () => answer(sumishinSbiBalance().params);
export const pointsAnswer = () =>
  answer({
    totalPoint: "77",
    usuallyPointBalance: "77",
    limitPointBalance: "0",
    expirationBalanceInfo: [],
    pointDetailInfo: [{ customerNumber: CUSTOMER_NUMBER, kept: "1" }],
  });

/** The fixture's rows moved to the month asked for. */
export const monthAnswer = (month: string) => {
  const { params } = sumishinSbiMonth();
  return answer({
    ...params,
    sbji020201Tr01: params.sbji020201Tr01.map((row) => ({
      ...row,
      dpstWthdrwlDate: month + (row as { dpstWthdrwlDate: string }).dpstWthdrwlDate.slice(6),
    })),
  });
};

export const homePath = HOME;
export const apiHost = API;
