// Which card-use notices are listed and which count in the subtotal (ADR 0159).
// Synthetic values only.
import { describe, expect, test } from "bun:test";
import {
  CARD_USE_NOTICE_LIST_MAX,
  cardUseNoticeList,
  foldCardName,
  noticeCardIdentity,
  noticesSince,
  statementRowsSince,
  type NoticeCard,
  type NoticeStatementRow,
  type ShownNoticeIssuer,
  type StoredCardUseNotice,
} from "../src/card-use-notice-view.ts";
import { decimalLiteral, decimalToString } from "../src/values.ts";

const CARD = "架空カードＶＩＳＡ（ＡＢ）／クレジット";
const card = (sourceId: ShownNoticeIssuer, accountId: string, name: string): NoticeCard => ({
  sourceId,
  accountId,
  card: noticeCardIdentity(sourceId, name)!,
});
const CARDS = [
  card("vpass", "acct-1", "架空カード VISA (AB)"),
  card("vpass", "acct-2", "架空の別カード"),
  card("myjcb", "acct-jcb", "JCBカードW"),
];
let sequence = 0;
function notice(rest: Partial<StoredCardUseNotice> & { day?: string } = {}): StoredCardUseNotice {
  const { day = "2026-08-10", ...fields } = rest;
  sequence += 1;
  return {
    observationId: sequence,
    artifactId: 1000 + sequence,
    mailRef: String(sequence).padStart(64, "0"),
    sourceId: "vpass",
    noticeKind: "purchase",
    cardName: CARD,
    usageDate: day,
    usedAt: `${day}T03:00:00.000Z`,
    amount: decimalLiteral("1500"),
    currency: "JPY",
    merchant: "架空の書店",
    deliveredTo: "a@example.test",
    receivedAt: `${day}T03:01:00.000Z`,
    ...fields,
  };
}
const row = (usageDate: string, amount = "-1500", accountId = "acct-1"): NoticeStatementRow => ({
  accountId,
  usageDate,
  amount: decimalLiteral(amount),
});
function list(
  notices: StoredCardUseNotice[],
  rows: NoticeStatementRow[] = [],
  readAt = "2026-08-12T21:00:00.000Z",
) {
  const result = cardUseNoticeList({
    since: "2026-06-01",
    notices,
    cards: CARDS,
    rows,
    readAt: new Map([
      ["acct-1", readAt],
      ["acct-2", readAt],
      ["acct-jcb", readAt],
    ]),
  });
  const { amount } = result.subtotal;
  if (amount.value.status !== "exact") throw new Error("subtotal not exact");
  return {
    ...result,
    ids: result.items.map((item) => Number(item.noticeId.split(":")[1])),
    total: decimalToString(amount.value.value),
  };
}

