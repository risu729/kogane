import { inflateSync } from "node:zlib";

/**
 * The text a born-digital PDF draws, as positioned runs, one list per page.
 *
 * This is not a general PDF reader. It reads the subset two providers use: the
 * PRESTIA statements (docs/sources/prestia.md "Statement PDF contents") and the
 * SBI VC monthly reports (docs/sources/sbi-vc-trade.md "month-end values in the monthly report"). That
 * is a classic cross-reference table, streams that are plain or
 * Flate-compressed, and three kinds of font:
 *
 * - composite `Identity-H` with a `ToUnicode` map;
 * - composite `UniJIS-UCS2-H`, whose codes are UTF-16 units themselves;
 * - simple `WinAnsiEncoding` without a `ToUnicode` map, for printable ASCII only.
 *
 * Everything else — an encrypted file, a cross-reference stream, another filter
 * or font encoding, a glyph without a Unicode value — is refused with a closed
 * code, because a skipped object could be a skipped transaction.
 */
export class PdfTextError extends Error {
  constructor(readonly code: PdfTextErrorCode) {
    super(code);
    this.name = "PdfTextError";
  }
}
export type PdfTextErrorCode =
  | "pdf-structure-invalid"
  | "pdf-feature-unsupported"
  | "pdf-font-unsupported"
  | "pdf-glyph-unmapped"
  | "pdf-limit-exceeded";

const fail = (code: PdfTextErrorCode): never => {
  throw new PdfTextError(code);
};

/** One string drawn by a text-showing operator, in page coordinates (origin bottom left). */
export interface PdfTextRun {
  /** Left edge of the first glyph. */
  x: number;
  /** Baseline. */
  y: number;
  /**
   * Right edge of the last glyph, leading and trailing spaces included; null in
   * a font whose glyph widths the file does not state by character code.
   */
  right: number | null;
  /** Font size as drawn, in page units. */
  size: number;
  text: string;
}

const MAX_PAGES = 200;
const MAX_STREAM_BYTES = 16 * 1024 * 1024;
/** Decompressed bytes over the whole document, so a small file can't expand without bound. */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_NESTING = 32;
const MAX_FORM_DEPTH = 8;
const MAX_RUNS = 200_000;
/** Width ranges of one font, searched per glyph, and form drawings of one document. */
const MAX_WIDTH_SPANS = 1_000;
const MAX_FORMS = 10_000;

class Name {
  constructor(readonly name: string) {}
}
class Ref {
  constructor(readonly id: number) {}
}
class Operator {
  constructor(readonly name: string) {}
}
type Dict = Map<string, Value>;
type Value = null | boolean | number | string | Name | Ref | Value[] | Dict;
interface Stream {
  dict: Dict;
  data: Uint8Array;
}

const WHITE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMITERS = new Set([..."()<>[]{}/%"].map((c) => c.charCodeAt(0)));

/** Strings are kept as one character per byte (Latin-1). */
class Lexer {
  constructor(
    readonly bytes: Uint8Array,
    public at = 0,
  ) {}

  skipSpace(): void {
    for (; this.at < this.bytes.length; this.at += 1) {
      const byte = this.bytes[this.at]!;
      if (byte === 0x25) {
        while (
          this.at + 1 < this.bytes.length &&
          this.bytes[this.at + 1] !== 10 &&
          this.bytes[this.at + 1] !== 13
        )
          this.at += 1;
      } else if (!WHITE.has(byte)) return;
    }
  }

