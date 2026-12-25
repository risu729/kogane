// Synthetic. The page's own words with invented days and amounts.
export const jmbFixture = () => ({
  page: "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do",
  title: "JALマイレージバンク - マイル詳細",
  balance: ["現在の有効マイル残高", "（2096年03月01日現在）", "1,200マイル"],
  expiry: {
    lines: ["積算されたﾏｲﾙの有効期限はございません。"],
    buckets: [
      ["2096/03/31", "0"],
      ["2096/04/30", "0"],
      ["2096/05/31", "0"],
    ],
  },
});
