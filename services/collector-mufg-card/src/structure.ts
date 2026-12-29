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

const NAMES =
  "氏名|名前|名義人?|会員名|店名|店舗名|[先者社]名|カード名称?|銀行名|支店名|フリガナ|ふりがな|カナ";
const PLACES =
  "金融機関名|勤務先名称?|建物名|ユーザー名|(?<![ァ-ヶー])(?:セイ|メイ)|秘密の質問(?:の(?:答え|回答))?|住所[0-9０-９]?|住まい|電話|携帯|TEL|メール|メールアドレス|e-?mail|address|生年月日|誕生日|勤務先|勤め先|職業|年収|国籍|続柄|番号|口座|金融機関|会社|支店|店舗|利用カード|利用先|届け?先|連絡先|送付先|引落先|振替先|支払先|支払方法|加盟店|利用店|利用者|使用者|契約者|姓|ID|ＩＤ|パスワード|password|暗証|合言葉|(?:認証|確認|セキュリティ)コード|name|holder|shop|merchant";
/** Labels whose value says who, where or which card. */
const PERSONAL = new RegExp(
  `${NAMES}|${PLACES}|名|氏|在留|銀行|客様情報|客さま情報|会員|本人|家族|店|先|都市|カード`,
  "iu",
);
// In running text only the end of a label tells it from a sentence that speaks
// of a card or a member.
const NOTE = "(?: ?[（(][^()（）]{0,20}[)）])?";
const LABEL = new RegExp(`(?:${NAMES}|${PLACES}|都市)${NOTE} ?[:：]?$`, "iu");
const NAME_LABEL = new RegExp(`(?:${NAMES}|利用先|利用店|加盟店)${NOTE} ?[:：]?$`, "iu");
/** Other first cells of a row that say what the second one holds. */
const PLAIN_LABEL =
  /^[^0-9０-９]{1,20}(?:日|額|合計|残高|区分|回数|ポイント|期限|期間|状況|状態|種別|月|締切|コード|内容)(?: ?[（(][^()（）]{0,20}[)）])?$/u;
/** The head that makes a table one of card use. */
const USE_DAY = /(?:^|[ /／・])[ごお]?(?:利用|取引)(?:年月)?日(?:$|[ /／・])/u;
/** Its heads that are known to say neither where nor who. Any other one counts
 * as the head of a shop or a person until the table is known. */
const USE_PLAIN =
  /^(?:[ごお]?(?:利用|支払い?|請求|取引|現地|換算|今回|当月))*(?:年月日|日|月|回数|何?回目|金額|(?:通貨)?額|通貨(?:名称?)?|レート|手数料|ポイント|区分|種別|状態|摘要|備考)(?:[（(](?:円|日本円|税込|回)[)）])?$/u;
/** Labels that a value can end with as well, such as a branch. */
const AMBIGUOUS = /(?:会社|支店|店舗|カナ|姓)$/u;
const ALONE =
  /^[ごお]?(?:利用|発行|カード|カード発行|取扱|取引|引落|振替|登録|購入|勤務|氏名|名前)? ?(?:会社|支店|店舗|カナ|姓)$/u;
/** A label without the marks of a form's field. */
const bare = (text: string) => text.replace(/[*＊※【】［］[\]]|必須|任意/gu, "").trim();
/** Whether a whole text is a label with a personal value. */
const isPersonalLabel = (text: string, labels = LABEL) =>
  labels.test(bare(text)) && (!AMBIGUOUS.test(bare(text)) || ALONE.test(bare(text)));
// Every repeat is bounded and `outline` cuts each text at 300 characters, which
// bounds the time.
/** A label in running text: before a colon that is not one of a clock time, or
 * a word that is a label before a space or in brackets. */
const INLINE = new RegExp(
  `([^\\s、。:：]{0,29}[^\\s、。:：0-9０-９]) ?[:：] ?|(?<=^|[ 　【［】］])([^\\s、。:：【】［］]{0,8}(?:${NAMES}|${PLACES})${NOTE})(?:[】］] ?|(?:[*＊※]| ?【必須】)? (?=\\S))`,
  "giu",
);
const SENTENCE = /。|(?:ません|ました|ます|です|ください|下さい)[！!]?$/u;
const STATED = /(?:ません|ました|ます|です|ください|下さい)[！!。]?$/u;

