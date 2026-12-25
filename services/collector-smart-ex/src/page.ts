// Functions executed in the provider's pages. Each is self contained: no
// import or Worker closure may be referenced, even after bundling. The three
// readers return the labelled cells of their page and nothing else.

/** Checks the sign-in form of one phase; `submit` then presses its button. */
export function loginForm(
  phase: "empty" | "identified" | "filled" | "submit",
): "ready" | "challenge" | "unsupported" {
  const origin = "https://shinkansen2.jr-central.co.jp";
  // A challenge can load after the form did, so every phase looks again.
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  const ids = document.querySelectorAll('input[name="01"]');
  const passwords = document.querySelectorAll('input[name="02"]');
  const id = ids[0],
    password = passwords[0];
  if (
    location.href !== origin + "/RSV_P/smart_index.htm" ||
    ids.length !== 1 ||
    passwords.length !== 1 ||
    !(id instanceof HTMLInputElement) ||
    !(password instanceof HTMLInputElement) ||
    id.type !== "tel" ||
    password.type !== "password" ||
    id.readOnly ||
    password.readOnly ||
    id.disabled ||
    password.disabled ||
    !id.getClientRects().length ||
    !password.getClientRects().length ||
    !id.form ||
    password.form !== id.form ||
    id.form.name !== "main" ||
    id.form.method.toLowerCase() !== "post" ||
    id.form.target ||
    id.form.action !== origin + "/RSV_P/ClientService" ||
    Boolean(id.value) !== (phase !== "empty") ||
    Boolean(password.value) !== (phase === "filled" || phase === "submit")
  )
    return "unsupported";
  // The registration button beside it is a `button`, not an `input`.
  const buttons = Array.from(
    id.form.querySelectorAll<HTMLInputElement>('input[type="submit"]'),
  ).filter((element) => element.getClientRects().length && element.value === "ログイン");
  const button = buttons[0];
  if (
    buttons.length !== 1 ||
    !button ||
    button.disabled ||
    !/^(?:javascript:)?cfEXPY_doAction\('RSWP100AIDP008'\);return false;$/iu.test(
      button.getAttribute("onclick") ?? "",
    )
  )
    return "unsupported";
  if (phase === "submit") button.click();
  return "ready";
}

/** What an unconfirmed sign-in page says, for the trace, which redacts it: the
 * title and the first visible line that reads as a refusal. Only the login form
 * itself is read that far. Any other page can name the member or a trip, so of
 * it only the matching word is returned. Never input contents. */
export function loginNotice(): { title?: string; notice?: string } {
  const refusal =
    /誤り|違い|正しく|一致し|ロックされ|制限され|できません(?!か)|エラー|メンテナンス|Access Denied/u;
  const notice = document.body.innerText
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length <= 200 && refusal.test(line));
  const form = document.querySelector('form[name="main"]');
  if (
    !form?.querySelector('input[name="01"][type="tel"]') ||
    !form.querySelector('input[name="02"][type="password"]')
  ) {
    const word = notice && refusal.exec(notice)?.[0];
    return word ? { notice: word } : {};
  }
  return { title: document.title, ...(notice ? { notice } : {}) };
}

/** What the sign-in led to, or `false` while the page still loads. */
export function arrival(): "menu" | "login" | "challenge" | false {
  // The page's own click handlers do nothing before the load ends.
  if (document.readyState !== "complete") return false;
  if (
    Array.from(
      document.querySelectorAll(
        'iframe[title*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com"], input[autocomplete="one-time-code"]',
      ),
    ).some((element) => element.getClientRects().length)
  )
    return "challenge";
  // The form again: the ID or the password was not accepted.
  if (document.querySelector('input[name="02"][type="password"]')?.getClientRects().length)
    return "login";
  const links = document.querySelectorAll('a[name="b-20"]');
  const link = links[0];
  if (
    location.origin === "https://shinkansen2.jr-central.co.jp" &&
    location.pathname.startsWith("/RSV_P/") &&
    links.length === 1 &&
    link instanceof HTMLElement &&
    link.getClientRects().length &&
    link.innerText.includes("EX旅先予約") &&
    // Exactly the action that opens the travel site. Booking has others.
    link
      .getAttribute("onclick")
      ?.match(/RSWP\d+AID\w+/gu)
      ?.join() === "RSWP120AIDP044"
  )
    return "menu";
  return /認証コード|認証番号|ワンタイムパスワード|セキュリティコード|本人確認/u.test(
    document.body.innerText,
  )
    ? "challenge"
    : false;
}

