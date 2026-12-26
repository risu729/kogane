// Turns what `outline` found on a page that was not understood into what a log
// line may carry (ADR 0148, amendment "personal data is removed from the
// structure line"). The page's own words stay. What tells who the holder is,
// where the card was used and every number is replaced.
import { redactText, redactUrl } from "../../../packages/collector-diagnostics/src/redact";

/** A value with the `dt` before it, if it has one. */
type Described = readonly [term: string | null, text: string];

interface Cell {
  head: boolean;
  values: readonly Described[];
  /** It holds a form, a heading or a table, which are described on their own. */
  parts: boolean;
  colSpan: number;
  rowSpan: number;
  controls: readonly string[];
}

export interface Outline {
  title: string;
  headings: readonly (readonly [level: number | string, className: string, text: string])[];
  lines: readonly string[];
  /** The values of the lists outside tables. */
  listed: readonly Described[];
  links: readonly (readonly [text: string, address: string])[];
  frames: readonly string[];
  forms: readonly (readonly [name: string, method: string, address: string])[];
  controls: readonly (readonly [
    form: number,
    name: string,
    type: string,
    state: string,
    text: string,
  ])[];
  tables: readonly {
    head: number;
    bodies: number;
    /** Rows after those in `rows`. */
    more: number;
    rows: readonly { shown: boolean; cells: readonly Cell[] }[];
  }[];
}

/** The provider's hosts. Only their paths say which page a link leads to. */
export const HOSTS: ReadonlySet<string> = new Set(["www2.cr.mufg.jp", "www2.mufgcard.com"]);

/** Heads and terms whose value says who, where or which card. */
const PERSONAL =
  /名|氏|姓|カナ|番号|住所|住まい|電話|携帯|TEL|メール|生年月日|誕生日|勤務|職業|年収|国籍|在留|続柄|口座|銀行|金融機関|支店|支払方法|客様情報|客さま情報|会員|本人|家族|利用者|使用者|契約者|店|先|都市|会社|カード|ID|ＩＤ|name|holder|shop|merchant/iu;
// The same in running text, where only the end of a label tells it from a
// sentence that speaks of a card or a member.
const NAMES = "氏名|名前|名義人?|会員名|店名|店舗名|カード名称?|銀行名|支店名|会社名|フリガナ|カナ";
const PLACES =
  "住所|住まい|電話|携帯|TEL|メール|メールアドレス|生年月日|誕生日|勤務先|職業|年収|国籍|続柄|番号|口座|金融機関|発行会社|利用先|届け?先|連絡先|送付先|引落先|振替先|支払先|支払方法|加盟店|利用店|利用者|使用者|契約者|ID|ＩＤ|name|holder|shop|merchant";
const NOTE = "(?: ?[（(][^()（）]{0,20}[)）])?";
const LABEL = new RegExp(`(?:${NAMES}|${PLACES}|都市)${NOTE} ?[:：]?$`, "iu");
const NAME_LABEL = new RegExp(`(?:${NAMES}|利用先|利用店|加盟店)${NOTE} ?[:：]?$`, "iu");
/** Other first cells of a row that say what the second one holds. */
const PLAIN_LABEL =
  /^[^0-9０-９]{1,20}(?:日|額|合計|残高|区分|回数|ポイント|期限|期間|状況|状態|種別|月|締切|コード|内容)(?: ?[（(][^()（）]{0,20}[)）])?$/u;
// Every repeat is bounded, so the time stays linear in the length of the text.
/** A label in running text: before a colon that is not one of a clock time, or
 * a label of a name before a space. */
const INLINE = new RegExp(
  `([^\\s、。:：]{0,29}[^\\s、。:：0-9０-９]) ?[:：] ?|(?<=^| )([^\\s、。:：]{0,8}(?:${NAMES}|住所|利用先)) (?=\\S)`,
  "giu",
);
const SENTENCE = /。|(?:ません|ました|ます|です|ください|下さい)[！!]?$/u;

const CODE = "[A-Z]{0,6}[-_]?[0-9]{1,6}(?:-[0-9]{1,3})?";
// A longer number, a date or an amount is no code.
const CODE_END = "(?![0-9A-Z]|[ ,.\\-‐－]?[0-9０-９]|[年月日円回件時分])";
const ERROR_CODE = new RegExp(
  `((?<!番号|ID|口座)(?:エラー(?:(?:コード|番号)(?: ?[:：は]| ?[(（[［【「]|) ?| ?[:：(（[［【「] ?| ?(?=[A-Z]))|error(?: code)?(?: ?:)? ?))(${CODE})${CODE_END}`,
  "giu",
);
const ERROR_LABEL = /(?:エラー(?:コード|番号)|error code)[:：]?$/iu;
const ONLY_CODE = new RegExp(`^${CODE}$`, "iu");

