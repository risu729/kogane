import { expect, test } from "bun:test";
import {
  mailboxJson,
  mailboxInventory,
  mailboxDetail,
  mailboxPdfFields,
  mailboxDetailFields,
  mailboxDocumentIdentity,
  assertSupportedMailboxRow,
  MAX_MAILBOX_ROWS,
  ContractRefusal,
  type MailboxRow,
} from "../src/mailbox-contract";
import {
  mailboxRow,
  mailboxList,
  mailboxSummary,
  mailboxDetailFixture,
  mailboxEnvelope,
} from "./mailbox-fixture";

test("corroborates the complete current list, preserving provider strings verbatim", () => {
  const rows = [mailboxRow(), mailboxRow("synthetic-sequence-2")];
  const inventory = mailboxInventory(mailboxList(rows), mailboxSummary(2));
  expect(inventory).toEqual({ rows, total: 2 });
  expect(inventory.rows[0]!.sTypeCd).toBe(" ");
  expect(mailboxInventory(mailboxList([]), mailboxSummary(0))).toEqual({ rows: [], total: 0 });
});

test("refuses incomplete totals, duplicate identity and unknown fields", () => {
  const badRows = [
    [mailboxRow(), mailboxRow()],
    [{ ...mailboxRow(), sBaseDate: "20990230" }],
    [{ ...mailboxRow(), sName: null }],
    [{ ...mailboxRow(), accessToken: "SYNTHETIC_SENTINEL" }],
  ];
  for (const rows of badRows)
    expect(() => mailboxInventory(mailboxList(rows), mailboxSummary(rows.length))).toThrow();
  expect(() => mailboxInventory({ ...mailboxList(), allCountKen: 2 }, mailboxSummary(2))).toThrow(
    "sbi_mailbox_inventory_incomplete",
  );
  expect(() => mailboxInventory(mailboxList([]), mailboxSummary(1))).toThrow(
    "sbi_mailbox_inventory_incomplete",
  );
  expect(() => mailboxInventory(mailboxList(), { ...mailboxSummary(), code: "OTHER" })).toThrow(
    "sbi_mailbox_response_unobserved",
  );
  expect(() => mailboxInventory(mailboxList(), { ...mailboxSummary(), summaryList: [] })).toThrow(
    "sbi_mailbox_inventory_incomplete",
  );
  expect(() =>
    mailboxInventory(mailboxList(), {
      ...mailboxSummary(),
      summaryList: [
        { busiSys: "other", userTokuteiId: "synthetic-user", kofuKensu: 1, mikaifuKensu: 0 },
      ],
    }),
  ).toThrow("sbi_mailbox_inventory_incomplete");
});

test("a well-formed list beyond the terminal's unit capacity has its own closed code", () => {
  const rows = (count: number) =>
    Array.from({ length: count }, (_, index) => mailboxRow(`synthetic-${index}`));
  const over = rows(MAX_MAILBOX_ROWS + 1);
  expect(() => mailboxInventory(mailboxList(over), mailboxSummary(over.length))).toThrow(
    "sbi_mailbox_rows_over_bound",
  );
  // A declared total or an issued group count past the bound names the same
  // limit even when the returned list itself would fit.
  const fits = rows(MAX_MAILBOX_ROWS);
  expect(() =>
    mailboxInventory(
      { ...mailboxList(fits), allCountKen: MAX_MAILBOX_ROWS + 1 },
      mailboxSummary(fits.length),
    ),
  ).toThrow("sbi_mailbox_rows_over_bound");
  expect(() => mailboxInventory(mailboxList(fits), mailboxSummary(MAX_MAILBOX_ROWS + 1))).toThrow(
    "sbi_mailbox_rows_over_bound",
  );
  // Groups that each fit but together issue more than the bound name it too.
  const group = { busiSys: "synthetic-business", mikaifuKensu: 0 };
  const split = mailboxEnvelope({
    summaryList: [
      { ...group, userTokuteiId: "synthetic-user", kofuKensu: MAX_MAILBOX_ROWS },
      { ...group, userTokuteiId: "synthetic-other-user", kofuKensu: 1 },
    ],
  });
  expect(() => mailboxInventory(mailboxList(fits), split)).toThrow("sbi_mailbox_rows_over_bound");
  // Malformed counts and lists are still unobserved shapes, not a bound.
  for (const allCountKen of [-1, 1.5, "1"])
    expect(() => mailboxInventory({ ...mailboxList(), allCountKen }, mailboxSummary())).toThrow(
      "sbi_mailbox_response_unobserved",
    );
  expect(() => mailboxInventory({ ...mailboxList(), outlist: {} }, mailboxSummary())).toThrow(
    "sbi_mailbox_response_unobserved",
  );
});

