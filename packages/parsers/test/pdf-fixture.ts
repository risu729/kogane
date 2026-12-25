import { deflateSync } from "node:zlib";

/** One string to draw: its left edge, baseline and size, in points. */
export interface DrawnText {
  x: number;
  y: number;
  size?: number;
  text: string;
  /**
   * `mapped` (the default) is the PRESTIA statements' font, the only one with
   * widths; `ucs2` and `ascii` are the ones SBI VC's monthly reports add.
   */
  font?: "mapped" | "ucs2" | "ascii";
}
export interface PdfOptions {
  /** Extra operators for every page, before its texts. */
  prelude?: string;
  /** Draw the last page's texts inside a form XObject. */
  lastPageAsForm?: boolean;
  /** Replace the font's encoding name. */
  encoding?: string;
  /** Characters left out of the `ToUnicode` map. */
  unmapped?: string;
  /** Extra entries of the trailer dictionary. */
  trailer?: string;
  /** Leave streams uncompressed and write this filter instead. */
  filter?: string;
}

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const hex = (value: number): string => value.toString(16).padStart(4, "0");
/** A literal string, with the characters escaped that would end or change it. */
const literal = (bytes: string): string =>
  `(${bytes
    .replace(/[()\\]/gu, "\\$&")
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")})`;
const ucs2 = (text: string): string =>
  Array.from({ length: text.length }, (_, i) => text.charCodeAt(i))
    .map((unit) => String.fromCharCode(unit >> 8, unit & 0xff))
    .join("");
/** Half-width glyphs are 500 thousandths wide and the rest 1000, as in the observed font. */
export const glyphWidth = (char: string): number => (/^[\x20-\x7e]$/u.test(char) ? 500 : 1000);
export const textWidth = (text: string, size = 9): number =>
  [...text].reduce((sum, char) => sum + (glyphWidth(char) / 1000) * size, 0);

/**
 * A PDF with the structure of the observed statements: a classic
 * cross-reference table, Flate streams, and one composite `Identity-H` font
 * whose glyph codes mean nothing without its `ToUnicode` map.
 */
export function buildPdf(pages: readonly DrawnText[][], options: PdfOptions = {}): Uint8Array {
  const chars = [...new Set(pages.flat().flatMap((drawn) => [...drawn.text]))];
  const code = new Map(chars.map((char, index) => [char, index + 1]));
  const objects: Uint8Array[] = [];
  const add = (body: string | Uint8Array): number =>
    objects.push(typeof body === "string" ? latin1(body) : body);
  const concat = (...parts: (string | Uint8Array)[]): Uint8Array =>
    Buffer.concat(parts.map((part) => (typeof part === "string" ? latin1(part) : part)));
  const stream = (entries: string, content: string): number => {
    const data = options.filter ? latin1(content) : deflateSync(latin1(content));
    return add(
      concat(
        `<<${entries}/Filter/${options.filter ?? "FlateDecode"}/Length ${data.length}>>\nstream\n`,
        data,
        "\nendstream",
      ),
    );
  };
  const mapped = chars.filter((char) => !options.unmapped?.includes(char));
  const toUnicode = stream(
    "",
    `1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${mapped.length} beginbfchar\n${mapped
      .map((char) => `<${hex(code.get(char)!)}> <${hex(char.charCodeAt(0))}>`)
      .join("\n")}\nendbfchar\n`,
  );
  const descendant = add(
    `<</Type/Font/Subtype/CIDFontType0/BaseFont/Synthetic/W[1[${chars.map(glyphWidth).join(" ")}]]>>`,
  );
  const font = add(
    `<</Type/Font/Subtype/Type0/BaseFont/Synthetic/Encoding/${options.encoding ?? "Identity-H"}/ToUnicode ${toUnicode} 0 R/DescendantFonts[${descendant} 0 R]>>`,
  );
  const ucs2Descendant = add(
    "<</Type/Font/Subtype/CIDFontType0/BaseFont/Synthetic/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 4>>/DW 1000/W[1[278]]>>",
  );
  const ucs2Font = add(
    `<</Type/Font/Subtype/Type0/BaseFont/Synthetic/Encoding/UniJIS-UCS2-H/DescendantFonts[${ucs2Descendant} 0 R]>>`,
  );
  const asciiFont = add("<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>");
  const shown = {
    mapped: (text: string) => `<${[...text].map((char) => hex(code.get(char)!)).join("")}>`,
    ucs2: (text: string) => literal(ucs2(text)),
    ascii: literal,
  };
  const names = { mapped: "F", ucs2: "U", ascii: "A" };
  const draw = (texts: readonly DrawnText[]): string =>
    texts
      .map(
        ({ x, y, size = 9, text, font: kind = "mapped" }) =>
          `BT\n/${names[kind]} ${size} Tf\n${x} ${y} Td\n${shown[kind](text)} Tj\nET\n`,
      )
      .join("");
  const fonts = `/Font<</F ${font} 0 R/U ${ucs2Font} 0 R/A ${asciiFont} 0 R>>`;
  const pageIds: number[] = [];
  const root = objects.length + pages.length * 3 + 1;
  pages.forEach((texts, index) => {
    const asForm = options.lastPageAsForm === true && index === pages.length - 1;
    const drawn = `${options.prelude ?? ""}\n${draw(texts)}`;
    const form = stream(
      `/Type/XObject/Subtype/Form/BBox[0 0 595 828]/Resources<<${fonts}>>`,
      asForm ? drawn : "",
    );
    const content = stream("", asForm ? "q\n1 0 0 1 0 0 cm\n/R Do\nQ\n" : drawn);
    pageIds.push(
      add(
        `<</Type/Page/Parent ${root} 0 R/MediaBox[0 0 595 828]/Resources<<${fonts}/XObject<</R ${form} 0 R>>>>/Contents ${content} 0 R>>`,
      ),
    );
  });
  add(`<</Type/Pages/Count ${pages.length}/Kids[${pageIds.map((id) => `${id} 0 R`).join(" ")}]>>`);
  const catalog = add(`<</Type/Catalog/Pages ${root} 0 R>>`);
  const parts: Uint8Array[] = [latin1("%PDF-1.4\n")];
  let at = parts[0]!.length;
  const offsets = objects.map((body, index) => {
    const start = at;
    const written = concat(`${index + 1} 0 obj\n`, body, "\nendobj\n");
    parts.push(written);
    at += written.length;
    return start;
  });
  parts.push(
    latin1(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join(
          "",
        )}trailer\n<</Size ${objects.length + 1}/Root ${catalog} 0 R${options.trailer ?? ""}>>\nstartxref\n${at}\n%%EOF\n`,
    ),
  );
  return new Uint8Array(Buffer.concat(parts));
}
