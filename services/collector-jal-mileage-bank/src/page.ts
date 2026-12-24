// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling. Only
// `readDetail` returns page text, and only of the balance and expiry blocks.

/**
 * Where the redirects between the two JAL hosts have settled, or `false` while
 * they have not. `returning` is the wait after the passkey was sent: the form
 * stays on screen until the provider answers, so only an answer ends it.
 */
export function arrival(
  returning: boolean,
): "login" | "passkey" | "challenge" | "rejected" | "error" | "detail" | false {
  if (document.readyState === "loading") return false;
  const visible = (selector: string) =>
    Array.from(document.querySelectorAll(selector)).some(
      (element) => element.getClientRects().length,
    );
  if (
    visible(
      'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
    )
  )
    return "challenge";
  if (location.origin === "https://www121.jal.co.jp")
    return document.title.trim() === "JALマイレージバンク - マイル詳細" ? "detail" : false;
  if (location.origin !== "https://jallogin.jal.co.jp") return false;
  const heading = Array.from(document.querySelectorAll("h1"))
    .map((element) => element.innerText.replace(/\s+/gu, ""))
    .join();
  if (/ワンタイムパスワード|携帯電話番号|本人確認|認証コード/u.test(heading)) return "challenge";
  if (/^\/contents\/(?:deny_)?error$/u.test(location.pathname)) return "error";
  if (document.querySelector("#JS_error")?.textContent?.trim()) return "rejected";
  if (returning) return false;
  if (heading === "会員ログイン") return "login";
  return heading === "パスキーで会員ログイン" ? "passkey" : false;
}

/** Presses the passkey button beside the password form. It only opens the
 * passkey form and sends nothing. */
export function choosePasskey(): boolean {
  const panels = Array.from(document.querySelectorAll<HTMLElement>(".formPanel__inner")).filter(
    (panel) =>
      Array.from(panel.querySelectorAll("h2")).some(
        (title) => title.innerText.trim() === "パスキーでログインする",
      ),
  );
  const buttons = Array.from(panels[0]?.querySelectorAll("button") ?? []).filter(
    (button) => button.innerText.trim() === "ログイン",
  );
  const button = buttons[0];
  if (panels.length !== 1 || buttons.length !== 1 || !button || button.disabled) return false;
  button.click();
  return true;
}

/** Checks the passkey form of one phase; `submit` then presses its button. */
export function passkeyForm(phase: "empty" | "filled" | "submit"): boolean {
  if (location.origin !== "https://jallogin.jal.co.jp" || location.pathname !== "/contents/login")
    return false;
  const fields = document.querySelectorAll("input");
  const field = fields[0];
  if (
    fields.length !== 1 ||
    !field ||
    field.id !== "LB_input-jmbnumber" ||
    field.name !== "id" ||
    field.type !== "text" ||
    field.disabled ||
    field.readOnly ||
    !field.getClientRects().length ||
    !field.form ||
    Boolean(field.value) !== (phase !== "empty")
  )
    return false;
  const buttons = Array.from(field.form.querySelectorAll("button"));
  const button = buttons[0];
  if (
    buttons.length !== 1 ||
    !button ||
    button.type !== "button" ||
    button.disabled ||
    button.innerText.trim() !== "ログイン"
  )
    return false;
  if (phase === "submit") button.click();
  return true;
}

/** The balance and the expiry block, or null when either is not there once.
 * The member number, the activity and the lifetime figures stay in the page. */
export function readDetail(): unknown {
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
  const balances = Array.from(document.querySelectorAll("dl.balancemile")).filter(
    (list) => text(list.querySelector("dt em")) === "現在の有効マイル残高",
  );
  const terms = document.querySelectorAll("table.termmile");
  const forms = document.querySelectorAll<HTMLFormElement>('form[name="mlgDetails"]');
  const [balance] = balances;
  const [term] = terms;
  const [form] = forms;
  if (balances.length !== 1 || terms.length !== 1 || forms.length !== 1) return null;
  if (!balance || !term || !form || !balance.getClientRects().length) return null;
  const label = text(balance.querySelector("dt em"));
  const values = (name: string) =>
    Array.from(form.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)).map((input) =>
      input.value.trim(),
    );
  const quantities = values("expMlg");
  const days = values("expMlgDate");
  if (quantities.length !== days.length) return null;
  return {
    page: location.origin + location.pathname,
    title: document.title.trim(),
    balance: [
      label,
      text(balance.querySelector("dt")).replace(label, "").trim(),
      text(balance.querySelector("dd")).replace(/\s+/gu, ""),
    ],
    expiry: {
      lines: Array.from(term.querySelectorAll("tbody tr")).map(text),
      buckets: days.map((day, index) => [day, quantities[index]]),
    },
  };
}