  /** The next object or operator, or undefined at the end. */
  next(depth = 0): Value | Operator | undefined {
    if (depth > MAX_NESTING) fail("pdf-limit-exceeded");
    this.skipSpace();
    const byte = this.bytes[this.at];
    if (byte === undefined) return undefined;
    if (byte === 0x2f) return new Name(this.nameText());
    if (byte === 0x28) return this.literalString();
    if (byte === 0x5b) {
      this.at += 1;
      return this.until(0x5d, depth);
    }
    if (byte === 0x3c) {
      if (this.bytes[this.at + 1] !== 0x3c) return this.hexString();
      this.at += 2;
      const items = this.until(0x3e, depth);
      if (this.bytes[this.at] !== 0x3e || items.length % 2) fail("pdf-structure-invalid");
      this.at += 1;
      const dict: Dict = new Map();
      for (let i = 0; i < items.length; i += 2) {
        const key = items[i];
        if (!(key instanceof Name) || dict.has(key.name)) return fail("pdf-structure-invalid");
        dict.set(key.name, items[i + 1]!);
      }
      return dict;
    }
    if (DELIMITERS.has(byte)) return fail("pdf-structure-invalid");
    const word = this.word();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(word)) return Number(word);
    if (word === "true" || word === "false") return word === "true";
    if (word === "null") return null;
    return new Operator(word);
  }

  private word(): string {
    const start = this.at;
    while (
      this.at < this.bytes.length &&
      !WHITE.has(this.bytes[this.at]!) &&
      !DELIMITERS.has(this.bytes[this.at]!)
    )
      this.at += 1;
    return latin1(this.bytes.subarray(start, this.at));
  }

  private nameText(): string {
    this.at += 1;
    return this.word().replace(/#([0-9A-Fa-f]{2})/gu, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
  }

  /** Objects up to `close`, with `n g R` read as one reference. */
  private until(close: number, depth: number): Value[] {
    const items: Value[] = [];
    for (;;) {
      this.skipSpace();
      if (this.at >= this.bytes.length) fail("pdf-structure-invalid");
      if (this.bytes[this.at] === close) {
        this.at += 1;
        return items;
      }
      const item = this.next(depth + 1);
      if (item instanceof Operator) {
        const generation = items.pop();
        const id = items.pop();
        if (item.name !== "R" || generation !== 0 || !isIndex(id))
          return fail("pdf-structure-invalid");
        items.push(new Ref(id));
      } else items.push(item!);
    }
  }

  private literalString(): string {
    const out: number[] = [];
    let depth = 1;
    for (this.at += 1; ; this.at += 1) {
      const byte = this.bytes[this.at];
      if (byte === undefined) return fail("pdf-structure-invalid");
      if (byte === 0x28) depth += 1;
      if (byte === 0x29) {
        depth -= 1;
        if (depth === 0) {
          this.at += 1;
          return latin1(Uint8Array.from(out));
        }
      }
      if (byte === 13) {
        // An end-of-line marker inside a string is one line feed.
        if (this.bytes[this.at + 1] === 10) this.at += 1;
        out.push(10);
        continue;
      }
      if (byte !== 0x5c) {
        out.push(byte);
        continue;
      }
      this.at += 1;
      const escaped = this.bytes[this.at];
      if (escaped === undefined) return fail("pdf-structure-invalid");
      const octal = /^[0-7]{1,3}/u.exec(latin1(this.bytes.subarray(this.at, this.at + 3)))?.[0];
      if (octal !== undefined) {
        out.push(Number.parseInt(octal, 8) & 0xff);
        this.at += octal.length - 1;
      } else if (escaped === 13 || escaped === 10) {
        // An escaped line break is no character.
        if (escaped === 13 && this.bytes[this.at + 1] === 10) this.at += 1;
      } else out.push(ESCAPES.get(escaped) ?? escaped);
    }
  }

  private hexString(): string {
    const end = this.bytes.indexOf(0x3e, this.at);
    if (end < 0) fail("pdf-structure-invalid");
    const hex = latin1(this.bytes.subarray(this.at + 1, end)).replace(/[\0\t\n\f\r ]/gu, "");
    if (!/^[0-9A-Fa-f]*$/u.test(hex)) fail("pdf-structure-invalid");
    this.at = end + 1;
    return (hex.length % 2 ? `${hex}0` : hex).replace(/../gu, (pair) =>
      String.fromCharCode(Number.parseInt(pair, 16)),
    );
  }
}
const ESCAPES = new Map([
  [0x6e, 10],
  [0x72, 13],
  [0x74, 9],
  [0x62, 8],
  [0x66, 12],
]);

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

