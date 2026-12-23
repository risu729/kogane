// Synthetic summary and dated quantities in the order of the list.
export const merpayFixture = () => ({
  summary: {
    page: "https://jp.mercari.com/mypage/points",
    heading: "ポイント",
    label: "ポイント",
    amount: "P1200",
  },
  expiry: {
    page: "https://jp.mercari.com/mypage/point/expiration",
    heading: "ポイント履歴",
    tab: "有効期限",
    active: "page",
    rows: [
      ["2096/3/9", "P480"],
      ["2096/11/30", "P720"],
    ],
  },
});