const CODE = "[A-Z]{0,6}[-_]?[0-9]{1,6}(?:-[0-9]{1,3})?";
// A longer number, a date or an amount is no code.
const CODE_END = "(?![0-9A-Z]|[^\\p{L}]?\\p{Nd}|[年月日円回件時分])";
const ERROR_CODE = new RegExp(
  // Without the word for a code, only one that starts with a letter is kept.
  `((?:エラー(?:コード|番号)|error code)(?: ?[:：は]| ?[(（[［【「]|) ?|(?:エラー|error)(?: ?[:：(（[［【「] ?| )(?=[A-Z]))(${CODE})${CODE_END}`,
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
  /^(?:(?:ACCESS|AGAIN|BAD|CARD|CONNECT|CONNECTION|DENIED|DIGITAL|ERROR|EXPIRED|FAILED|FORBIDDEN|FOUND|GATEWAY|HTTP|HTTPS|INTERNAL|INVALID|LOGIN|MAINTENANCE|MY|NOT|OUT|PAGE|PLEASE|REQUEST|SERVER|SERVICE|SESSION|SORRY|TIME|TIMEOUT|TRY|UNAVAILABLE|UNDER)(?: |$))+$/u;
const HALF_KANA_NAME = /[ｦ-ﾟ]{2,30} [ｦ-ﾟ]{2,30}/gu;
const NAME_PART = "[^\\s、。,.:：|｜()（）「」『』【】<>・/\\uE100-\\uE1FF]{1,20}";
const HONORIFIC = new RegExp(
  `(${NAME_PART}(?: ${NAME_PART}){0,2}) ?(様(?![々子式相])|さま|さん|殿)`,
  "gu",
);
/** Words that end like a name with its honorific and name nobody. */
const NOBODY = [
  ...["お客様", "お客さま", "皆様", "皆さま", "みなさま", "皆さん", "みなさん", "たくさん"],
  ...["ご本人様", "ご家族様", "ご利用者様", "ご契約者様", "カード会員様"],
  ...["同様", "仕様", "模様", "多様", "様々", "様子", "様式", "様相"],
];
/** Values that many pages use and that tell nothing about the holder. */
const COMMON =
  /^(?:口座振替|通常払い|未?確定分?|未?登録(?:済み?)?|(?:本|家族)?会員|カード|利用可能?|選択|変更|確認|詳細|照会|表示|なし|あり|ログイン|ログアウト)$/u;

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
    text,
  );

/** How much of what follows a personal label is its value: up to the first part
 * that is a sentence, such as a note in the same cell. */