const ADDRESS = new RegExp(
  [
    // From a prefecture on, or a place followed by its block numbers.
    "(?:北海道|東京都|(?:京都|大阪)府|[^\\s、。:：]{2,3}県) ?[^\\s、。]{1,30}?[市区町村郡][^、。]{0,60}",
    "[^\\s、。:：]{1,12}(?:[市町村郡]|区(?!分))[^\\s、。]{0,20}?[0-9０-９]{1,4}(?:[-‐－−ー]|丁目|番)[^、。]{0,40}",
  ].join("|"),
  "gu",
);
const LATIN_NAME = /(?<![A-ZＡ-Ｚ])[A-ZＡ-Ｚ]{2,30}(?: [A-ZＡ-Ｚ]{2,30}){1,2}(?![A-ZＡ-Ｚa-z])/gu;
/** Capitals of an error page or of the service's own name. */
const NO_LATIN_NAME =
  /\b(?:ACCESS|DENIED|NOT|FOUND|ERROR|SERVER|SERVICE|UNAVAILABLE|FORBIDDEN|BAD|GATEWAY|REQUEST|TIMEOUT|MY|DIGITAL|CONNECT|CARD)\b/u;
const HALF_KANA_NAME = /[ｦ-ﾟ]{2,30} [ｦ-ﾟ]{2,30}/gu;
const NAME_PART = "[^\\s、。,.:：|｜()（）「」『』【】<>・/\\uE100-\\uE1FF]{1,20}";
const HONORIFIC = new RegExp(
  `(${NAME_PART}(?: ${NAME_PART}){0,2}) ?(様(?![々子式相])|さま|さん|殿)`,
  "gu",
);
/** Words that end like a name with its honorific and name nobody. */
const NOBODY = [
  ...["お客様", "お客さま", "皆様", "皆さま", "みなさま", "皆さん", "みなさん", "たくさん"],
  ...["同様", "仕様", "模様", "多様", "様々", "様子", "様式", "様相"],
];
/** Values that many pages use and that tell nothing about the holder. */
const COMMON =
  /^(?:口座振替|未?登録(?:済み?)?|(?:本|家族)?会員|カード|利用可能?|選択|変更|確認|詳細|照会|表示|なし|あり|ログイン|ログアウト)$/u;

// Private-use characters stand in for what the other rules must not touch.
const WORD_MARK = 0xe100;
const CODE_MARK = 0xe200;
const marked = (text: string) =>
  Array.from(text, (character) => String.fromCharCode(CODE_MARK + character.charCodeAt(0))).join(
    "",
  );
const unmarked = (text: string) =>
  text
    .replace(/[\uE100-\uE1FF]/gu, (mark) => NOBODY[mark.charCodeAt(0) - WORD_MARK] ?? "")
    .replace(/[\uE200-\uE27F]/gu, (mark) => String.fromCharCode(mark.charCodeAt(0) - CODE_MARK));