function latin1(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 8192)
    out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

class Document {
  private readonly offsets = new Map<number, number>();
  private readonly objects = new Map<number, Value | Stream>();
  private readonly loading = new Set<number>();
  private inflated = 0;
  /** Form drawings and text runs so far, over every page. */
  forms = 0;
  runs = 0;
  readonly trailer: Dict;

  constructor(private readonly bytes: Uint8Array) {
    if (latin1(bytes.subarray(0, 5)) !== "%PDF-") fail("pdf-structure-invalid");
    const tail = latin1(bytes.subarray(Math.max(0, bytes.length - 2048)));
    const start = /startxref\s+(\d{1,10})\s+%%EOF\s*$/u.exec(tail);
    if (!start) fail("pdf-structure-invalid");
    this.trailer = this.readTable(Number(start![1]));
    // An incremental update could redefine any object; none was observed.
    if (this.trailer.has("Prev") || this.trailer.has("XRefStm")) fail("pdf-feature-unsupported");
    if (this.trailer.has("Encrypt")) fail("pdf-feature-unsupported");
  }

  private readTable(offset: number): Dict {
    const lexer = new Lexer(this.bytes, offset);
    const head = lexer.next();
    if (typeof head === "number") fail("pdf-feature-unsupported");
    if (!(head instanceof Operator) || head.name !== "xref") fail("pdf-structure-invalid");
    for (;;) {
      const first = lexer.next();
      if (first instanceof Operator && first.name === "trailer") {
        const trailer = lexer.next();
        return trailer instanceof Map ? trailer : fail("pdf-structure-invalid");
      }
      const count = lexer.next();
      if (!isIndex(first) || !isIndex(count)) return fail("pdf-structure-invalid");
      for (let id = first; id < first + count; id += 1) {
        const at = lexer.next();
        const generation = lexer.next();
        const kind = lexer.next();
        if (!isIndex(at) || !isIndex(generation) || !(kind instanceof Operator))
          return fail("pdf-structure-invalid");
        if (kind.name === "n") {
          if (generation !== 0 || this.offsets.has(id)) fail("pdf-structure-invalid");
          this.offsets.set(id, at);
        } else if (kind.name !== "f") fail("pdf-structure-invalid");
      }
    }
  }

  private load(id: number): Value | Stream {
    const known = this.objects.get(id);
    if (known !== undefined) return known;
    const offset = this.offsets.get(id);
    if (offset === undefined || this.loading.has(id)) return fail("pdf-structure-invalid");
    this.loading.add(id);
    const lexer = new Lexer(this.bytes, offset);
    const header = [lexer.next(), lexer.next(), lexer.next()];
    if (
      header[0] !== id ||
      header[1] !== 0 ||
      !(header[2] instanceof Operator) ||
      header[2].name !== "obj"
    )
      fail("pdf-structure-invalid");
    const value = lexer.next();
    if (value === undefined || value instanceof Operator) return fail("pdf-structure-invalid");
    const end = lexer.next();
    let loaded: Value | Stream = value;
    if (end instanceof Operator && end.name === "stream" && value instanceof Map) {
      if (this.bytes[lexer.at] === 13) lexer.at += 1;
      if (this.bytes[lexer.at] !== 10) fail("pdf-structure-invalid");
      const length = this.value(value.get("Length"));
      if (!isIndex(length)) return fail("pdf-structure-invalid");
      const data = this.bytes.subarray(lexer.at + 1, lexer.at + 1 + length);
      const after = new Lexer(this.bytes, lexer.at + 1 + length).next();
      if (data.length !== length || !(after instanceof Operator) || after.name !== "endstream")
        fail("pdf-structure-invalid");
      loaded = { dict: value, data };
    } else if (!(end instanceof Operator) || end.name !== "endobj") fail("pdf-structure-invalid");
    this.loading.delete(id);
    this.objects.set(id, loaded);
    return loaded;
  }

