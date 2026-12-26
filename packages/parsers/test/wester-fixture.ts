// Synthetic amounts, days and texts. The personal prefix is already removed.
export const westerFixture = () => ({
  heading: "WESTERポイント照会",
  sections: [
    { heading: "様の現在のWESTERポイント", rows: [["現在のポイント合計", "1200ポイント"]] },
    {
      heading: "基本ポイント",
      rows: [
        ["現在のポイント合計", "1200ポイント"],
        ["2096/03/31 までの有効ポイント", "480ポイント"],
        ["2097/03/31 までの有効ポイント", "720ポイント"],
      ],
    },
    { heading: "期間・用途限定ポイント", rows: [["現在のポイント合計", "0ポイント"]] },
  ],
});

/** One month of the history, the newest row first as on the page. */
export const westerHistoryMonth = () => ({
  heading: "WESTERポイント履歴",
  month: "2096-02",
  rows: [
    ["2096/02/20", "架空鉄道", "架空のポイント利用", "-300 P", "架空の店"],
    ["2096/02/10", "架空鉄道", "架空サービス利用", "120 P", ""],
    ["2096/02/10", "架空鉄道", "架空サービス利用", "120 P", ""],
  ],
});
