// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling. Only
// `readDetail` and `readActivity` return page text: the first of the balance
// and expiry blocks, the second of the balance and the activity table.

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

/** The balance, or null when it is not there once, with the text of whatever
 * expiry block there is. That text is cut to the reader's limits, so an
 * unfamiliar block never costs the balance. The member number and the lifetime
 * figures stay in the page. */
export function readDetail(): unknown {
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
  const balances = Array.from(document.querySelectorAll("dl.balancemile")).filter(
    (list) => text(list.querySelector("dt em")) === "現在の有効マイル残高",
  );
  const [balance] = balances;
  if (balances.length !== 1 || !balance?.getClientRects().length) return null;
  const label = text(balance.querySelector("dt em"));
  const values = (name: string) =>
    Array.from(
      document.querySelectorAll<HTMLInputElement>(`form[name="mlgDetails"] input[name="${name}"]`),
    ).map((input) => input.value.trim().slice(0, 20));
  const amounts = values("expMlg");
  const days = values("expMlgDate");
  return {
    page: location.origin + location.pathname,
    title: document.title.trim(),
    balance: [
      label,
      text(balance.querySelector("dt")).replace(label, "").trim(),
      text(balance.querySelector("dd")).replace(/\s+/gu, ""),
    ],
    expiry: {
      lines: Array.from(document.querySelectorAll("table.termmile tbody tr"))
        .slice(0, 60)
        .map((row) => text(row).slice(0, 200)),
      buckets: Array.from({ length: Math.min(60, Math.max(days.length, amounts.length)) }).map(
        (_, index) => [days[index] ?? "", amounts[index] ?? ""],
      ),
    },
  };
}

/** Chooses to see the whole period at once, as a member does with the select
 * above the table. The page then sends its form and comes back. */
export function chooseWholePeriod(): boolean {
  const selects = document.querySelectorAll("select");
  const select = Array.from(selects).find((element) => element.name === "strAcuSrchTrm");
  const form = select?.form;
  if (
    !select ||
    select.disabled ||
    !form ||
    form.method !== "post" ||
    new URL(form.action).href !== "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do"
  )
    return false;
  const choices = Array.from(select.options).filter(
    (option) => option.text.trim() === "まとめて表示",
  );
  if (choices.length !== 1 || !/^\d{8}-\d{8}$/u.test(choices[0]!.value)) return false;
  select.value = choices[0]!.value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

/** The activity table with the balance it must end at, or null when the table is
 * not there once. A row of another form is refused by whoever reads it. */
export function readActivity(): unknown {
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
  const tables = document.querySelectorAll<HTMLTableElement>("table.mileTable");
  const [table] = tables;
  const balance = Array.from(document.querySelectorAll("dl.balancemile")).find(
    (list) => text(list.querySelector("dt em")) === "現在の有効マイル残高",
  );
  if (tables.length !== 1 || !table?.tHead || table.tBodies.length !== 1 || !balance) return null;
  return {
    page: location.origin + location.pathname,
    title: document.title.trim(),
    headings: Array.from(table.tHead.querySelectorAll("th, td")).map((cell) =>
      text(cell).replace(/\s/gu, ""),
    ),
    balance: [
      text(balance.querySelector("dt")).replace("現在の有効マイル残高", "").trim(),
      text(balance.querySelector("dd")).replace(/\s/gu, ""),
    ],
    rows: Array.from(table.tBodies[0]!.rows)
      .slice(0, 2000)
      .map((row) => Array.from(row.cells).map((cell) => text(cell).slice(0, 200))),
  };
}
