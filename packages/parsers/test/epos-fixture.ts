// Synthetic projections of the labelled cells only. Never member-page HTML.
export function eposUsage() {
  const headers = [
    "ご利用年月日",
    "ご利用場所",
    "ご利用内容",
    "ご利用金額（元金）",
    "支払区分",
    "お支払開始月",
    "備考",
  ];
  const shopping = ["2096/02/29", "合成 店舗", "－", "1,230円", "1回払い", "2096/04", ""];
  return {
    month: "2096-02",
    shopping: {
      headers,
      rows: [
        shopping,
        [...shopping],
        [
          "2096/02/29",
          "合成 店舗",
          "－",
          "-1,230円",
          "1回払い",
          "2096/04",
          "お取消日\n2096年03月01日",
        ],
      ],
    },
    cashAdvances: {
      headers: headers.filter((label) => label !== "ご利用内容"),
      rows: [["ご利用履歴はございません。"]],
    },
  };
}
export function eposEmpty() {
  const usage = eposUsage();
  usage.shopping.rows = [["ご利用履歴はございません。"]];
  return usage;
}
export function eposBills() {
  return {
    columns: ["", "今回お支払い分", "次回お支払い分"],
    dates: ["お支払い予定日", "2096年02月28日\n(お引落し日 2096年02月29日)", "2096年03月28日"],
    amounts: ["お支払い予定額", "2,010円(確定)", "0円(未確定)"],
  };
}
export function eposPaid() {
  return {
    headers: ["お支払日", "お支払額", "お支払方法", ""],
    rows: [
      ["2096/2/09", "12,000円", "口座引落", ""],
      ["2095/12/09", "100円", "口座引落", ""],
    ],
  };
}
export function eposReward() {
  return {
    label: "現在のポイント残高",
    balance: "1,004ポイント",
    months: Array.from({ length: 6 }, (_, index) => ({
      month: "2096年" + (6 - index) + "月",
      credit: "加算：55ポイント",
      debit: "減算：20ポイント",
    })),
  };
}
export function eposWallet() {
  return { label: "現在の残高\n(2096/02/29現在)", balance: "1,200 円" };
}
