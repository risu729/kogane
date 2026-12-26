import { describe, expect, test } from "bun:test";
import { SonyBankError } from "../src/diagnostics";
import {
  CookieBag,
  checkedCredential,
  sanitizeWalletHtml,
  selectedWalletMonth,
  splitSetCookie,
  validateHistoryPage,
  walletMonths,
} from "../src/sony-bank";

describe("Sony Bank credential", () => {
  test("accepts only the captured field shape", () => {
    expect(
      checkedCredential({ branchNum: "001", accountNum: "1234567", loginPwd: "secret" }),
    ).toEqual({ branchNum: "001", accountNum: "1234567", loginPwd: "secret" });
    for (const changed of [
      { branchNum: undefined },
      { branchNum: "01" },
      { accountNum: "0011234567" },
      { loginPwd: "" },
    ])
      expect(() =>
        checkedCredential({
          branchNum: "001",
          accountNum: "1234567",
          loginPwd: "secret",
          ...changed,
        }),
      ).toThrow();
    expect(() => checkedCredential(null)).toThrow();
  });
});
describe("Sony Bank cookie handling", () => {
  test("does not split the comma inside Expires", () => {
    expect(
      splitSetCookie("FSID=a; Expires=Mon, 31 Aug 2026 00:00:00 GMT; Path=/, ct1=b; Path=/"),
    ).toHaveLength(2);
  });

  test("keeps cookie names without exposing values", () => {
    const headers = new Headers({
      "set-cookie": "FSID=a; Path=/, ct1=b; Path=/",
    });
    const jar = new CookieBag();
    jar.absorb(headers);
    expect(jar.names()).toEqual(["FSID", "ct1"]);
    expect(jar.header()).toContain("FSID=a");
  });
});