const flat = (text: string) =>
  text
    .replace(/[\uE000-\uF8FF]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

const guarded = (text: string) =>
  NOBODY.reduce(
    (all, word, index) => all.replaceAll(word, String.fromCharCode(WORD_MARK + index)),
    flat(text),
  );

/** A text cut at its labels. The value runs up to the next label or the end of
 * its sentence. */
function labelled(text: string): { from: number; to: number; label: string }[] {
  const labels = Array.from(text.matchAll(INLINE));
  return labels.flatMap((found, index) => {
    const label = found[1] ?? found[2]!;
    const from = found.index + found[0].length;
    const rest = text.slice(from, labels[index + 1]?.index ?? text.length);
    const value = rest.split("。", 1)[0]!.trimEnd();
    return value && LABEL.test(label) && !label.includes("エラー") && !SENTENCE.test(value)
      ? [{ from, to: from + value.length, label }]
      : [];
  });
}

/** A name or address from the markup. */
export function fromMarkup(value: string, secrets: readonly string[]): string {
  const url = /^https?:/u.test(value) ? redactUrl(value, undefined, secrets) : undefined;
  if (url && !HOSTS.has(url.host)) return "other-host";
  const text = url
    ? url.path.replace(/[^/]+/gu, (part) => (/^[\w.-]+$/u.test(part) ? part : "*"))
    : (redactText(value, secrets) ?? "");
  return (url?.host ?? "") + text.replace(/[0-9０-９]+/gu, "#");
}

type Labelled = Cell & { said: readonly (readonly [label: string | null, text: string])[] };

/** The cells of a table with what names them: the `dt` before a value, the head
 * cells of its row and column, or the first of two cells. `null` when nothing
 * does, "" for a cell that is a label itself. */
function named(rows: Outline["tables"][number]["rows"]): Labelled[][] {
  const taken = new Set<string>();
  const above: { text: string; from: number; to: number }[] = [];
  const content = (cell: Cell | undefined) =>
    flat(cell?.values.map(([, text]) => text).join(" ") ?? "");
  const isLabel = (text: string) => LABEL.test(text) || PLAIN_LABEL.test(text);
  return rows.map(({ cells }, line) => {
    const filled = cells.filter((cell) => content(cell));
    // Only a row of heads names the cells below it.
    const heads =
      filled.every((cell) => cell.head) ||
      (filled.length > 1 && filled.every((cell) => cell.head || isLabel(content(cell))));
    const pair = cells.length === 2 && !cells.some((cell) => cell.head) && !heads;
    const beside: string[] = [];
    let column = 0;
    return cells.map((cell, index) => {
      while (taken.has(`${line},${column}`)) column += 1;
      const from = column;
      const to = from + Math.min(cell.colSpan, 50);
      const down = Math.min(cell.rowSpan || rows.length, rows.length - line);
      for (let row = line + 1; row < line + down; row += 1)
        for (let place = from; place < to; place += 1) taken.add(`${row},${place}`);
      column = to;
      const over = above.filter((head) => head.from < to && head.to > from);
      const whole = over.filter((head) => head.from <= from && head.to >= to);
      const names = [...beside, ...(whole.length ? whole : over).map(({ text }) => text)];
      const label = names.length
        ? names.join(" ")
        : heads || (pair && index === 0 && isLabel(content(cell)))
          ? ""
          : pair && index === 1 && isLabel(content(cells[0]))
            ? content(cells[0])
            : null;
      if (content(cell)) {
        if (cell.head) beside.push(content(cell));
        if (heads) above.push({ text: content(cell), from, to });
      }
      return {
        ...cell,
        said: cell.values.map(([term, text]) => [
          term ? `${flat(term)} ${label ?? ""}`.trim() : label,
          flat(text),
        ]),
      };
    });
  });
}

/** What the page itself says is personal: the values with such a label and the
 * names before an honorific. */
function personal(found: Outline, lines: readonly string[], tables: readonly Labelled[][][]) {
  const cells = tables.flat(2);
  const values = [
    ...cells.filter((cell) => !cell.head).flatMap((cell) => cell.said),
    ...found.listed.map(([term, text]) => [term, flat(text)] as const),
    ...lines
      .slice(1)
      .flatMap((line, index) => (NAME_LABEL.test(lines[index]!) ? [[lines[index]!, line]] : [])),
  ].flatMap(([label, text]) =>
    label !== null && PERSONAL.test(label!) && !SENTENCE.test(text!) ? [text!] : [],
  );
  const texts = [
    found.title,
    ...found.headings.map(([, , text]) => text),
    // An honorific can stand in its own box.
    ...lines.map(
      (line, index) => line + (/^(?:様|さま|さん)$/u.exec(lines[index + 1] ?? "") ?? ""),
    ),
    ...found.links.map(([text]) => text),
    ...found.controls.map(([, , , , text]) => text),
    ...cells.flatMap((cell) => cell.said.map(([, text]) => text)),
  ];
  for (const text of texts.map(flat))
    values.push(...labelled(text).map(({ from, to }) => text.slice(from, to)));
  const names = texts.flatMap((text) =>
    Array.from(guarded(text).matchAll(HONORIFIC), ([, name]) =>
      name!
        .replace(/^(?:ようこそ|こんにちは|こんばんは|おかえりなさい|担当(?:者|は)?) ?/u, "")
        .replace(/ ?(?:本|家族)?会員$/u, ""),
    ),
  );
  const labels = new Set(
    cells.filter((cell) => cell.head).flatMap((cell) => cell.said.map(([, text]) => text)),
  );
  const all = [...values, ...names].filter((value) => !labels.has(value) && !COMMON.test(value));
  // A page can write the same value without its space, or only a part of it.
  const spelled = all.flatMap((value) => [
    value,
    value.replaceAll(" ", ""),
    ...value.split(/[\s()（）「」【】、・/／]+/u).filter((part) => /^[^ぁ-ん]+$/u.test(part)),
  ]);
  return {
    whole: new Set(all),
    parts: [...new Set(spelled)].filter(
      (value) => value.length >= 3 && !/^[0-9]+$/u.test(value) && !COMMON.test(value),
    ),
  };
}

/** The page as one log line, without personal data. */
export function describeOutline(found: Outline, login: readonly string[]): Record<string, unknown> {
  const lines = found.lines.map(flat);
  const tables = found.tables.map(({ rows }) => named(rows));
  const { whole, parts } = personal(found, lines, tables);
  const secrets = [...login, ...parts].sort((one, other) => other.length - one.length);
  const wordy = secrets.filter((secret) => !/^[0-9]+$/u.test(secret));
  const markup = (text: string) => fromMarkup(text, login);
  const holds = (text: string) => secrets.some((secret) => text.includes(secret));

  /** A text of the page without personal data and without its numbers. */
  const say = (from: string): string => {
    let text = flat(from);
    if (whole.has(text)) return "<text>";
    for (const { from: start, to } of labelled(text).reverse())
      text = `${text.slice(0, start)}<text>${text.slice(to)}`;
    // Known values first, so that no rule below cuts one in two.
    const kept = wordy
      .reduce((all, secret) => all.replaceAll(secret, "<secret>"), guarded(text))
      // An error code is no secret unless it holds one of the page's or login's.
      .replace(ERROR_CODE, (all, before: string, code: string) =>
        holds(code) ? all : before + marked(code),
      )
      .replace(ADDRESS, "<address>")
      .replace(HONORIFIC, (_all, _name, suffix: string) => `<name>${suffix}`);
    return unmarked(
      (redactText(kept, secrets) ?? "")
        .replace(LATIN_NAME, (words) => (NO_LATIN_NAME.test(words) ? words : "<name>"))
        .replace(HALF_KANA_NAME, "<name>")
        .replace(/(?:\*\*)?[0-9][0-9,.]*/gu, "#")
        .replace(/(?:\*\*)?[０-９][０-９，．]*/gu, "＃"),
    );
  };
  /** A value, by what names it. */
  const value = (label: string | null, text: string): string => {
    if (!text) return "";
    if (label && ERROR_LABEL.test(label) && ONLY_CODE.test(text) && !holds(text)) return text;
    return (label === null || PERSONAL.test(label)) && !SENTENCE.test(text) && !COMMON.test(text)
      ? "<text>"
      : say(text);
  };
  // Up to three lines after a label can be its value.
  const text = lines.map((line, index) => {
    if (LABEL.test(line)) return say(line);
    const before = lines.slice(Math.max(0, index - 3), index).reverse();
    const end = before.findIndex((other) => SENTENCE.test(other) || other.length > 40);
    const label = (end < 0 ? before : before.slice(0, end)).find((other) => LABEL.test(other));
    if (label) return value(label, line);
    return ERROR_LABEL.test(before[0] ?? "") ? value(before[0]!, line) : say(line);
  });
  return {
    title: say(found.title),
    headings: found.headings.map(([level, name, said]) => [level, markup(name), say(said)]),
    text: [...new Set(text)].filter((line) => /[^#＃ ]/u.test(line)).slice(0, 100),
    links: [
      ...new Set(
        found.links.map(([said, address]) => JSON.stringify([say(said), markup(address)])),
      ),
    ]
      .slice(0, 80)
      .map((link) => JSON.parse(link) as unknown),
    frames: found.frames.map(markup),
    forms: found.forms.map((form) => form.map(markup)),
    controls: found.controls.map(([form, name, type, state, said]) => [
      form,
      markup(name),
      type,
      state,
      say(said),
    ]),
    tables: found.tables.map(({ head, bodies, more, rows }, index) => {
      const kinds = new Map<string, number>();
      for (const [line, cells] of tables[index]!.entries()) {
        const described = cells.map((cell) => {
          const said = cell.said.map(([label, content]) => {
            if (cell.head) return say(content);
            const shown = value(label, content);
            // The parts say the rest of such a cell themselves.
            return cell.parts && (label === null || shown !== "<text>") ? "" : shown;
          });
          const all = (cell.head ? "th:" : "td:") + said.join("|");
          return cell.colSpan !== 1 || cell.rowSpan !== 1 || cell.controls.length
            ? [all, cell.colSpan, cell.rowSpan, ...cell.controls]
            : all;
        });
        const key = JSON.stringify([rows[line]!.shown ? "shown" : "hidden", ...described]);
        kinds.set(key, (kinds.get(key) ?? 0) + 1);
      }
      return {
        head,
        bodies,
        rows: Array.from(kinds)
          .slice(0, 25)
          .map(([key, count]) => [count, ...(JSON.parse(key) as unknown[])]),
        moreRows: more + Math.max(0, kinds.size - 25),
      };
    }),
  };
}