  /** `value` with a reference followed; never a stream. */
  value(value: Value | undefined): Value | undefined {
    if (!(value instanceof Ref)) return value;
    const loaded = this.load(value.id);
    if (isStream(loaded)) return fail("pdf-structure-invalid");
    return loaded instanceof Ref ? fail("pdf-structure-invalid") : loaded;
  }

  dict(value: Value | undefined): Dict {
    const resolved = this.value(value);
    return resolved instanceof Map ? resolved : fail("pdf-structure-invalid");
  }

  array(value: Value | undefined): Value[] {
    const resolved = this.value(value);
    return Array.isArray(resolved) ? resolved : fail("pdf-structure-invalid");
  }

  number(value: Value | undefined): number {
    const resolved = this.value(value);
    return typeof resolved === "number" ? resolved : fail("pdf-structure-invalid");
  }

  name(value: Value | undefined): string | undefined {
    const resolved = this.value(value);
    return resolved instanceof Name ? resolved.name : undefined;
  }

  stream(value: Value | undefined): Stream {
    if (!(value instanceof Ref)) return fail("pdf-structure-invalid");
    const loaded = this.load(value.id);
    return isStream(loaded) ? loaded : fail("pdf-structure-invalid");
  }

  content(stream: Stream): Uint8Array {
    const filter = this.value(stream.dict.get("Filter"));
    if (stream.dict.has("DecodeParms") || stream.dict.has("F")) fail("pdf-feature-unsupported");
    if (filter === undefined) return this.counted(stream.data);
    const names = Array.isArray(filter) ? filter.map((f) => this.name(f)) : [this.name(filter)];
    if (names.length !== 1 || names[0] !== "FlateDecode") fail("pdf-feature-unsupported");
    try {
      return this.counted(inflateSync(stream.data, { maxOutputLength: MAX_STREAM_BYTES }));
    } catch (error) {
      if (error instanceof PdfTextError) throw error;
      return fail(
        (error as { code?: string }).code === "ERR_BUFFER_TOO_LARGE"
          ? "pdf-limit-exceeded"
          : "pdf-structure-invalid",
      );
    }
  }

  private counted(data: Uint8Array): Uint8Array {
    this.inflated += data.length;
    if (this.inflated > MAX_TOTAL_BYTES) fail("pdf-limit-exceeded");
    return data;
  }
}

const isStream = (value: Value | Stream): value is Stream =>
  typeof value === "object" && value !== null && "data" in value;

/** Pages in reading order, each with the resources it inherits. */
function pagesOf(doc: Document): { page: Dict; resources: Dict }[] {
  const pages: { page: Dict; resources: Dict }[] = [];
  const seen = new Set<number>();
  const walk = (node: Value | undefined, inherited: Value | undefined, depth: number): void => {
    if (!(node instanceof Ref) || seen.has(node.id) || depth > MAX_NESTING)
      return fail("pdf-structure-invalid");
    seen.add(node.id);
    const dict = doc.dict(node);
    const resources = dict.get("Resources") ?? inherited;
    if (doc.name(dict.get("Type")) === "Pages") {
      for (const kid of doc.array(dict.get("Kids"))) walk(kid, resources, depth + 1);
      return;
    }
    if (doc.name(dict.get("Type")) !== "Page") fail("pdf-structure-invalid");
    if (pages.push({ page: dict, resources: doc.dict(resources) }) > MAX_PAGES)
      fail("pdf-limit-exceeded");
  };
  const root = doc.dict(doc.trailer.get("Root"));
  walk(root.get("Pages"), undefined, 0);
  const count = doc.number(doc.dict(root.get("Pages")).get("Count"));
  if (!pages.length || pages.length !== count) fail("pdf-structure-invalid");
  return pages;
}

interface Font {
  codeBytes: 1 | 2;
  /** The code's text and its advance in thousandths of the font size, null when unknown. */
  glyph(code: number): { text: string; width: number | null };
}

