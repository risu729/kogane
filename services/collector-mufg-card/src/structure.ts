// Turns what `outline` found on a page that was not understood into what a log
// line may carry (ADR 0148, amendment "personal data is removed from the
// structure line"). The page's own words stay. What tells who the holder is,
// where the card was used and every number is replaced.
import { redactText, redactUrl } from "../../../packages/collector-diagnostics/src/redact";

/** The label of a value: what its cells of head say, "" for a cell that is a
 * label itself, `null` when the table names none. */
type Value = readonly [label: string | null, text: string];

export interface Outline {
  title: string;
  headings: readonly (readonly [level: number | string, className: string, text: string])[];
  lines: readonly string[];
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
    rows: readonly {
      shown: boolean;
      cells: readonly {
        head: boolean;
        values: readonly Value[];
        colSpan: number;
        rowSpan: number;
        controls: readonly string[];
      }[];
    }[];
  }[];
}

/** The provider's hosts. Only their paths say which page a link leads to. */
export const HOSTS: ReadonlySet<string> = new Set(["www2.cr.mufg.jp", "www2.mufgcard.com"]);

/** Labels whose value says who, where or which card. */
const PERSONAL =
  /名|番号|住所|住まい|電話|メール|生年月日|誕生日|勤務|職業|年収|国籍|在留|口座|銀行|金融機関|支店|支払方法|会員|本人|家族|利用者|使用者|契約者|店|都市|会社|カード|ID|ＩＤ/u;