function valueLength(text: string): number {
  let end = 0;
  for (const part of text.matchAll(/[ ※（(]*[^ ※（(。]*。?/gu)) {
    if (!part[0] || STATED.test(part[0])) break;
    end = part.index + part[0].length;
  }
  return end;
}

/** A text without the values that follow its personal labels. Only a sentence
 * ends a value: a second label can't be told from a part of it. */
function withoutValues(text: string): { shown: string; values: string[] } {
  const values: string[] = [];
  let [shown, rest] = ["", text];
  for (;;) {
    const found = Array.from(rest.matchAll(INLINE)).find((label) => {
      const said = label[1] ?? label[2]!;
      return PERSONAL.test(said) && !ERROR_LABEL.test(said);
    });
    if (!found) return { shown: shown + rest, values };
    const from = found.index + found[0].length;
    const length = valueLength(rest.slice(from));
    shown += rest.slice(0, from) + (length ? "<text>" : "");
    if (length) values.push(rest.slice(from, from + length).trim());
    rest = rest.slice(from + length);
  }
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

type Labelled = Cell & {
  /** It is in a row of heads. */
  names: boolean;
  said: readonly (readonly [label: string | null, text: string])[];
};

/** The cells of a table with what names them: the `dt` before a value, the head
 * cells of its row and column, or the first of two cells. `null` when nothing
 * does, "" for a cell that is a label itself. */
function named(rows: Outline["tables"][number]["rows"]): Labelled[][] {
  const taken = new Set<string>();
  const above: { text: string; from: number; to: number }[] = [];
  const content = (cell: Cell | undefined) =>
    flat(cell?.values.map(([, text]) => text).join(" ") ?? "");
  const isLabel = (text: string) => isPersonalLabel(text) || PLAIN_LABEL.test(bare(text));
  const wide = rows.some(({ cells }) => cells.length > 1);
  const use = rows.some(({ cells }) => cells.some((cell) => USE_DAY.test(bare(content(cell)))));
  /** The label, marked as personal where a table of card use needs it. */
  const forUse = (label: string | null, heads: readonly string[], alone: boolean) =>
    use && (alone || heads.some((head) => !USE_PLAIN.test(bare(head))))
      ? `${label ?? ""} 利用先`.trim()
      : label;
  return rows.map(({ cells }, line) => {
    const filled = cells.filter((cell) => content(cell));
    // Alone below the heads of a table of card use stands the cardholder.
    const alone = use && above.length > 0 && wide && filled.length === 1;
    // Only a row of heads names the cells below it.
    const heads =
      !alone &&
      // The corner of a table can be an empty ordinary cell.
      (cells.every((cell, index) => cell.head || (index === 0 && !content(cell))) ||
        (filled.length > 1 && filled.every((cell) => cell.head || isLabel(content(cell)))));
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
      const heading = (whole.length ? whole : over).map(({ text }) => text);
      const names = [...(cell.head ? [] : beside), ...heading];
      const label = names.length
        ? names.join(" ")
        : heads || (pair && index === 0 && isLabel(content(cell)))
          ? ""
          : pair && index === 1 && isLabel(content(cells[0]))
            ? content(cells[0])
            : null;
      if (content(cell)) {
        if (cell.head) beside.push(content(cell));
        // One cell over a table of several columns is its title.
        if (heads && (cells.length > 1 || !wide)) above.push({ text: content(cell), from, to });
      }
      return {
        ...cell,
        names: heads,
        said: cell.values.map(([term, text]) => [
          forUse(
            term ? `${flat(term)} ${label ?? ""}`.trim() : label,
            heads
              ? []
              : [
                  ...(term ? [flat(term)] : []),
                  // What stands beside a cell is a value where the column has a head.
                  ...(above.length ? heading : label ? [label] : []),
                ],
            alone,
          ),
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
    ...cells.filter((cell) => !cell.names).flatMap((cell) => cell.said),
    ...found.listed.map(([term, text]) => [term, flat(text)] as const),
    ...lines
      .slice(1)
      .flatMap((line, index) =>
        NAME_LABEL.test(bare(lines[index]!)) ? [[lines[index]!, line]] : [],
      ),
  ].flatMap(([label, text]) =>
    label !== null && PERSONAL.test(label!) ? [text!.slice(0, valueLength(text!)).trim()] : [],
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
  for (const text of texts) values.push(...withoutValues(flat(text)).values);
  const names = texts.flatMap((text) =>
    Array.from(guarded(flat(text)).matchAll(HONORIFIC), ([, name]) =>
      name!
        .replace(/^(?:ようこそ|こんにちは|こんばんは|おかえりなさい|担当(?:者|は)?) ?/u, "")
        .replace(/ ?(?:本|家族)?会員$/u, ""),
    ),
  );
  const labels = new Set(
    cells.filter((cell) => cell.names).flatMap((cell) => cell.said.map(([, text]) => text)),
  );
  const all = [...values, ...names].filter(
    (value) => value && !labels.has(value) && !COMMON.test(value),
  );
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
    const text = flat(from);
    if (whole.has(text)) return "<text>";
    // Known values first, so that no rule below cuts one in two.
    const kept = guarded(
      wordy.reduce((all, secret) => all.replaceAll(secret, "<secret>"), withoutValues(text).shown),
    )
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
    if ((label !== null && !PERSONAL.test(label)) || COMMON.test(text)) return say(text);
    const length = valueLength(text);
    return length ? `<text> ${say(text.slice(length))}`.trim() : say(text);
  };
  // Up to three lines after a label can be its value.
  const text = lines.map((line, index) => {
    if (isPersonalLabel(line) || ERROR_LABEL.test(line)) return say(line);
    if (ERROR_LABEL.test(lines[index - 1] ?? "")) return value(lines[index - 1]!, line);
    const before = lines.slice(Math.max(0, index - 3), index).reverse();
    const end = before.findIndex((other) => SENTENCE.test(other) || other.length > 40);
    const label = (end < 0 ? before : before.slice(0, end)).find((other) => isPersonalLabel(other));
    return label ? value(label, line) : say(line);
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
            // A head cell can hold a value too, when another one names it.
            if (cell.head && (cell.names || label === null || !PERSONAL.test(label)))
              return say(content);
            const shown = value(label, content);
            // The parts say the rest of such a cell themselves.
            return cell.parts && (label === null || !shown.startsWith("<text>")) ? "" : shown;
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