test("retains metadata for unknown kinds and makes support refusal local to that document", () => {
  const rows = [mailboxRow(), { ...mailboxRow("synthetic-other"), sCd: "UNOBSERVED_KIND" }];
  const inventory = mailboxInventory(mailboxList(rows), mailboxSummary(2));
  expect(inventory.rows).toEqual(rows);
  expect(() => assertSupportedMailboxRow(inventory.rows[0]!)).not.toThrow();
  expect(() => assertSupportedMailboxRow(inventory.rows[1]!)).toThrow(
    "sbi_mailbox_document_unobserved",
  );
  expect(() => assertSupportedMailboxRow({ ...inventory.rows[0]!, sTypeCd: "" })).toThrow(
    "sbi_mailbox_document_unobserved",
  );
});

test("audits original JSON before a duplicate private field or rounded count can disappear", () => {
  const original = JSON.stringify(mailboxList());
  const bytes = (value: string) => new TextEncoder().encode(value);
  expect(mailboxJson(bytes(original))).toEqual(mailboxList());
  for (const value of [
    '{"outlist":{"accessToken":"SYNTHETIC_SENTINEL"},' + original.slice(1),
    '{"outl\\u0069st":{"accessToken":"SYNTHETIC_SENTINEL"},' + original.slice(1),
    original.replace('"allCountKen":1', '"allCountKen":1.00000000000000000001'),
    original.replace('"allCountKen":1', '"allCountKen":9007199254740993'),
    original.replace('"allCountKen":1', '"allCountKen":1.0.0'),
    " ".repeat(2 * 1024 * 1024 + 1),
  ])
    expect(() => mailboxJson(bytes(value))).toThrow("sbi_mailbox_response_unobserved");
});

test("constructs the witnessed PDF form from the sole detail file without trimming type or splitting ids", () => {
  const row = mailboxInventory(mailboxList(), mailboxSummary()).rows[0]!;
  const detail = mailboxDetail(mailboxDetailFixture());
  expect(mailboxDetail({ ...mailboxDetailFixture(), torizanKbn: null })).toEqual(detail);
  expect(mailboxDetail({ ...mailboxDetailFixture(), tsuchiInfoKinfo: null })).toEqual(detail);
  expect(mailboxDetailFields(row)).toEqual({
    userTokuteiId: "synthetic-user",
    sCd: "FR81011D02",
    sBaseDate: "20990101",
    sCdSeq: "synthetic-sequence-1",
    saveYmd: "synthetic-save",
  });
  expect(mailboxPdfFields(row, detail)).toEqual({
    userTokuteiId: "synthetic-user",
    sCd: "FR81011D02",
    sBaseDate: "20990101",
    sCdSeq: "synthetic-sequence-1",
    saveYmd: "synthetic-save",
    sTypeCd: " ",
    sIntFileIds: "synthetic-detail-file",
    xmlPreviewFlg: "0",
  });
  for (const files of [
    [],
    [detail.kofuDetailList[0], detail.kofuDetailList[0]],
    [{ sOriFileId: "synthetic.zip", sIntFileId: "synthetic" }],
  ])
    expect(() => mailboxDetail({ ...mailboxDetailFixture(), kofuDetailList: files })).toThrow(
      "sbi_mailbox_document_unobserved",
    );
  expect(() => mailboxDetail({ ...mailboxDetailFixture(), sTypeCd: "" })).toThrow(
    "sbi_mailbox_document_unobserved",
  );
  expect(() => mailboxDetail({ ...mailboxDetailFixture(), token: "SYNTHETIC_SENTINEL" })).toThrow(
    "sbi_mailbox_response_unobserved",
  );
});

