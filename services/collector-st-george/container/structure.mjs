// The structure of the pages a run already reads, for observing routes nobody
// has implemented yet (#1246, #1254, #1244): which forms, links, tables and
// field labels a page has, by the names its markup gives them. It makes no
// request and changes nothing on the page. Never a value a person or the bank
// put there: no input value, no visible text. Text is only matched against the
// fixed WORDS below, and names are filtered again outside the page.
const MAX_ITEMS = 200;
const ITEMS_PER_LINE = 20;

// Serialized into the page by Playwright: no closures, network or bank code.
export function describePage() {
  const visible = (node) => node.getClientRects().length > 0;
  const attribute = (node, name) => (node.getAttribute(name) ?? "").slice(0, 200);
  const text = (node) => (node.textContent ?? "").slice(0, 400);
  const target = (raw) => {
    try {
      const url = new URL(raw, location.href);
      return url.origin === location.origin
        ? { path: url.pathname.slice(0, 200), query: [...url.searchParams.keys()].slice(0, 16) }
        : { path: "", query: [] };
    } catch {
      return { path: "", query: [] };
    }
  };
  // `javascript:open('x.action?index=0')` names its function and its route.
  const script = (raw) => {
    const call = /^(?:javascript:)?\s*(?:return\s+)?([A-Za-z_$][\w$.]*)\s*\(/u.exec(raw);
    const route = /[\w/.-]+\.(?:action|html|do)(?:\?[^'"\s)]*)?/u.exec(raw);
    return { call: call?.[1] ?? "", ...(route ? target(route[0]) : { path: "", query: [] }) };
  };
  const container = (node) => node.parentElement?.closest("[id]")?.id ?? "";
  const list = (selector, describe) =>
    [...document.querySelectorAll(selector)].slice(0, 400).map(describe);
  return {
    forms: list("form", (form) => ({
      id: attribute(form, "id"),
      method: form.method,
      ...target(attribute(form, "action") || location.href),
      controls: [...form.elements].slice(0, 60).map((control) => ({
        id: attribute(control, "id"),
        name: attribute(control, "name"),
        type: control.type ?? "",
        shown: visible(control),
        options:
          control instanceof HTMLSelectElement
            ? [...control.options].slice(0, 30).map((option) => option.value.slice(0, 40))
            : control instanceof HTMLInputElement && control.type === "radio"
              ? [control.value.slice(0, 40)]
              : [],
      })),
    })),
    links: list("a[href],a[onclick],button,[role=tab]", (link) => {
      const href = attribute(link, "href");
      const handler = attribute(link, "onclick");
      const scripted = script(/^javascript:/iu.test(href) ? href : handler);
      return {
        id: attribute(link, "id"),
        in: container(link),
        shown: visible(link),
        fragment: href.startsWith("#") ? href.slice(1) : "",
        ...(href && !/^(?:javascript:|#)/iu.test(href)
          ? { call: scripted.call, ...target(href) }
          : scripted),
        words: text(link),
      };
    }),
    tables: list("table", (table) => ({
      id: attribute(table, "id"),
      in: container(table),
      shown: visible(table),
      rows: table.querySelectorAll("tbody > tr").length,
      headers: [...table.querySelectorAll("thead th")].slice(0, 20).map(text),
    })),
    fields: list("dt", (label) => ({
      name: attribute(label, "class"),
      in: container(label),
      shown: visible(label),
      words: text(label),
    })),
  };
}

const WORDS = [
  "account",
  "available",
  "balance",
  "bsb",
  "category",
  "close",
  "credit",
  "csv",
  "current",
  "date",
  "days",
  "debit",
  "deposit",
  "description",
  "details",
  "download",
  "estatement",
  "export",
  "filter",
  "history",
  "interest",
  "last",
  "listing",
  "loan",
  "maturity",
  "more",
  "next",
  "open",
  "page",
  "pdf",
  "pending",
  "previous",
  "principal",
  "proof",
  "range",
  "rate",
  "report",
  "search",
  "show",
  "statement",
  "term",
  "transaction",
  "view",
  "year",
];
/** The fixed words a text contains, never the text. */
function wordsOf(value) {
  const words = new Set(
    (typeof value === "string" ? value : "")
      .toLowerCase()
      .split(/[^a-z]+/u)
      .flatMap((word) => [word, word.replace(/s$/u, "")]),
  );
  return WORDS.filter((word) => words.has(word));
}
/** A name from the page's markup; one that could hold a number or a token is dropped. */
function nameOf(value) {
  if (typeof value !== "string" || value === "") return undefined;
  const name = value.trim();
  if (!/^[A-Za-z_$/][\w$.:[\]/-]{0,79}$/u.test(name)) return "other";
  // Three digits in a row could be part of an account number, and a mix of
  // letters and digits this long could be a token.
  if (/\d{3}/u.test(name) || (name.match(/\d/gu)?.length ?? 0) > 3) return "other";
  return name;
}
function optionOf(value) {
  if (/^(?:\d{1,2}|100|200|250|500)$/u.test(value)) return value;
  return nameOf(value) ?? "";
}
/** A class attribute's names, each filtered on its own. */
const classesOf = (value) => namesOf(typeof value === "string" ? value.trim().split(/\s+/u) : []);
const namesOf = (values) => (Array.isArray(values) ? values.map((v) => nameOf(v) ?? "") : []);
/** Drops empty fields, so a line shows only what the page has. */
const compact = (item) =>
  Object.fromEntries(
    Object.entries(item).filter(
      ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
    ),
  );
const placeOf = (item) => ({
  id: nameOf(item.id),
  in: nameOf(item.in),
  shown: item.shown === true,
});
const routeOf = (item) => ({ path: nameOf(item.path), query: namesOf(item.query) });

const PARTS = {
  forms: (form) =>
    compact({
      id: nameOf(form.id),
      method: form.method === "post" ? "post" : "get",
      ...routeOf(form),
      controls: (form.controls ?? []).map((control) =>
        compact({
          id: nameOf(control.id),
          name: nameOf(control.name),
          type: nameOf(control.type),
          shown: control.shown === true,
          options: (control.options ?? []).map((value) => optionOf(String(value))),
        }),
      ),
    }),
  links: (link) =>
    compact({
      ...placeOf(link),
      fragment: nameOf(link.fragment),
      call: nameOf(link.call),
      ...routeOf(link),
      words: wordsOf(link.words),
    }),
  tables: (table) =>
    compact({
      ...placeOf(table),
      rows: Number.isSafeInteger(table.rows) ? table.rows : undefined,
      headers: (table.headers ?? []).map((header) => wordsOf(header).join(" ") || "other"),
    }),
  fields: (field) =>
    compact({
      ...placeOf(field),
      classes: classesOf(field.name).filter(Boolean),
      words: wordsOf(field.words),
    }),
};

/**
 * `collector-trace` lines (ADR 0135), one per part and 20 items: the page's
 * structure with every name filtered. `ordinal` is the account's place in the
 * portfolio.
 */
export function structureLines(raw, { runId, page, ordinal }) {
  const run = /^[0-9a-f-]{36}$/iu.test(runId) ? runId : "unknown";
  const lines = [];
  for (const [part, describe] of Object.entries(PARTS)) {
    const seen = new Set();
    const items = [];
    for (const value of Array.isArray(raw?.[part]) ? raw[part] : []) {
      const item = describe(value);
      const key = JSON.stringify(item);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    for (let from = 0; from < Math.min(items.length, MAX_ITEMS); from += ITEMS_PER_LINE)
      lines.push(
        JSON.stringify({
          event: "collector-trace",
          source: "st-george",
          runId: run,
          kind: "structure",
          page,
          ...(ordinal === undefined ? {} : { ordinal }),
          part,
          total: items.length,
          from,
          items: items.slice(from, Math.min(from + ITEMS_PER_LINE, MAX_ITEMS)),
        }),
      );
  }
  return lines;
}

/** Reads and writes a page's structure; a failure or a slow page changes no result. */
export async function observeStructure(page, context, emit = (line) => console.log(line)) {
  let timer;
  try {
    const raw = await Promise.race([
      page.evaluate(describePage),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2_000);
      }),
    ]);
    for (const line of structureLines(raw, context)) emit(line);
  } catch {
    /* An observation never replaces the collection's result. */
  } finally {
    clearTimeout(timer);
  }
}
