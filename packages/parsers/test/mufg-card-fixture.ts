// Synthetic card aliases and values, independent of the checked account.
export const testCard = "card-syntheticfixture";

export function cardOverview() {
  return {
    card: testCard,
    heading: "請求額・利用明細照会",
    section: "請求額一覧",
    headers: ["", "お支払日", "お支払合計額", "ご利用明細", "お支払方法"],
    bills: [
      ["未確定分", "2096年3月9日", "0円"],
      ["確定分", "2096年02月09日", "2,400円"],
    ],
    points: ["交換可能ポイント", "13ポイント"],
  };
}

/** The same lines a month later, before their bill is confirmed. */
export function unconfirmedUsage() {
  return {
    ...confirmedUsage(),
    heading: "ご利用明細の照会(未確定分)",
    payment: ["お支払日", "2096年03月09日"],
  };
}

export function confirmedUsage() {
  return {
    card: testCard,
    heading: "ご利用明細の照会(確定分)",
    section: "ご利用明細",
    payment: ["お支払日", "2096年02月09日"],
    headers: [
      ["ご利用日", "ご利用店名", "支払回数", "何回目", "ご利用金額（円）", "摘要"],
      ["海外ご利用店名/海外都市名", "現地通貨額", "通貨名称", "換算レート"],
    ],
    rows: [
      ["2096/01/04", "架空ショップ", "１", "", "1,200", "１月分", "", "", "", ""],
      ["2096/01/04", "架空ショップ", "１", "", "1,200", "１月分", "", "", "", ""],
    ],
  };
}