/** `UniJIS-UCS2-H`: the file states widths by glyph id, and not which id a code has. */
const UCS2_FONT: Font = {
  codeBytes: 2,
  glyph(code) {
    if (code < 0x20 || (code >= 0xd800 && code <= 0xf8ff) || code >= 0xfff0)
      return fail("pdf-glyph-unmapped");
    return { text: String.fromCharCode(code), width: null };
  },
};

/** A standard font: the file names it and states no widths. */
const ASCII_FONT: Font = {
  codeBytes: 1,
  glyph(code) {
    if (code < 0x20 || code > 0x7e) return fail("pdf-glyph-unmapped");
    return { text: String.fromCharCode(code), width: null };
  },
};

const utf16 = (bytes: string): string => {
  if (!bytes.length || bytes.length % 2) return fail("pdf-font-unsupported");
  let out = "";
  for (let i = 0; i < bytes.length; i += 2)
    out += String.fromCharCode(bytes.charCodeAt(i) * 256 + bytes.charCodeAt(i + 1));
  return out;
};

/** The `bfchar` and `bfrange` entries of a `ToUnicode` map of two-byte codes. */
function unicodeMap(source: Uint8Array): Map<number, string> {
  const map = new Map<number, string>();
  const lexer = new Lexer(source);
  const codeOf = (value: unknown): number =>
    typeof value === "string" && value.length === 2
      ? value.charCodeAt(0) * 256 + value.charCodeAt(1)
      : fail("pdf-font-unsupported");
  let pending: (Value | Operator)[] = [];
  for (let token = lexer.next(); token !== undefined; token = lexer.next()) {
    if (!(token instanceof Operator)) {
      pending.push(token);
      continue;
    }
    if (token.name === "endbfchar") {
      if (pending.length % 2) fail("pdf-font-unsupported");
      for (let i = 0; i < pending.length; i += 2) {
        const target = pending[i + 1];
        if (typeof target !== "string") return fail("pdf-font-unsupported");
        map.set(codeOf(pending[i]), utf16(target));
      }
    } else if (token.name === "endbfrange") {
      if (pending.length % 3) fail("pdf-font-unsupported");
      for (let i = 0; i < pending.length; i += 3) {
        const low = codeOf(pending[i]);
        const high = codeOf(pending[i + 1]);
        const target = pending[i + 2];
        if (high < low) fail("pdf-font-unsupported");
        if (Array.isArray(target)) {
          if (target.length !== high - low + 1) fail("pdf-font-unsupported");
          target.forEach((entry, index) => {
            if (typeof entry !== "string") return fail("pdf-font-unsupported");
            map.set(low + index, utf16(entry));
          });
        } else if (typeof target === "string") {
          const first = utf16(target);
          const last = first.charCodeAt(first.length - 1);
          // Only the last byte may run (PDF 32000-1, 9.10.3).
          if ((last & 0xff) + high - low > 0xff) fail("pdf-font-unsupported");
          for (let code = low; code <= high; code += 1)
            map.set(code, first.slice(0, -1) + String.fromCharCode(last + code - low));
        } else fail("pdf-font-unsupported");
      }
    }
    pending = [];
  }
  if (!map.size) fail("pdf-font-unsupported");
  return map;
}

