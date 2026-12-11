// How many accounts a debit's source account can mean (ADR 0139's shadow
// amendment): one for a reference that names one account; for SMBC's scope
// reference, what the confirmed connection reviews pinning it list in its
// currency. Every value is synthetic.
import { expect, test } from "bun:test";
import { debitAccountMeaning } from "../src/query/card-setting-automation.ts";

const YEN = "smbc-bank:ordinary-yen";
const AUD = "smbc-bank:ordinary-foreign-aud";
const reviews = (...lists: { sourceId: string; references: string[] }[]) =>
  new Map(
    lists.map((list, n) => [
      "producer\nconnection-" + String(n),
      { sourceId: list.sourceId, references: new Set(list.references) },
    ]),
  );

test("a reference that names one account means one account, without a review", () => {
  expect(debitAccountMeaning("sbi-shinsei-bank", "sbi-shinsei:000000000000001", reviews())).toBe(
    "one",
  );
  expect(debitAccountMeaning("mizuho-bank", "mizuho-bank:ordinary:123-1234567", reviews())).toBe(
    "one",
  );
});

test("SMBC's scope reference needs a review that pins it", () => {
  expect(debitAccountMeaning("smbc-bank", YEN, reviews())).toBe("unreviewed");
  // A review of another source, or one that pins only another account, is not its login's.
  expect(
    debitAccountMeaning("smbc-bank", YEN, reviews({ sourceId: "prestia", references: [YEN] })),
  ).toBe("unreviewed");
  expect(
    debitAccountMeaning("smbc-bank", YEN, reviews({ sourceId: "smbc-bank", references: [AUD] })),
  ).toBe("unreviewed");
});

test("a review that pins one yen account (and an AUD one) means one; another possible yen account makes it several", () => {
  expect(
    debitAccountMeaning(
      "smbc-bank",
      YEN,
      reviews({ sourceId: "smbc-bank", references: [YEN, AUD] }),
    ),
  ).toBe("one");
  // A pinned reference whose currency is not read could be a second yen account.
  expect(
    debitAccountMeaning(
      "smbc-bank",
      YEN,
      reviews(
        { sourceId: "smbc-bank", references: [YEN] },
        { sourceId: "smbc-bank", references: [YEN, "smbc-bank:synthetic-second"] },
      ),
    ),
  ).toBe("several");
});