describe("a notice and its statement row", () => {
  test("a use no row shows is listed on its card and counted", () => {
    const use = notice();
    const result = list([use]);
    expect(result.items).toEqual([
      expect.objectContaining({
        noticeId: `card_use_notice:${String(use.observationId)}`,
        artifactId: use.artifactId,
        accountId: "acct-1",
        cardName: CARD,
        counterparty: "架空の書店",
        outsideSubtotal: null,
      }),
    ]);
    expect(result).toMatchObject({ count: 1, total: "1500", subtotal: { count: 1 } });
  });

  test("an equal amount on the same card within a day hides it", () => {
    for (const day of ["2026-08-09", "2026-08-10", "2026-08-11"])
      expect(list([notice()], [row(day)])).toMatchObject({ count: 0, hidden: { onStatement: 1 } });
    // A mail writes the scale it likes: 1500.00 is 1500.
    expect(list([notice({ amount: decimalLiteral("1500.00") })], [row("2026-08-10")]).count).toBe(
      0,
    );
    for (const other of [
      row("2026-08-08"),
      row("2026-08-12"),
      row("2026-08-10", "-1501"),
      row("2026-08-10", "1500"),
      row("2026-08-10", "-1500", "acct-2"),
    ])
      expect(list([notice()], [other])).toMatchObject({ count: 1, total: "1500" });
  });

  test("one row hides one notice, the earliest first", () => {
    const [first, second, third] = [
      notice({ day: "2026-08-10" }),
      notice({ day: "2026-08-11" }),
      notice({ day: "2026-08-12" }),
    ];
    expect(list([third, first, second], [row("2026-08-11")]).ids).toEqual([
      third.observationId,
      second.observationId,
    ]);
    // 08-11 goes to 08-10, so that 08-12 can take the row only it reaches.
    expect(list([third, first], [row("2026-08-13"), row("2026-08-11")]).count).toBe(0);
  });

  test("14 days after the use, a read statement takes it out of the subtotal, and a late row hides it", () => {
    const use = notice();
    expect(list([use], [], "2026-08-24T02:59:59.000Z")).toMatchObject({ total: "1500" });
    const late = list([use], [], "2026-08-24T03:00:00.000Z");
    expect(late).toMatchObject({ count: 1, total: "0", subtotal: { count: 0 } });
    expect(late.items[0]!.outsideSubtotal).toBe("not_listed_in_14_days");
    expect(list([use], [row("2026-08-11")], "2026-08-30T00:00:00.000Z").count).toBe(0);
  });

  test("a card whose statement was never read keeps the use in the subtotal", () => {
    const result = cardUseNoticeList({
      since: "2026-06-01",
      notices: [notice()],
      cards: CARDS,
      rows: [],
      readAt: new Map(),
    });
    expect(result.items[0]!.outsideSubtotal).toBeNull();
  });
});

describe("cards and currencies", () => {
  test("a name that fits no card, or two, is unknown and outside the subtotal", () => {
    const unknown = list([notice({ cardName: "知らないカード" })], [row("2026-08-10")]);
    expect(unknown.items[0]).toMatchObject({ accountId: null, outsideSubtotal: "card_unknown" });
    expect(unknown.total).toBe("0");
    const twice = cardUseNoticeList({
      since: "2026-06-01",
      notices: [notice()],
      cards: [card("vpass", "acct-1", CARD), card("vpass", "acct-2", CARD)],
      rows: [],
      readAt: new Map(),
    });
    expect(twice.items[0]!.accountId).toBeNull();
  });

  test("the two spellings of one name fold together, and different cards stay apart", () => {
    expect(foldCardName("架空カード　ＶＩＳＡ（ＡＢ）／クレジット")).toBe(
      foldCardName("架空カードV AB"),
    );
    expect(foldCardName("架空カード マスター")).toBe(foldCardName("架空カードMastercard"));
    expect(foldCardName("架空カードゴールドVISA")).not.toBe(foldCardName("架空カードVISA"));
  });

  test("a JCB label names its card by the one product it contains", () => {
    const jcb = (cardName: string) => notice({ sourceId: "myjcb", cardName });
    const shown = list([jcb("【架空】ＪＣＢカードＷ　仮")]);
    expect(shown.items[0]).toMatchObject({
      sourceId: "myjcb",
      accountId: "acct-jcb",
      outsideSubtotal: null,
    });
    expect(
      list([jcb("ＪＣＢカードＷ")], [row("2026-08-10", "-1500", "acct-jcb")]).hidden.onStatement,
    ).toBe(1);
    // No product, two products, a card with no account, a debit card, and the other issuer's name.
    for (const name of [
      "架空カード",
      "JCBカードW リクルートカード",
      "リクルートカード",
      "京銀JCBデビット",
      CARD,
    ])
      expect(list([jcb(name)]).items[0]).toMatchObject({
        accountId: null,
        outsideSubtotal: "card_unknown",
      });
    expect(list([notice({ cardName: "JCBカードW" })]).items[0]!.accountId).toBeNull();
  });

  test("another currency keeps its own amount, and leaves once the statement should list it", () => {
    const use = notice({ amount: decimalLiteral("12.34"), currency: "USD" });
    const shown = list([use, notice()], [row("2026-08-10", "-12.34")]);
    expect(shown).toMatchObject({ count: 2, total: "1500", subtotal: { count: 1 } });
    expect(
      shown.items.find((item) => item.outsideSubtotal === "other_currency")!.amount,
    ).toMatchObject({ unitRef: "USD" });
    expect(list([use], [], "2026-08-30T00:00:00.000Z")).toMatchObject({
      count: 0,
      hidden: { otherCurrency: 1 },
    });
  });
});