function fontOf(doc: Document, value: Value | undefined): Font {
  const font = doc.dict(value);
  const encoding = doc.name(font.get("Encoding"));
  if (doc.name(font.get("Subtype")) === "Type1") {
    if (encoding !== "WinAnsiEncoding" || font.has("ToUnicode")) fail("pdf-font-unsupported");
    return ASCII_FONT;
  }
  if (doc.name(font.get("Subtype")) !== "Type0") fail("pdf-font-unsupported");
  if (encoding === "UniJIS-UCS2-H" && !font.has("ToUnicode")) return UCS2_FONT;
  if (encoding !== "Identity-H") fail("pdf-font-unsupported");
  const descendants = doc.array(font.get("DescendantFonts"));
  if (descendants.length !== 1) fail("pdf-font-unsupported");
  const descendant = doc.dict(descendants[0]);
  const fallback = descendant.has("DW") ? doc.number(descendant.get("DW")) : 1000;
  const widths = new Map<number, number>();
  const spans: { low: number; high: number; width: number }[] = [];
  const list = descendant.has("W") ? doc.array(descendant.get("W")) : [];
  for (let i = 0; i < list.length;) {
    const low = doc.number(list[i]);
    const second = doc.value(list[i + 1]);
    if (Array.isArray(second)) {
      second.forEach((width, index) => widths.set(low + index, doc.number(width)));
      i += 2;
    } else {
      const span = { low, high: doc.number(second), width: doc.number(list[i + 2]) };
      if (spans.push(span) > MAX_WIDTH_SPANS) fail("pdf-limit-exceeded");
      i += 3;
    }
  }
  const unicode = unicodeMap(doc.content(doc.stream(font.get("ToUnicode"))));
  return {
    codeBytes: 2,
    glyph(code) {
      const text = unicode.get(code);
      if (text === undefined || text === "\ufffd") return fail("pdf-glyph-unmapped");
      const width =
        widths.get(code) ?? spans.find((s) => code >= s.low && code <= s.high)?.width ?? fallback;
      return { text, width };
    },
  };
}

type Matrix = readonly [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2],
  m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2],
  m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4],
  m[4] * n[1] + m[5] * n[3] + n[5],
];

interface TextState {
  matrix: Matrix;
  font: Font | null;
  size: number;
  leading: number;
  /** `Tc`, added after every glyph. */
  spacing: number;
}

