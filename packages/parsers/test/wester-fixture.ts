// Synthetic rows from one inquiry with the personal prefix already removed.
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