test("same kind and date keep distinct stable document identities across mutable read-state changes", async () => {
  const first = mailboxRow() as MailboxRow;
  const next = mailboxRow("synthetic-sequence-2") as MailboxRow;
  const identity = await mailboxDocumentIdentity(first);
  const other = await mailboxDocumentIdentity(next);
  expect(other.kind).toBe(identity.kind);
  expect(other.identity).not.toBe(identity.identity);
  expect(
    await mailboxDocumentIdentity({ ...first, readSts: "changed", kofuInfoKtitle: "corrected" }),
  ).toEqual(identity);
  expect(JSON.stringify(identity)).not.toContain("synthetic");
  expect(JSON.stringify(identity)).not.toContain(first.sCd);
});

test("a refused inventory names the contract part it departed from, never a key or value", () => {
  const rule = (list: unknown, summary: unknown) => {
    try {
      mailboxInventory(list, summary);
    } catch (error) {
      expect(error).toBeInstanceOf(ContractRefusal);
      const { code, rule, count } = error as ContractRefusal;
      expect((error as Error).message).toBe(code);
      return count === undefined ? { code, rule } : { code, rule, count };
    }
    throw new Error("accepted");
  };
  const unobserved = "sbi_mailbox_response_unobserved";
  const incomplete = "sbi_mailbox_inventory_incomplete";
  const { allCountKen: _, ...listWithoutTotal } = mailboxList() as Record<string, unknown>;
  for (const [list, summary, expected] of [
    [
      { ...mailboxList(), syntheticSecret: "x" },
      mailboxSummary(),
      { code: unobserved, rule: "list-envelope-keys", count: 6 },
    ],
    [
      listWithoutTotal,
      mailboxSummary(),
      { code: unobserved, rule: "list-envelope-keys", count: 4 },
    ],
    [
      { ...mailboxList(), code: "synthetic-secret" },
      mailboxSummary(),
      { code: unobserved, rule: "list-envelope-status" },
    ],
    [
      mailboxList(),
      { ...mailboxSummary(), code: "synthetic-secret" },
      { code: unobserved, rule: "summary-envelope-status" },
    ],
    [
      mailboxList(),
      mailboxEnvelope({}),
      { code: unobserved, rule: "summary-envelope-keys", count: 3 },
    ],
    [{ ...mailboxList(), outlist: {} }, mailboxSummary(), { code: unobserved, rule: "list-rows" }],
    [
      { ...mailboxList(), allCountKen: 2 },
      mailboxSummary(),
      { code: incomplete, rule: "list-total" },
    ],
    [
      mailboxList(),
      mailboxEnvelope({ summaryList: {} }),
      { code: unobserved, rule: "summary-groups" },
    ],
    [
      mailboxList(),
      mailboxEnvelope({ summaryList: [{ busiSys: "synthetic" }] }),
      { code: unobserved, rule: "summary-group", count: 1 },
    ],
    [mailboxList(), mailboxSummary(2), { code: incomplete, rule: "summary-total" }],
    [
      mailboxList([{ ...mailboxRow(), syntheticSecret: "x" }]),
      mailboxSummary(),
      { code: unobserved, rule: "row-keys", count: 23 },
    ],
    [
      mailboxList([{ ...mailboxRow(), sName: null }]),
      mailboxSummary(),
      { code: unobserved, rule: "row-value" },
    ],
    [
      mailboxList([mailboxRow(), mailboxRow()]),
      mailboxSummary(2),
      { code: incomplete, rule: "row-identity" },
    ],
    [
      mailboxList([{ ...mailboxRow(), busiSys: "synthetic-other" }]),
      mailboxSummary(),
      { code: incomplete, rule: "row-group" },
    ],
  ] as const)
    expect(rule(list, summary)).toEqual(expected);
  // A detail refusal before an inventory does not leave its name behind.
  expect(() => mailboxDetail({})).toThrow(unobserved);
  expect(rule({ ...mailboxList(), code: "synthetic-secret" }, mailboxSummary())).toEqual({
    code: unobserved,
    rule: "list-envelope-status",
  });
  expect(() => mailboxJson(new TextEncoder().encode("<html>"))).toThrow(unobserved);
  try {
    mailboxJson(new TextEncoder().encode("<html>"));
  } catch (error) {
    expect((error as ContractRefusal).rule).toBe("json");
  }
});