/** The new tab has finished its hops to the travel site. A page that is still
 * loading can be a hop that has yet to set the session. */
export function travelSite(): boolean {
  return (
    document.readyState === "complete" &&
    (location.origin === "https://ec.travel.jr-central.co.jp" ||
      location.origin === "https://ec2.travel.jr-central.co.jp")
  );
}

/** The balance page, or null when it is not the observed one. */
export function readBalance(): unknown {
  const text = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
  /** The digits and the unit of one amount, each in a `span` of its own. */
  const amount = (holder: Element | null | undefined) => {
    const spans = Array.from(holder?.querySelectorAll("span") ?? []).filter(
      (span) => !span.querySelector("span"),
    );
    return spans.length === 2 ? { amount: text(spans[0]), unit: text(spans[1]) } : null;
  };
  const one = (root: Document | Element, selector: string) => {
    const found = root.querySelectorAll(selector);
    return found.length === 1 ? found[0]! : null;
  };
  const total = amount(one(document, "#riyoPsblPnt"));
  const lists = document.querySelectorAll("ul.c-point-balance");
  if (!total || lists.length !== 1) return null;
  const categories = Array.from(lists[0]!.querySelectorAll("li.c-point-balance_item"), (item) => {
    const details = item.querySelectorAll("li.c-point-balance_detail_item");
    const own = Array.from(item.querySelectorAll(".c-text-point")).filter(
      (element) => !element.closest("li.c-point-balance_detail_item"),
    );
    const subtotal = own.length === 1 ? amount(own[0]) : null;
    // The title also holds the part's amount.
    const label = one(item, '.c-point-balance_title > [class*="c-label-point"]');
    const rows = Array.from(details, (detail) => {
      const part = amount(one(detail, ".c-text-point"));
      return (
        part && {
          label: text(one(detail, ".c-point-balance_expire_title")),
          through: text(one(detail, ".c-point-balance_expire_date")),
          ...part,
        }
      );
    });
    return (
      label &&
      subtotal &&
      !rows.includes(null) && {
        label: text(label),
        ...subtotal,
        rows,
      }
    );
  });
  if (!categories.length || categories.some((category) => !category)) return null;
  return { label: text(one(document, "#crntRiyoPsblPntLbl")), ...total, categories };
}

/** One month of the history, or null when the page is not the observed one. */
export function readHistory(month: string): unknown {
  /** The lines of a cell: a `br` and a line break of the markup are the same. */
  const lines = (element: Element | null | undefined): string => {
    if (!element) return "";
    const copy = element.cloneNode(true) as Element;
    for (const br of copy.querySelectorAll("br")) br.replaceWith("\n");
    return (copy.textContent ?? "")
      .split("\n")
      .map((line) => line.replace(/\s+/gu, " ").trim())
      .filter((line) => line !== "")
      .join("\n");
  };
  const flat = (element: Element | null | undefined) => lines(element).replace(/\s+/gu, "");
  const one = (root: Document | Element, selector: string) => {
    const found = root.querySelectorAll(selector);
    return found.length === 1 ? found[0]! : null;
  };
  const select = one(document, 'select[name="select4"]');
  // The month list stands beside the sentence, in the same block.
  const label = one(document, "#pntHstLbl > span");
  if (
    !(select instanceof HTMLSelectElement) ||
    !label ||
    select.value !== month.replace("-", "") ||
    select.selectedOptions.length !== 1
  )
    return null;
  const cells = {
    // The day is written once for each of the two layouts.
    reflectedDate: ".c-point-history_date.pc",
    action: ".c-point-history_type",
    category: ".c-point-history_category",
    amount: ".c-point-history_point",
    reason: ".c-point-history_desc",
  };
  const items = Array.from(document.querySelectorAll("li.c-point-history_body_item"));
  if (items.some((item) => Object.values(cells).some((selector) => !one(item, selector))))
    return null;
  // A cell without text is stored as it is. The parser decides what it means.
  const rows = items.map((item) => ({
    reflectedDate: flat(one(item, cells.reflectedDate)),
    action: flat(one(item, cells.action)),
    category: flat(one(item, cells.category)),
    amount: flat(one(item, cells.amount)),
    reason: lines(one(item, cells.reason)),
  }));
  return {
    month: flat(select.selectedOptions[0]),
    rows,
    pagerItems: document.querySelectorAll("ul.c-pager li.c-pager_item").length,
    emptyMessage: rows.length ? null : lines(label),
  };
}

