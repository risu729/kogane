import type { Target } from "./inquiry";

/** Runs in the member page. Keep the function self contained. Return only
 * the small labelled view, never HTML, link attributes or credentials. */
export function readInquiry(target: Target): unknown {
  // Method syntax keeps the serialized function independent of the
  // bundler's Worker-only helper for retaining local function names.
  const { unsupported, text, compact, shown, one, tableFor, readTable, assertNoContinuation } = {
    unsupported(): never {
      throw new Error("epos-inquiry-unsupported");
    },
    text(element: Element): string {
      if (!(element instanceof HTMLElement) || !element.getClientRects().length) unsupported();
      const value = (element as HTMLElement).innerText.trim().replace(/\s+/gu, " ");
      if (value.length > 512) unsupported();
      return value;
    },
    compact(element: Element): string {
      return text(element).replace(/\s+/gu, "");
    },
    shown(root: Document | Element, selector: string): Element[] {
      return Array.from(root.querySelectorAll(selector)).filter(
        (e) => e.getClientRects().length !== 0,
      );
    },
    one(root: Document | Element, selector: string): Element {
      const found = shown(root, selector);
      return found.length === 1 ? found[0]! : unsupported();
    },
    tableFor(header: string): Element {
      const tables = shown(document, "table.table01").filter(
        (table) =>
          Array.from(table.querySelector("tr")?.children ?? []).filter(
            (th) => th.tagName === "TH" && compact(th) === header,
          ).length === 1,
      );
      return tables.length === 1 ? tables[0]! : unsupported();
    },
    readTable(
      table: Element,
      width: number,
      allowEmpty: boolean,
    ): { headers: string[]; rows: string[][] } {
      const rows = Array.from(table.querySelectorAll("tr"));
      if (rows.length < 2 || rows.length > 1001) unsupported();
      const cells = rows.map((row, index) => {
        const items = Array.from(row.children);
        if (items.some((item) => item.tagName !== (index === 0 ? "TH" : "TD"))) unsupported();
        if (
          allowEmpty &&
          index === 1 &&
          items.length === 1 &&
          rows.length === 2 &&
          items[0]!.getAttribute("colspan") === String(width) &&
          compact(items[0]!) === "ご利用履歴はございません。"
        )
          return ["ご利用履歴はございません。"];
        if (
          items.length !== width ||
          items.some(
            (e) =>
              e.hasAttribute("rowspan") ||
              (e.hasAttribute("colspan") && e.getAttribute("colspan") !== "1"),
          )
        )
          unsupported();
        return items.map((item, column) =>
          index !== 0 && column === 1 && allowEmpty ? text(item) : compact(item),
        );
      });
      return { headers: cells[0]!, rows: cells.slice(1) };
    },
    assertNoContinuation(): void {
      if (
        shown(document, "a,button").some((e) =>
          /^(?:次へ|次の\d+件|次のページ|もっと見る|さらに表示)$/u.test(compact(e)),
        )
      )
        unsupported();
    },
  };
  switch (target.dataset) {
    case "monthly-usage": {
      const { selected } = {
        selected(field: string): string {
          const select = one(document, `select[name="monthSelectTagsDate${field}"]`);
          if (!(select instanceof HTMLSelectElement)) return unsupported();
          const choice = select.selectedOptions.item(0);
          if (!choice || choice.disabled) return unsupported();
          const label = choice.text.trim();
          if (
            field === "Year"
              ? !/^\d{4}$/u.test(choice.value) || label !== choice.value + "年"
              : !/^(?:0[1-9]|1[0-2])$/u.test(choice.value) || label !== Number(choice.value) + "月"
          )
            unsupported();
          return choice.value;
        },
      };
      const month = `${selected("Year")}-${selected("Month")}`;
      if (month !== target.month || compact(one(document, "h1.heading01")) !== "月別ご利用履歴照会")
        unsupported();
      assertNoContinuation();
      const tables = shown(document, ".js-moreTblWrap table.table01.narrow");
      if (tables.length !== 2) unsupported();
      return {
        month,
        shopping: readTable(tables[0]!, 7, true),
        cashAdvances: readTable(tables[1]!, 6, true),
      };
    }
    case "payments": {
      const table = tableFor("今回お支払い分");
      const rows = Array.from(table.querySelectorAll("tr"));
      const { read } = {
        read(index: number): string[] {
          const row = rows[index];
          if (
            !row ||
            row.children.length !== 3 ||
            Array.from(row.children).some(
              (cell) =>
                cell.tagName !== (index === 0 ? "TH" : "TD") ||
                cell.hasAttribute("rowspan") ||
                cell.hasAttribute("colspan"),
            )
          )
            return unsupported();
          return Array.from(row.children).map((cell) =>
            compact(cell).replace(/お引落し日(?=\d)/u, "お引落し日 "),
          );
        },
      };
      return { columns: read(0), dates: read(1), amounts: read(2) };
    }
    case "payment-history": {
      assertNoContinuation();
      return readTable(tableFor("お支払日"), 4, false);
    }
    case "points": {
      const labels = shown(document, ".refColL").filter((e) => compact(e) === "現在のポイント残高");
      const balance = labels[0]?.nextElementSibling;
      if (labels.length !== 1 || !balance?.classList.contains("refColR")) return unsupported();
      const triggers = shown(document, ".point-toggle-wrap .point-toggle-trigger");
      if (triggers.length !== 6) unsupported();
      return {
        label: compact(labels[0]!),
        balance: compact(balance),
        months: triggers.map((row) => ({
          month: compact(one(row, ".point-date")),
          credit: compact(one(row, ".point-increase")),
          debit: compact(one(row, ".point-decrease")),
        })),
      };
    }
    case "prepaid-balance": {
      const labels = shown(document, "table.mc37table th").filter((e) =>
        compact(e).startsWith("現在の残高("),
      );
      const balance = labels[0]?.nextElementSibling;
      if (labels.length !== 1 || balance?.tagName !== "TD") return unsupported();
      return { label: compact(labels[0]!), balance: compact(balance) };
    }
  }
}
