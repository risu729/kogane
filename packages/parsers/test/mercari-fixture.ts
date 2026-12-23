// Synthetic page identifiers are deterministic placeholders. No raw item
// titles, transaction references or real provider data are required.
export function mercariFixture(count = 1) {
  return {
    pages: Array.from({ length: count }, (_, i) => ({
      route: "https://jp.mercari.com/mypage/listings/sold" + (i === 0 ? "" : "?page=" + (i + 1)),
      heading: "出品した商品",
      tab: "販売履歴",
      active: "page",
      periodLabel: "表示期間",
      selected: "全期間",
      completionNotice: "※ 取引が完了すると販売履歴に追加されます",
      startNotice: "※ 2020年以降のデータを参照可能です",
      previous: i === 0 ? null : "前へ",
      next: "次へ",
      headers: [
        "商品タイトル",
        "商品価格",
        "販売手数料(税込)",
        "送料(税込)",
        "他費用(税込)",
        "税率",
        "販売利益",
        "寄付",
        "購入完了日",
      ],
      rows: Array.from({ length: 20 }, (_, j) => [
        "mercari-sale-v1-" + (i * 20 + j + 1).toString(16).padStart(64, "0"),
        "¥1500",
        "¥150",
        "¥210",
        "---",
        "10%",
        "¥1140",
        "---",
        "2096/02/29",
      ]),
    })),
  };
}
export function mercariYearFixture(count = 1) {
  const view = mercariFixture(count);
  const path = view.pages[0]!.route + "?year=2096";
  return {
    pages: view.pages.map((page, i) => ({
      ...page,
      route: path + (i === 0 ? "" : "&page=" + (i + 1)),
      selected: "2096年",
    })),
  };
}

export function mercariShortYear() {
  const [page] = mercariYearFixture().pages;
  return { pages: [{ ...page!, rows: page!.rows.slice(0, 2), next: null }] };
}