/** Presses the one element of `selector`, if its action is exactly `action`.
 * Every control of the reservation site posts the same form with its own code. */
export function pressAction({ selector, action }: { selector: string; action: string }): boolean {
  const found = document.querySelectorAll(selector);
  const element = found[0];
  if (
    found.length !== 1 ||
    !(element instanceof HTMLElement) ||
    element
      .getAttribute("onclick")
      ?.match(/RSWP\d+AID\w+/gu)
      ?.join() !== action
  )
    return false;
  element.click();
  return true;
}

/** Selects every day the usage history offers, which its heading names. The
 * page itself opens with about one month. */
export function selectUsageRange(): boolean {
  const one = (selector: string) => {
    const found = document.querySelectorAll(selector);
    return found.length === 1 ? found[0]! : null;
  };
  const offered =
    /（\s*(\d{4})年(\d{1,2})月(\d{1,2})日\s*〜\s*(\d{4})年(\d{1,2})月(\d{1,2})日\s*）/u.exec(
      one("h2.f22_h2_rcpt")?.textContent ?? "",
    );
  if (!offered || one('input[name="_PageID"]')?.getAttribute("value") !== "RSWP360P102")
    return false;
  const part = (index: number) => offered[index]!.padStart(2, "0");
  return [
    ["sel-1", part(1) + part(2)],
    ["sel-2", part(3)],
    ["sel-3", part(4) + part(5)],
    ["sel-4", part(6)],
  ].every(([name, value]) => {
    const select = one(`select[name="${name}"]`);
    if (!(select instanceof HTMLSelectElement)) return false;
    select.value = value!;
    // A value the list does not offer leaves it without a selection.
    return select.value === value;
  });
}

/** Every item of the searched range, or null when the page is not the observed
 * one. The controls that issue a receipt or open a detail are never read. */
export function readUsage(): unknown {
  const flat = (element: Element | null | undefined) =>
    (element?.textContent ?? "").replace(/\s+/gu, "");
  const one = (root: Document | Element, selector: string) => {
    const found = root.querySelectorAll(selector);
    return found.length === 1 ? found[0]! : null;
  };
  const offered = one(document, "h2.f22_h2_rcpt");
  const summary = one(document, ".main-contents-wrap div.stat")?.querySelectorAll("p");
  const empty = document.querySelectorAll(".main-contents-wrap div.stat2");
  if (
    one(document, 'input[name="_PageID"]')?.getAttribute("value") !== "RSWP360P102" ||
    !offered ||
    summary?.length !== 2 ||
    empty.length > 1
  )
    return null;
  const cells = {
    billedOn: "table.date td.c",
    kind: "table.genre td.c",
    rideOn: "table.ride td.c",
    amount: "table:not([class]) td.c",
  };
  const reservations: { number: string; rows: object[] }[] = [];
  const articles = document.querySelectorAll(".main-contents-wrap article");
  for (const article of articles) {
    // Older items of a reservation are folded, so their text is read unseen.
    const item = one(article, ".rcpt_each");
    if (!item || Object.values(cells).some((selector) => !one(item, selector))) return null;
    // Only the first item of a reservation has the heading with its number.
    const heading = one(article, "h3.f22_h3_rcpt_num");
    if (heading) {
      const copy = heading.cloneNode(true) as Element;
      for (const ordinal of copy.querySelectorAll("span.number")) ordinal.remove();
      reservations.push({ number: flat(copy), rows: [] });
    }
    if (!reservations.length) return null;
    reservations.at(-1)!.rows.push({
      billedOn: flat(one(item, cells.billedOn)),
      kind: flat(one(item, cells.kind)),
      rideOn: flat(one(item, cells.rideOn)),
      amount: flat(one(item, cells.amount)),
    });
  }
  // An item outside an article would be lost.
  if (document.querySelectorAll(".rcpt_each").length !== articles.length) return null;
  return {
    offered: flat(offered),
    range: flat(summary[0]),
    count: flat(summary[1]),
    emptyMessage: empty.length ? flat(empty[0]) : null,
    reservations,
  };
}