// Every repeat is bounded, so the time stays linear in the length of the text.
const LABELLED = /([^\s、。:：]{1,30}) ?[:：] ?([^、。:：]{1,100})/gu;
const ERROR_CODE =
  /((?:エラー(?:コード|番号)?|error(?: code)?) ?[:：]? ?[(（[［]?)([A-Z]{0,6}[-_]?[0-9]{1,6})(?![0-9A-Z])/giu;
const ADDRESS =
  /(?:北海道|東京都|(?:京都|大阪)府|[^\s、。:：]{2,3}県)[^\s、。]{1,30}?[市区町村郡][^、。]{0,60}/gu;
const LATIN_NAME = /(?<![A-ZＡ-Ｚ])[A-ZＡ-Ｚ]{2,30}(?: [A-ZＡ-Ｚ]{2,30}){1,2}(?![A-ZＡ-Ｚa-z])/gu;
const HALF_KANA_NAME = /[ｦ-ﾟ]{2,30} [ｦ-ﾟ]{2,30}/gu;
const HONORIFIC =
  /([^\s、。,.:：|｜()（）「」『』【】<>・/\uE100-\uE1FF]{1,20}(?: [^\s、。,.:：|｜()（）「」『』【】<>・/\uE100-\uE1FF]{1,20})?) ?(様(?![々子式相])|さま|さん|殿)/gu;
/** Words that end like a name with its honorific and name nobody. */
const NOBODY = [
  "お客様",
  "お客さま",
  "皆様",
  "皆さま",
  "みなさま",
  "皆さん",
  "同様",
  "仕様",
  "模様",
];

// Private-use characters stand in for what the other rules must not touch.
const WORD_MARK = 0xe100;
const CODE_MARK = 0xe200;
const marked = (text: string, base: number) =>
  Array.from(text, (character) => String.fromCharCode(base + character.charCodeAt(0))).join("");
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

/** A text of the page without personal data and without its numbers. */
function redacted(text: string, secrets: readonly string[]): string {
  const said = guarded(text)
    // An error code is no secret unless it holds one of the login's values.
    .replace(ERROR_CODE, (all, before: string, code: string) =>
      secrets.some((secret) => code.includes(secret)) ? all : before + marked(code, CODE_MARK),
    )
    .replace(LABELLED, (all, label: string) =>
      PERSONAL.test(label) && !label.includes("エラー") ? `${label}：<text>` : all,
    );
  const known = redactText(said, secrets) ?? "";
  return unmarked(
    known
      .replace(ADDRESS, "<address>")
      .replace(HONORIFIC, (_all, _name, suffix: string) => `<name>${suffix}`)
      .replace(LATIN_NAME, "<name>")
      .replace(HALF_KANA_NAME, "<name>")
      .replace(/(?:\*\*)?[0-9][0-9,.]*/gu, "#")
      .replace(/(?:\*\*)?[０-９][０-９，．]*/gu, "＃"),
  );
}

/** A name or address from the markup. */
function fromMarkup(value: string, secrets: readonly string[]): string {
  const url = /^https?:/u.test(value) ? redactUrl(value, undefined, secrets) : undefined;
  if (url && !HOSTS.has(url.host)) return "other-host";
  const text = url
    ? url.path.replace(/[^/]+/gu, (part) => (/^[\w.-]+$/u.test(part) ? part : "*"))
    : (redactText(value, secrets) ?? "");
  return (url?.host ?? "") + text.replace(/[0-9０-９]+/gu, "#");
}

export const pageAddress = fromMarkup;

const isPrivate = ([label]: Value) => label === null || PERSONAL.test(label);

/** What the page itself says is personal: the values with such a label and the
 * names before an honorific. They are removed wherever else they stand. */
function stated(found: Outline): string[] {
  const values = found.tables.flatMap(({ rows }) =>
    rows.flatMap(({ cells }) =>
      cells.flatMap((cell) =>
        cell.head
          ? []
          : cell.values
              .filter((value) => value[0] !== null && isPrivate(value))
              .map(([, text]) => flat(text)),
      ),
    ),
  );
  const texts = [
    found.title,
    ...found.headings.map(([, , text]) => text),
    ...found.lines,
    ...found.links.map(([text]) => text),
  ];
  const names = texts.flatMap((text) =>
    Array.from(guarded(text).matchAll(HONORIFIC), ([, name]) => name!),
  );
  const labels = new Set(
    found.tables.flatMap(({ rows }) =>
      rows.flatMap(({ cells }) =>
        cells.flatMap((cell) => (cell.head ? cell.values.map(([, text]) => flat(text)) : [])),
      ),
    ),
  );
  // A page can write the same name with and without its space.
  return [...values, ...names]
    .flatMap((value) => [value, value.replaceAll(" ", "")])
    .filter((value) => value.length >= 3 && !/^[0-9]+$/u.test(value) && !labels.has(value));
}

/** The page as one log line, without personal data. */
export function describeOutline(found: Outline, login: readonly string[]): Record<string, unknown> {
  const secrets = [...login, ...stated(found)];
  const say = (text: string) => redacted(text, secrets);
  const markup = (text: string) => fromMarkup(text, login);
  // A label can stand on the line before its value.
  const lines = found.lines.map((line, index) => {
    const before = flat(found.lines[index - 1] ?? "");
    return before.length <= 15 && PERSONAL.test(before) && !/[。、]|[:：]./u.test(before)
      ? "<text>"
      : say(line);
  });
  return {
    title: say(found.title),
    headings: found.headings.map(([level, name, text]) => [level, markup(name), say(text)]),
    text: [...new Set(lines)].filter((line) => /[^#＃ ]/u.test(line)).slice(0, 100),
    links: [
      ...new Set(
        found.links.map(([text, address]) => JSON.stringify([say(text), markup(address)])),
      ),
    ]
      .slice(0, 80)
      .map((link) => JSON.parse(link) as unknown),
    frames: found.frames.map(markup),
    forms: found.forms.map((form) => form.map(markup)),
    controls: found.controls.map(([form, name, type, state, text]) => [
      form,
      markup(name),
      type,
      state,
      say(text),
    ]),
    tables: found.tables.map(({ head, bodies, rows }) => {
      const kinds = new Map<string, number>();
      for (const { shown, cells } of rows) {
        const said = cells.map((cell) => {
          const text =
            (cell.head ? "th:" : "td:") +
            cell.values
              .map((value) =>
                !cell.head && isPrivate(value) && flat(value[1]) ? "<text>" : say(value[1]),
              )
              .join("|");
          return cell.colSpan > 1 || cell.rowSpan > 1 || cell.controls.length
            ? [text, cell.colSpan, cell.rowSpan, ...cell.controls]
            : text;
        });
        const key = JSON.stringify([shown ? "shown" : "hidden", ...said]);
        kinds.set(key, (kinds.get(key) ?? 0) + 1);
      }
      return {
        head,
        bodies,
        rows: Array.from(kinds)
          .slice(0, 25)
          .map(([key, count]) => [count, ...(JSON.parse(key) as unknown[])]),
        moreRows: Math.max(0, kinds.size - 25),
      };
    }),
  };
}