describe("Sony Bank WALLET HTML", () => {
  test("extracts months without retaining session values", () => {
    const html = `
      <form name="nablarch_form3" method="post">
        <select name="W131301.referenceDate">
          <option value="20260831">2026年8月(当月分)</option>
          <option value="20260731">2026年7月</option>
        </select>
        <input type="hidden" name="nablarch_hidden" value="secret">
      </form>
      <a href="/p/example;jsessionid=session.WEB01">明細</a>
    `;
    expect(walletMonths(html)).toEqual([
      { value: "20260831", label: "2026年8月(当月分)", submitName: "nablarch_form3_1" },
      { value: "20260731", label: "2026年7月", submitName: "nablarch_form3_2" },
    ]);
    const sanitized = sanitizeWalletHtml(html);
    expect(sanitized).not.toContain("session.WEB01");
    expect(sanitized).not.toContain('value="secret"');
  });

  test("does not double-decode month labels", () => {
    const html = `
      <form name="nablarch_form3">
        <select name="W131301.referenceDate">
          <option value="20260831">A&amp;quot;B</option>
        </select>
      </form>
    `;
    expect(walletMonths(html)[0]?.label).toBe("A&quot;B");
  });

  // The live menu's shape on 2026-12-23: a disabled option without a value,
  // then each month with an id and one explicit selection.
  const menu = (options: string) =>
    `<form name="nablarch_form3"><select name="W131301.referenceDate">${options}</select></form>`;
  const liveMonth = (value: string, position: number, selected = false) =>
    `<option id="W131301_referenceDate${position}" value="${value}"${selected ? ' selected="selected"' : ""}>${value}</option>`;
  const PLACEHOLDER = '<option disabled="disabled">Choose</option>';

  test("reads the live menu across a year boundary and binds later pages to it", () => {
    const initial = menu(PLACEHOLDER + liveMonth("20270131", 1, true) + liveMonth("20261231", 2));
    const next = menu(PLACEHOLDER + liveMonth("20270131", 1) + liveMonth("20261231", 2, true));
    const months = walletMonths(initial);
    expect(months.map(({ value, submitName }) => [value, submitName])).toEqual([
      ["20270131", "nablarch_form3_1"],
      ["20261231", "nablarch_form3_2"],
    ]);
    expect(selectedWalletMonth(initial, months)).toBe("20270131");
    expect(selectedWalletMonth(next, months)).toBe("20261231");
    // The same months under another date, or a menu that moved on by a month.
    expect(selectedWalletMonth(next.replaceAll("20270131", "20270130"), months)).toBeNull();
    expect(
      selectedWalletMonth(
        menu(PLACEHOLDER + liveMonth("20270228", 1) + liveMonth("20270131", 2, true)),
        months,
      ),
    ).toBeNull();
  });

  test("refuses ambiguous selections, invalid options and gaps before claiming any months", () => {
    const september = liveMonth("20260930", 1);
    for (const options of [
      "",
      PLACEHOLDER,
      september + '<option selected value="">Choose</option>',
      PLACEHOLDER.replace("<option ", '<option selected="selected" ') + september,
      '<option value="">Choose</option>' + september,
      PLACEHOLDER + PLACEHOLDER + liveMonth("20260930", 1, true),
      september + '<option selected value="unknown">Unknown</option>',
      september + '<option value="20260832">Invalid date</option>',
      september + '<option value="20261331">Invalid month</option>',
      september + '<option value="20260901">Duplicate month</option>',
      september + '<option value="20260731">Missing middle month</option>',
      september + '<option value="20260831" disabled>Disabled month</option>',
      september + '<option value="20260831">Missing end tag',
      liveMonth("20260930", 1, true) + liveMonth("20260831", 2, true),
    ]) {
      expect(walletMonths(menu(options))).toEqual([]);
      expect(selectedWalletMonth(menu(options))).toBeNull();
    }
    const twoSelects = menu(september).replace(
      "</form>",
      '<select name="W131301.referenceDate"></select></form>',
    );
    expect(walletMonths(twoSelects)).toEqual([]);
  });

  test("without an explicit selection the first enabled option is the selected one", () => {
    const options = PLACEHOLDER + liveMonth("20260930", 1) + liveMonth("20260831", 2);
    expect(selectedWalletMonth(menu(options))).toBe("20260930");
  });

  test("accepts fifteen consecutive months including leap day but never a sixteenth", () => {
    const html = (count: number) => {
      const options = Array.from({ length: count }, (_, index) => {
        const value = new Date(Date.UTC(2025, 4 - index, 0))
          .toISOString()
          .slice(0, 10)
          .replaceAll("-", "");
        return `<option value="${value}">Month</option>`;
      });
      return menu(options.join(""));
    };
    expect(walletMonths(html(15))).toHaveLength(15);
    expect(walletMonths(html(15)).at(-1)?.value).toBe("20240229");
    expect(walletMonths(html(16))).toEqual([]);
  });

  test("identifies the actual selected month, including HTML default selection", () => {
    const explicit = `
      <form name="nablarch_form3"><select name="W131301.referenceDate">
        <option value="20260831">August</option>
        <option selected="selected" value="20260731">July</option>
      </select></form>
    `;
    expect(selectedWalletMonth(explicit)).toBe("20260731");
    expect(selectedWalletMonth(explicit.replace(' selected="selected"', ""))).toBe("20260831");
    expect(
      selectedWalletMonth(
        explicit.replace('<option value="20260831">', '<option selected value="20260831">'),
      ),
    ).toBeNull();
  });
});

describe("Sony Bank history pagination", () => {
  test("accepts exact pages and rejects total changes and short pages", () => {
    const first = validateHistoryPage(
      {
        transactionHistInfo: [{}, {}, {}],
        countCnt: "4",
      },
      0,
      null,
    );
    expect(first).toEqual({ rowCount: 3, total: 4, terminal: false });
    expect(
      validateHistoryPage(
        {
          transactionHistInfo: [{}],
          countCnt: 4,
        },
        1,
        first.total,
      ),
    ).toEqual({ rowCount: 1, total: 4, terminal: true });
    expect(() =>
      validateHistoryPage(
        {
          transactionHistInfo: [{}],
          countCnt: 5,
        },
        1,
        first.total,
      ),
    ).toThrow(expect.objectContaining({ reason: "history_pagination_total_changed" }));
    expect(() =>
      validateHistoryPage(
        {
          transactionHistInfo: [{}],
          countCnt: 4,
        },
        0,
        null,
      ),
    ).toThrow(expect.objectContaining({ reason: "history_pagination_length_mismatch" }));
    expect(() => validateHistoryPage({ countCnt: 0 }, 0, null)).toThrow(SonyBankError);
    expect(() =>
      validateHistoryPage(
        { countCnt: 3, returnCnt: 2, transactionHistInfo: [{}, {}, {}] },
        0,
        null,
      ),
    ).toThrow(expect.objectContaining({ reason: "history_pagination_length_mismatch" }));
  });
});