describe("cancellations and repeated mails", () => {
  const cancel = (rest: Parameters<typeof notice>[0] = {}) =>
    notice({ noticeKind: "cancellation", usedAt: "2026-08-10T05:00:00.000Z", ...rest });

  test("a cancellation removes the latest earlier use of its card, amount and shop, whatever its sign", () => {
    const first = notice();
    const second = notice({ usedAt: "2026-08-10T04:00:00.000Z" });
    const after = notice({ usedAt: "2026-08-10T06:00:00.000Z" });
    for (const amount of ["-1500", "1500"])
      expect(
        list([after, cancel({ amount: decimalLiteral(amount) }), second, first]),
      ).toMatchObject({
        ids: [after.observationId, first.observationId],
        hidden: { cancelled: 1, unpairedReversals: 0 },
      });
  });

  test("a use made again after its cancellation is the one the statement row hides", () => {
    const again = notice({ usedAt: "2026-08-10T06:00:00.000Z" });
    expect(list([notice(), cancel(), again], [row("2026-08-10")])).toMatchObject({
      count: 0,
      hidden: { cancelled: 1, onStatement: 1 },
    });
  });

  test("a cancellation of another card, amount, shop or currency, and a return, remove nothing", () => {
    for (const other of [
      cancel({ cardName: "架空の別カード" }),
      cancel({ amount: decimalLiteral("-1501") }),
      cancel({ merchant: "架空の喫茶店" }),
      cancel({ currency: "USD" }),
      cancel({ usedAt: "2026-08-10T02:00:00.000Z" }),
      cancel({ noticeKind: "return" }),
    ])
      expect(list([notice(), other])).toMatchObject({
        count: 1,
        total: "1500",
        hidden: { cancelled: 0, unpairedReversals: 1 },
      });
  });

  test("one mail read twice, and one notice sent to two addresses, are one use", () => {
    const use = notice();
    const reread = { ...use, observationId: 9001 };
    const copy = notice({ deliveredTo: "b@example.test" });
    expect(list([use, reread, copy]).count).toBe(1);
    // Two equal mails to one address are two uses, however many addresses got them.
    expect(list([use, notice(), copy, notice({ deliveredTo: "b@example.test" })])).toMatchObject({
      count: 2,
      total: "3000",
    });
  });
});

test("the list is newest first and bounded; the count and the subtotal are not", () => {
  const uses = Array.from({ length: CARD_USE_NOTICE_LIST_MAX + 5 }, (_, index) =>
    notice({
      usedAt: new Date(Date.parse("2026-08-10T00:00:00.000Z") + index * 60_000).toISOString(),
    }),
  );
  const result = list(uses);
  expect(result.items).toHaveLength(CARD_USE_NOTICE_LIST_MAX);
  expect(result.ids[0]).toBe(uses.at(-1)!.observationId);
  expect(result).toMatchObject({ count: uses.length, total: String(1500 * uses.length) });
});

test("the window is 90 civil days in Japan, and statement rows start one day before it", () => {
  expect(noticesSince(new Date("2026-08-31T14:59:59.000Z"))).toBe("2026-06-02");
  expect(noticesSince(new Date("2026-08-31T15:00:00.000Z"))).toBe("2026-06-03");
  expect(statementRowsSince("2026-06-01")).toBe("2026-05-31");
});