function drawnRuns(
  doc: Document,
  fonts: Map<number, Font>,
  content: Uint8Array,
  resources: Dict,
  base: Matrix,
  runs: PdfTextRun[],
  depth: number,
): void {
  if (depth > MAX_FORM_DEPTH) fail("pdf-limit-exceeded");
  const lexer = new Lexer(content);
  const saved: TextState[] = [];
  let state: TextState = { matrix: base, font: null, size: 0, leading: 0, spacing: 0 };
  let line: Matrix = IDENTITY;
  /** Null after a run of unknown width, until the next operator that sets a position. */
  let cursor: Matrix | null = IDENTITY;
  let operands: Value[] = [];
  const numbers = (count: number): number[] => {
    if (operands.length !== count || operands.some((o) => typeof o !== "number"))
      return fail("pdf-structure-invalid");
    return operands as number[];
  };
  const resource = (kind: string): Value | undefined => {
    const name = operands[0];
    if (!(name instanceof Name) || !resources.has(kind)) return fail("pdf-structure-invalid");
    return doc.dict(resources.get(kind)).get(name.name) ?? fail("pdf-structure-invalid");
  };
  const moveLine = (x: number, y: number): void => {
    line = multiply([1, 0, 0, 1, x, y], line);
    cursor = line;
  };
  const show = (parts: Value[]): void => {
    const { font } = state;
    if (!font) return fail("pdf-structure-invalid");
    let text = "";
    let advance: number | null = 0;
    for (const part of parts) {
      if (typeof part === "number") {
        if (advance !== null) advance -= (part / 1000) * state.size;
        continue;
      }
      if (typeof part !== "string" || part.length % font.codeBytes)
        return fail("pdf-font-unsupported");
      for (let i = 0; i < part.length; i += font.codeBytes) {
        const code =
          font.codeBytes === 1
            ? part.charCodeAt(i)
            : part.charCodeAt(i) * 256 + part.charCodeAt(i + 1);
        const glyph = font.glyph(code);
        text += glyph.text;
        advance =
          advance === null || glyph.width === null
            ? null
            : advance + (glyph.width / 1000) * state.size + state.spacing;
      }
    }
    // Its place would depend on the unknown width of the run before it.
    if (cursor === null) return fail("pdf-font-unsupported");
    const start = multiply(cursor, state.matrix);
    cursor = advance === null ? null : multiply([1, 0, 0, 1, advance, 0], cursor);
    const right = cursor === null ? null : multiply(cursor, state.matrix)[4];
    const size = state.size * Math.hypot(start[2], start[3]);
    if (text === "") return;
    doc.runs += 1;
    if (doc.runs > MAX_RUNS) fail("pdf-limit-exceeded");
    runs.push({ x: start[4], y: start[5], right, size, text });
  };
  for (let token = lexer.next(); token !== undefined; token = lexer.next()) {
    if (!(token instanceof Operator)) {
      operands.push(token);
      continue;
    }
    switch (token.name) {
      case "q":
        saved.push(state);
        break;
      case "Q":
        state = saved.pop() ?? fail("pdf-structure-invalid");
        break;
      case "cm":
        state = { ...state, matrix: multiply(numbers(6) as unknown as Matrix, state.matrix) };
        break;
      case "BT":
        line = IDENTITY;
        cursor = IDENTITY;
        break;
      case "Tf": {
        const font = resource("Font");
        if (!(font instanceof Ref) || typeof operands[1] !== "number")
          return fail("pdf-font-unsupported");
        let known = fonts.get(font.id);
        if (!known) fonts.set(font.id, (known = fontOf(doc, font)));
        state = { ...state, font: known, size: operands[1] };
        break;
      }
      case "TL":
        state = { ...state, leading: numbers(1)[0]! };
        break;
      case "Td":
        moveLine(...(numbers(2) as [number, number]));
        break;
      case "TD": {
        const [x, y] = numbers(2) as [number, number];
        state = { ...state, leading: -y };
        moveLine(x, y);
        break;
      }
      case "Tm":
        line = numbers(6) as unknown as Matrix;
        cursor = line;
        break;
      case "T*":
        moveLine(0, -state.leading);
        break;
      case "Tj":
        show(operands);
        break;
      case "TJ":
        show(Array.isArray(operands[0]) ? operands[0] : fail("pdf-structure-invalid"));
        break;
      case "Tc":
        state = { ...state, spacing: numbers(1)[0]! };
        break;
      // `Tw` moves one-byte codes only, whose widths are unknown here anyway.
      // Scaling, rise and the two combined show operators move glyphs in ways
      // not followed; an inline image has its own syntax.
      case "Ts":
        if (numbers(1)[0] !== 0) fail("pdf-feature-unsupported");
        break;
      case "Tz":
        if (numbers(1)[0] !== 100) fail("pdf-feature-unsupported");
        break;
      case "'":
      case '"':
      case "BI":
        return fail("pdf-feature-unsupported");
      case "Do": {
        const form = doc.stream(resource("XObject"));
        // An image draws no text; its count is not reported.
        if (doc.name(form.dict.get("Subtype")) !== "Form") break;
        doc.forms += 1;
        if (doc.forms > MAX_FORMS) fail("pdf-limit-exceeded");
        const matrix = form.dict.has("Matrix")
          ? doc.array(form.dict.get("Matrix")).map((n) => doc.number(n))
          : [...IDENTITY];
        if (matrix.length !== 6) fail("pdf-structure-invalid");
        drawnRuns(
          doc,
          fonts,
          doc.content(form),
          form.dict.has("Resources") ? doc.dict(form.dict.get("Resources")) : resources,
          multiply(matrix as unknown as Matrix, state.matrix),
          runs,
          depth + 1,
        );
        break;
      }
      default:
        break;
    }
    operands = [];
  }
}

/** Every text run of every page, in drawing order. */
export function readPdfTextRuns(bytes: Uint8Array): PdfTextRun[][] {
  const doc = new Document(bytes);
  const fonts = new Map<number, Font>();
  return pagesOf(doc).map(({ page, resources }) => {
    if (page.has("Rotate") && doc.number(page.get("Rotate")) !== 0) fail("pdf-feature-unsupported");
    const runs: PdfTextRun[] = [];
    if (!page.has("Contents")) return runs;
    const contents = doc.stream(page.get("Contents"));
    drawnRuns(doc, fonts, doc.content(contents), resources, IDENTITY, runs, 0);
    return runs;
  });
}
