// The pages of the login as `src/browser-bootstrap.ts` meets them, with invented
// values. The login page asks the browser for the passkey itself, as JRE ID's does.

export const HOME_PAGE = `<a href="https://www.mobilesuica.com/ka/lg/RequestIdpAuthentication.aspx?returnId=SFRKALGPC02&amp;pguid=synthetic">JRE ID</a>`;

export const LOGIN_PAGE = `<title>ログイン | JRE ID</title><button type="button" id="open">パスキーでログインする</button>
  <div id="form"></div>
  <script>
    const send = (fields) => fetch("/idcs/account/login", { method: "POST", body: JSON.stringify(fields) }).then((r) => r.json());
    const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
    async function login() {
      const first = await send({ username: document.querySelector("input").value });
      let credential;
      try {
        credential = await navigator.credentials.get({ publicKey: { rpId: "id.jreast.co.jp", userVerification: "required", timeout: 60000,
          challenge: bytes(first.challenge), allowCredentials: [{ type: "public-key", id: bytes("YWxsb3dlZA==") }] } });
      } catch { return; }
      const second = await send({ Fs2AuthenticationResponse: { id: credential.id,
        signature: text(credential.response.signature), userHandle: text(credential.response.userHandle) } });
      location.href = second.next;
    }
    document.getElementById("open").onclick = (event) => {
      event.target.remove();
      document.title = "パスキーでログイン | JRE ID";
      document.getElementById("form").innerHTML = '<input name="id"><button type="button">パスキーでログインする</button>';
      document.querySelector("#form button").onclick = login;
    };
  </script>`;

export const MENU_PAGE = `<a href="/ka/lg/SuicaChangeTransfer.aspx?LoginTransferId=SFRIQIRPC22&amp;returnId=SFRCMMEPC03">SF（電子マネー）利用履歴</a>`;

export const TRANSFER_PAGE = `<form method="post" action="/iq/ir/SuicaDisp.aspx"></form>`;

export const HISTORY_PAGE = `<form><input name="baseVariable" value="synthetic-state"></form>`;
