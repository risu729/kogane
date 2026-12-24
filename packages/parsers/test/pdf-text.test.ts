import { describe, expect, test } from "bun:test";
import { PdfTextError, readPdfTextRuns } from "../src/pdf-text.ts";
import { buildPdf, type PdfOptions } from "./pdf-fixture.ts";

const PAGES = [
  [
    { x: 32.4, y: 700, size: 14, text: "合成の見出し" },
    { x: 189.9, y: 626.3, text: "         1,234.50" },
  ],
  [{ x: 40, y: 500, text: "(a)\\ 二頁" }],
];
const codeOf = (bytes: Uint8Array): string => {
  try {
    readPdfTextRuns(bytes);
  } catch (error) {
    if (error instanceof PdfTextError) return error.code;
    throw error;
  }
  return "read";
};
const built = (options: PdfOptions): string => codeOf(buildPdf(PAGES, options));
const edited = (from: string, to: string): Uint8Array => {
  const text = Buffer.from(buildPdf(PAGES)).toString("latin1");
  expect(text).toContain(from);
  return new Uint8Array(Buffer.from(text.replace(from, to), "latin1"));
};

describe("readPdfTextRuns", () => {
  test("gives every drawn string with its edges, page by page", () => {
    const pages = readPdfTextRuns(buildPdf(PAGES));
    expect(pages.map((runs) => runs.map((run) => run.text))).toEqual([
      ["合成の見出し", "         1,234.50"],
      ["(a)\\ 二頁"],
    ]);
    const [heading, amount] = pages[0]!;
    expect(heading).toMatchObject({ x: 32.4, y: 700, size: 14 });
    expect(heading!.right).toBeCloseTo(32.4 + 6 * 14, 6);
    // Seventeen half-width glyphs, the padding included.
    expect(amount!.right).toBeCloseTo(189.9 + 17 * 4.5, 6);
  });

  test("follows form XObjects, the graphics matrix and character spacing", () => {
    expect(readPdfTextRuns(buildPdf(PAGES, { lastPageAsForm: true }))[1]![0]).toMatchObject({
      x: 40,
      y: 500,
      text: "(a)\\ 二頁",
    });
    const moved = readPdfTextRuns(buildPdf(PAGES, { prelude: "2 0 0 2 10 20 cm 1 Tc" }))[1]![0]!;
    expect(moved).toMatchObject({ x: 90, y: 1020, size: 18 });
    // Five half-width and two full-width glyphs, each followed by one unit.
    expect(moved.right).toBeCloseTo(90 + 2 * (5 * 4.5 + 2 * 9 + 7), 6);
  });

  test("reads UCS-2 and ASCII fonts without a ToUnicode map, whose widths are unknown", () => {
    const texts = ["評価レート（円）", "1,234.5", "(\\)", "\u0a0d\u0d0a\u285c"];
    const page = texts.map((text, index) => ({
      x: 35,
      y: 700 - index * 10,
      text,
      font: "ucs2" as const,
    }));
    const [runs] = readPdfTextRuns(
      buildPdf([[...page, { x: 542.6, y: 820.6, text: "(1/ 4)", font: "ascii" }]]),
    );
    expect(runs!.map((run) => run.text)).toEqual([...texts, "(1/ 4)"]);
    expect(runs![0]).toMatchObject({ x: 35, y: 700, right: null });
    expect(runs!.every((run) => run.right === null)).toBe(true);
  });

  test("refuses a character outside those fonts, and a place that needs an unknown width", () => {
    const drawn = (text: string, font: "ucs2" | "ascii", prelude = "") =>
      codeOf(buildPdf([[{ x: 35, y: 700, text, font }]], { prelude }));
    expect(drawn("", "ucs2")).toBe("read");
    for (const text of ["\u0009", "\ud842\udfb7", "\ue000", "\ufffd"])
      expect(drawn(text, "ucs2")).toBe("pdf-glyph-unmapped");
    expect(drawn("\u00a5", "ascii")).toBe("pdf-glyph-unmapped");
    expect(drawn("a", "ucs2", "BT /U 8 Tf (\\000a) Tj ET")).toBe("read");
    expect(drawn("a", "ucs2", "BT /U 8 Tf (\\000a) Tj (\\000b) Tj ET")).toBe(
      "pdf-font-unsupported",
    );
    expect(drawn("a", "ucs2", "BT /U 8 Tf (abc) Tj ET")).toBe("pdf-font-unsupported");
  });

  test("refuses what it doesn't read instead of skipping it", () => {
    expect(built({ encoding: "WinAnsiEncoding" })).toBe("pdf-font-unsupported");
    expect(built({ unmapped: "合" })).toBe("pdf-glyph-unmapped");
    expect(built({ filter: "LZWDecode" })).toBe("pdf-feature-unsupported");
    expect(built({ trailer: "/Encrypt 1 0 R" })).toBe("pdf-feature-unsupported");
    expect(built({ trailer: "/Prev 9" })).toBe("pdf-feature-unsupported");
    expect(built({ prelude: "50 Tz" })).toBe("pdf-feature-unsupported");
    expect(built({ prelude: "Q" })).toBe("pdf-structure-invalid");
    // Work is bounded, not only bytes: a long string is read, endless forms are not.
    expect(built({ prelude: `(${"a".repeat(1_000_000)}) pop` })).toBe("read");
    expect(built({ prelude: "/R Do\n".repeat(10_001) })).toBe("pdf-limit-exceeded");
  });

  test("refuses a damaged file", () => {
    const whole = buildPdf(PAGES);
    expect(codeOf(new Uint8Array())).toBe("pdf-structure-invalid");
    expect(codeOf(whole.subarray(0, whole.length - 200))).toBe("pdf-structure-invalid");
    expect(codeOf(edited("/Count 2", "/Count 3"))).toBe("pdf-structure-invalid");
    expect(codeOf(edited("/Type/Catalog", "/Type/Catalo("))).toBe("pdf-structure-invalid");
    // A page tree that names itself must end, not recurse.
    const kids = /\/Kids\[(\d+) 0 R/u.exec(Buffer.from(whole).toString("latin1"))![1]!;
    const root = /\/Parent (\d+) 0 R/u.exec(Buffer.from(whole).toString("latin1"))![1]!;
    expect(codeOf(edited(`/Kids[${kids} 0 R`, `/Kids[${root} 0 R`))).toBe("pdf-structure-invalid");
  });
});
