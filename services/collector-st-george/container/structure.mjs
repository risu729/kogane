// The structure of the pages a run already opened, for finding routes nobody
// has implemented yet (#1246, #1254, #1244): which forms, links, tables, account
// cards and field labels a page has, by the names its markup gives them. It
// makes no request and changes nothing on the page. Visible text and control
// values are never written: they are only matched against the fixed WORDS, page
// sizes and digit patterns below. A history row is only its cells' kinds. Every
// name is filtered again outside the page.
const READ_TIMEOUT_MS = 1_000;
// Workers Logs cuts a container's line at 4,096 characters, and the parts are no
// longer JSON (seen 2026-12-25). The rest of the line takes under 400.
const MAX_LINE_LENGTH = 3_600;
const MAX_LINES_PER_READ = 80;

// Serialized into the page by Playwright: no closures, network or bank code.
export function describePage() {
  const all = (root, selector, limit) => [...root.querySelectorAll(selector)].slice(0, limit);
  const visible = (node) => node.getClientRects().length > 0;
  // Over-long values are dropped whole: a cut value could hide what makes the
  // filter outside the page refuse it.
  const bounded = (value) =>
    typeof value === "string" && value.length <= 2000 ? value.trim() : "";
  const attribute = (node, name) => bounded(node.getAttribute(name));
  const text = (node) => (node.textContent ?? "").slice(0, 400);
  const target = (raw) => {
    try {
      const url = new URL(raw, location.href);
      if (!/^https?:$/u.test(url.protocol)) return [];
      return [
        {
          host: url.origin === location.origin ? "" : url.hostname,
          path: bounded(url.pathname),
          query: [...url.searchParams.keys()].slice(0, 16),
        },
      ];
    } catch {
      return [];
    }
  };
  // `open('x.action?index=0')` names its function and the quoted route.
  const script = (raw) => ({
    call: /^(?:javascript:)?\s*(?:return\s+)?([A-Za-z_$][\w$.]*)\s*\(/iu.exec(raw)?.[1] ?? "",
    routes: [...raw.matchAll(/['"]((?:[\w/-]+\.(?:action|html|jsp|do)\b|\/ibank\/)[^'"\s)]*)/gu)]
      .slice(0, 3)
      .flatMap((match) => target(match[1])),
  });
  const container = (node) => {
    const parent = node.parentElement?.closest("[id]");
    return parent ? attribute(parent, "id") : "";
  };
  const control = (node) => ({
    id: attribute(node, "id"),
    name: attribute(node, "name"),
    type: attribute(node, "type") || node.tagName.toLowerCase(),
    shown: visible(node),
    maxLength: Number(node.getAttribute("maxlength")),
    placeholder: attribute(node, "placeholder"),
    words: [...(node.labels ?? [])].slice(0, 3).map(text).join(" "),
    options:
      node.tagName === "SELECT"
        ? all(node, "option", 100).map((option) => [attribute(option, "value"), text(option)])
        : node.getAttribute("type") === "radio"
          ? [[attribute(node, "value"), ""]]
          : [],
  });
  const label = (node) => ({ classes: attribute(node, "class"), words: text(node) });
  const cards = all(document, "#acctSummaryList > li", 20);
  // One link per transaction row would crowd out the page's own links.
  const inHistory = (node) => node.closest("table[id='txnHistoryTable'] tbody") !== null;
  // Only a button's value is its label; another control's value is not read.
  const buttons = "input[type=submit],input[type=button],input[type=image]";
  const controls = "input:not([type=submit]):not([type=button]):not([type=image]),select,textarea";
  // What a cell holds, never the cell: enough to write a strict row reader.
  const kindOf = (cell) => {
    const value = text(cell).replace(/\s+/gu, " ").trim();
    if (value === "") return "empty";
    if (/^\d{1,2}\/\d{1,2}\/\d{4}$/u.test(value)) return "date";
    if (/^\d{1,2} [A-Za-z]{3,9} \d{4}$/u.test(value)) return "date-words";
    if (/^[-+(]?\$?[\d,]+\.\d{2}\)?(?: ?[CD]R)?$/iu.test(value))
      return /^[-(]/u.test(value) ? "money-minus" : /[a-z]$/iu.test(value) ? "money-sign" : "money";
    if (/^(?:opening|closing) balance$/iu.test(value)) return value.toLowerCase().split(" ")[0];
    return /\binterest\b/iu.test(value) ? "interest" : "text";
  };
  const shapesOf = (rows) => {
    const counts = {};
    for (const row of rows) {
      const shape = [...row.children]
        .slice(0, 12)
        .map((cell) => kindOf(cell) + (cell.colSpan > 1 ? "-wide" : ""))
        .join(" ");
      counts[shape] = (counts[shape] ?? 0) + 1;
    }
    return Object.entries(counts);
  };
  // How far back the rows go, in whole years: the site's own limit, not a date.
  const yearsBack = (rows) => {
    const times = rows.flatMap((row) => {
      const [, d, m, y] =
        /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u.exec(text(row.cells[0] ?? row).trim()) ?? [];
      return y ? [Date.UTC(Number(y), Number(m) - 1, Number(d))] : [];
    });
    return times.length ? Math.floor((Date.now() - Math.min(...times)) / 31_557_600_000) : -1;
  };
  // `last 7 years`, `up to 500 transactions`: the limits a page
  // states about itself, not a number a customer or a payment brought there.
  const limits = () => {
    const found = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && found.length < 40; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (
        !parent ||
        parent.closest("table,script,style,option,textarea,a,h1,h2,h3,dl,#acctSummaryList") ||
        !visible(parent)
      )
        continue;
      const value = node.data.slice(0, 1000).replace(/\s+/gu, " ");
      for (const [, count, unit] of value.matchAll(
        /\b(?:last|past|previous|up to|within|most recent|first|maximum(?: of)?|more than) (\d{1,3}) (day|month|year|transaction|statement|result)s?\b/giu,
      ))
        found.push(count + " " + unit);
      // That a list is cut into pages, without its numbers.
      if (/\d to \d+ of \d/iu.test(value)) found.push("paged");
    }
    return found;
  };
  return {
    forms: all(document, "form", 40).map((form) => ({
      id: attribute(form, "id"),
      method: attribute(form, "method").toLowerCase(),
      routes: target(attribute(form, "action") || location.href),
      controls: [...HTMLFormElement.prototype.querySelectorAll.call(form, controls)]
        .sort((a, b) => Number(visible(b)) - Number(visible(a)))
        .slice(0, 60)
        .map(control),
    })),
    controls: all(document, controls, 400)
      .filter((node) => node.closest("form") === null)
      .slice(0, 60)
      .map((node) => ({ in: container(node), ...control(node) })),
    links: all(document, "a,button,[role=tab],[data-href],[data-url],[onclick]," + buttons, 5000)
      .filter((node) => !inHistory(node))
      .map((node) => {
        const href = attribute(node, "href");
        const scripts = [/^javascript:/iu.test(href) ? href : "", attribute(node, "onclick")].map(
          script,
        );
        return {
          id: attribute(node, "id"),
          in: container(node),
          card: cards.findIndex((card) => card.contains(node)),
          shown: visible(node),
          fragment: href.startsWith("#") ? href.slice(1) : "",
          calls: scripts.map(({ call }) => call),
          routes: [
            ...(href && !/^(?:javascript:|#)/iu.test(href) ? target(href) : []),
            ...["data-href", "data-url"].flatMap((name) =>
              attribute(node, name) ? target(attribute(node, name)) : [],
            ),
            ...scripts.flatMap(({ routes }) => routes),
          ],
          words: text(node) + " " + (node.matches(buttons) ? attribute(node, "value") : ""),
        };
      }),
    tables: all(document, "table", 100).map((table) => ({
      id: attribute(table, "id"),
      in: container(table),
      shown: visible(table),
      rows: table.querySelectorAll("tbody > tr").length,
      shapes: shapesOf(all(table, "tbody > tr", 1000)),
      yearsBack: yearsBack(all(table, "tbody > tr", 1000)),
      headers: all(table, "thead th", 20).map(text),
    })),
    cards: cards.map((card) => ({
      classes: attribute(card, "class"),
      shown: visible(card),
      labels: all(card, "dt", 30).map(label),
    })),
    labels: all(document, "#accountDetailWrap dt", 100).map(label),
    limits: limits(),
  };
}

const WORDS = new Set(
  (
    "account all amount available balance bsb category close credit csv current custom date day debit " +
    "deposit description detail document download estatement export filter fixed from history " +
    "interest last listing loan maturity month more next number open page pdf pending previous " +
    "principal proof range rate report search select show start statement term to transaction " +
    "type view year"
  ).split(" "),
);
/** The fixed words a text contains, in the order of WORDS; never the text. */
function wordsOf(value) {
  const found = new Set(
    String(value ?? "")
      .toLowerCase()
      .split(/[^a-z]+/u)
      .flatMap((word) => [word, word.replace(/s$/u, "")]),
  );
  return [...WORDS].filter((word) => found.has(word));
}
/**
 * A name from the page's markup, its digits written as `#`. What could be an
 * account number (over three digits) or a token (11 characters or more that change
 * case or meet digits every few characters) is `other`.
 */
function nameOf(value) {
  if (typeof value !== "string" || value === "") return undefined;
  if (!/^[A-Za-z_$/][\w$.:[\]/-]{0,79}$/u.test(value)) return "other";
  if ((value.match(/\d/gu)?.length ?? 0) > 3) return "other";
  for (const part of value.split(/[/.:[\]]/u)) {
    const runs = part.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/gu) ?? [];
    if (part.length >= 11 && part.length / Math.max(1, runs.length) < 3) return "other";
  }
  return value.replace(/\d+/gu, "#");
}
/** A page size, a pattern of digits and separators, or the fixed words; never another value. */
function optionOf(value) {
  const trimmed = String(value ?? "").trim();
  if (/^(?:25|50|100|200|250|500)$/u.test(trimmed)) return trimmed;
  if (/^[\d/.-]{1,24}$/u.test(trimmed)) return trimmed.replace(/\d+/gu, "#");
  return wordsOf(trimmed).join(" ") || "other";
}
/** An option by its value and, when its text has a fixed word, those words. */
const choiceOf = ([value, text]) =>
  unique([optionOf(value || text), wordsOf(text).join(" ")].filter(Boolean)).join(" | ");
/** A date input's hint, such as `dd/mm/yyyy`. */
const hintOf = (value) => (/^[dmy]{1,4}(?:[/.-][dmy]{1,4}){2}$/iu.test(value) ? value : undefined);
const unique = (values) => [...new Set(values)];
const classesOf = (value) =>
  unique(
    String(value ?? "")
      .split(/\s+/u)
      .map(nameOf)
      .filter(Boolean),
  );
const labelOf = (label) =>
  compact({ classes: classesOf(label.classes), words: wordsOf(label.words) });
function routeOf(route) {
  const host = route.host;
  // Another company's address says nothing about the bank's routes.
  if (host && !/^(?:[a-z-]+\.)*(?:stgeorge|westpac)\.com\.au$/u.test(host))
    return { host: "other" };
  return compact({
    host: host || undefined,
    // A path parameter (`;jsessionid=…`) is not part of the route.
    path: nameOf(String(route.path ?? "").split(";")[0]),
    query: unique((route.query ?? []).map((key) => nameOf(key) ?? "other")),
  });
}
const controlOf = (control) =>
  compact({
    in: nameOf(control.in),
    id: nameOf(control.id),
    name: nameOf(control.name),
    type: nameOf(control.type),
    shown: control.shown === true,
    maxLength:
      Number.isSafeInteger(control.maxLength) && control.maxLength > 0 && control.maxLength <= 500
        ? control.maxLength
        : undefined,
    hint: hintOf(String(control.placeholder ?? "")),
    words: wordsOf(control.words),
    options: unique((control.options ?? []).map(choiceOf)),
  });
/** Drops empty fields, so a line shows only what the page has. */
function compact(item) {
  return Object.fromEntries(
    Object.entries(item).filter(
      ([, value]) => value !== undefined && !(Array.isArray(value) && value.length === 0),
    ),
  );
}

const KIND =
  "(?:empty|date|date-words|money|money-minus|money-sign|opening|closing|interest|text)(?:-wide)?";
const SHAPE = new RegExp(`^${KIND}(?: ${KIND}){0,11}$`, "u");
/** `date text money: 12`; a row that is not only cell kinds is `other`. */
const shapeOf = ([shape, count]) =>
  `${SHAPE.test(shape) ? shape : "other"}: ${Number.isSafeInteger(count) ? count : 0}`;
/** A period or count a bank states as a limit; any other number is `other`. */
const LIMIT_COUNTS = new Set(
  [1, 2, 3, 6, 7, 12, 13, 14, 18, 24, 25, 30, 50, 60, 90, 100, 120, 180, 200, 250, 365, 500].map(
    String,
  ),
);
function limitOf(value) {
  const stated = String(value ?? "").toLowerCase();
  const [, count] =
    /^(\d{1,3}) (?:day|month|year|transaction|statement|result)$/u.exec(stated) ?? [];
  return stated === "paged" || LIMIT_COUNTS.has(count) ? stated : "other";
}

const PARTS = {
  forms: (form) =>
    compact({
      id: nameOf(form.id),
      method: form.method === "post" ? "post" : "get",
      routes: (form.routes ?? []).map(routeOf),
      controls: (form.controls ?? []).map(controlOf),
    }),
  controls: controlOf,
  links: (link) =>
    compact({
      id: nameOf(link.id),
      in: nameOf(link.in),
      card: Number.isSafeInteger(link.card) && link.card >= 0 ? link.card : undefined,
      shown: link.shown === true,
      fragment: nameOf(link.fragment),
      calls: unique((link.calls ?? []).map(nameOf).filter(Boolean)),
      routes: (link.routes ?? []).map(routeOf),
      words: wordsOf(link.words),
    }),
  tables: (table) =>
    compact({
      id: nameOf(table.id),
      in: nameOf(table.in),
      shown: table.shown === true,
      rows: Number.isSafeInteger(table.rows) ? table.rows : undefined,
      shapes: (table.shapes ?? []).slice(0, 12).map(shapeOf),
      yearsBack: table.yearsBack >= 0 && table.yearsBack < 100 ? table.yearsBack : undefined,
      headers: (table.headers ?? []).map((header) => wordsOf(header).join(" ") || "other"),
    }),
  // One item per account card, so that a card of another product stands out.
  cards: (card, place) =>
    compact({
      place,
      shown: card.shown === true,
      classes: classesOf(card.classes),
      labels: (card.labels ?? []).map(labelOf),
    }),
  labels: labelOf,
  limits: limitOf,
};

const lineOf = ({ runId, invocation, page, ordinal }, fields) =>
  JSON.stringify({
    event: "collector-trace",
    source: "st-george",
    runId: /^[0-9a-f-]{36}$/iu.test(runId) ? runId : "unknown",
    invocation,
    kind: "structure",
    page,
    ordinal,
    ...fields,
  });
/** One step towards a further page: its outcome and any route it was refused. */
export const stepLine = (run, { outcome, routes = [], ...where }) =>
  lineOf(
    { ...run, ...where },
    {
      part: "step",
      outcome: nameOf(outcome) ?? "unknown",
      refused: routes.slice(0, 3).flatMap((raw) => {
        try {
          const url = new URL(raw);
          const bank = url.origin === "https://ibanking.stgeorge.com.au";
          return [
            routeOf({
              host: bank ? "" : url.hostname,
              path: url.pathname,
              query: [...url.searchParams.keys()].slice(0, 8),
            }),
          ];
        } catch {
          return [{ path: "other" }];
        }
      }),
    },
  );
/** What a value looks like; never the value. */
function valueKind(value) {
  if (value === null) return "null";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "decimal";
  if (typeof value !== "string") return typeof value;
  const text = value.trim();
  if (text === "") return "empty";
  if (/^(?:\d{1,2}[/ -](?:\d{1,2}|[a-z]{3,9})[/ -]\d{2,4}|\d{4}-\d\d-\d\d.*)$/iu.test(text))
    return "date";
  if (/^[-+]?\$?[\d,]*\.\d\d(?: ?(?:cr|dr))?$/iu.test(text)) return "money";
  if (/^\d+$/u.test(text)) return "digits";
  if (/^(?:true|false)$/iu.test(text)) return "boolean";
  return text.startsWith("<") ? "html" : "text";
}
// Names an answer's keys use besides WORDS.
const KEY_WORDS = new Set([
  ...WORDS,
  ...(
    "acct accounts amt attributes bal code content count currency data dates desc detail details " +
    "error errors header html id index item items key label limit list message messages method name " +
    "narrative number offset payload record records ref reference response result results row rows " +
    "sign size status success text time title token total totals tran trans transactions txn txns value"
  ).split(" "),
]);
/**
 * A key as its developer wrote it, else `other`. An object may be keyed by data
 * (a payee, a category), so one word must be a known one; a name of several
 * parts (`tranDate`, `tran_date`) is kept as it is.
 */
function keyOf(key) {
  if (key.length > 80) return "other";
  const known =
    KEY_WORDS.has(key) ||
    /^[a-z]+\d*(?:(?:[A-Z][a-z]*|_[a-z]+)\d*)+$/u.test(key) ||
    /^[a-z]*(?:account|amount|balance|date|description|transaction)[a-z]*$/u.test(key);
  return (known && nameOf(key)) || "other";
}
/** `rows[].amount: money 12, empty 3`: the keys of a value, with the kinds under each. */
function keysOf(value) {
  const found = new Map();
  const visit = (item, path, depth) => {
    if (found.size > 200 || depth > 8) return;
    let kind = valueKind(item);
    if (Array.isArray(item)) {
      kind = "row";
      path += "[]";
    }
    if (kind !== "object") {
      const kinds = found.get(path) ?? new Map();
      kinds.set(kind, (kinds.get(kind) ?? 0) + (kind === "row" ? item.length : 1));
      found.set(path, kinds);
    }
    if (kind === "row") for (const entry of item) visit(entry, path, depth + 1);
    else if (kind === "object")
      for (const [key, entry] of Object.entries(item))
        visit(entry, `${path}${path && "."}${keyOf(key)}`, depth + 1);
  };
  visit(value, "", 0);
  return [...found].map(
    ([path, kinds]) =>
      `${path || "value"}: ${[...kinds].map(([kind, count]) => `${kind} ${count}`).join(", ")}`,
  );
}
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
/**
 * How the bank answered one request: the names the request sent, and the keys
 * of a JSON answer, each with the kinds of its values.
 */
export function answerLines(run, { path, status, type, sent, body, ...where }) {
  const fields = parsed(sent) ?? Object.fromEntries(new URLSearchParams(sent ?? ""));
  const answer = parsed(body);
  const base = {
    part: "answer",
    path: nameOf(path) ?? "other",
    status: Number.isInteger(status) ? status : 0,
    type: /(?:json|html|pdf|xml|csv|plain|octet-stream)\b/u.exec(String(type))?.[0] ?? "other",
  };
  const packed = (part, items) => {
    const chunks = [];
    for (const item of items.map((value) => value.slice(0, 400))) {
      const last = chunks.at(-1);
      if (last && JSON.stringify([...last, item]).length <= MAX_LINE_LENGTH) last.push(item);
      else chunks.push([item]);
    }
    return chunks.map((items) => lineOf({ ...run, ...where }, { ...base, of: part, items }));
  };
  const lines = [
    ...packed("request", keysOf(fields)),
    ...packed("answer", answer === undefined ? [] : keysOf(answer)),
  ];
  return (lines.length > 0 ? lines : [lineOf({ ...run, ...where }, base)]).slice(0, 12);
}
/**
 * `collector-trace` lines (ADR 0135): one part of the page each, split by size.
 * `total` counts what was read from the page and `unique` what is left without repeats;
 * `ordinal` is the account's place in the portfolio.
 */
export function structureLines(raw, where) {
  const lines = [];
  for (const [part, describe] of Object.entries(PARTS)) {
    const values = Array.isArray(raw?.[part]) ? raw[part] : [];
    const items = unique(values.map((value, place) => JSON.stringify(describe(value, place))));
    const chunks = [];
    for (const item of items) {
      const fitting =
        item.length <= MAX_LINE_LENGTH
          ? item
          : [
              { ...JSON.parse(item), controls: undefined, options: undefined, tooLong: true },
              { tooLong: true },
            ]
              .map((value) => JSON.stringify(value))
              .find((value) => value.length <= MAX_LINE_LENGTH);
      const last = chunks.at(-1);
      if (last && last.join().length + fitting.length <= MAX_LINE_LENGTH) last.push(fitting);
      else chunks.push([fitting]);
    }
    for (const chunk of chunks)
      lines.push(
        lineOf(where, {
          part,
          total: values.length,
          unique: items.length,
          items: chunk.map((item) => JSON.parse(item)),
        }),
      );
  }
  return lines.slice(0, MAX_LINES_PER_READ);
}

/**
 * A run's reader. A read that fails or takes over a second writes nothing, and
 * no later page of the run is read, so a slow page costs the run once.
 */
export function createStructureReader(run, emit = (line) => console.log(line)) {
  let stopped = false;
  return async (page, where) => {
    if (stopped) return;
    let timer;
    try {
      const raw = await Promise.race([
        page.evaluate(describePage),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("structure-timeout")), READ_TIMEOUT_MS);
        }),
      ]);
      for (const line of structureLines(raw, { ...run, ...where })) emit(line);
    } catch {
      stopped = true;
    } finally {
      clearTimeout(timer);
    }
  };
}
