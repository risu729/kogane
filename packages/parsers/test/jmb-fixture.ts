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

const FEBRUARY = [
  ["96/02/03", "AA0001", "架空-架空", "◆", "Y", "300", "100", "400", "1,400", "450", "1"],
  ["96/02/10", "架空の提携サービス", "50", "0", "50", "1,450", "0", "0"],
  ["96/02/10", "架空の提携サービス", "50", "0", "50", "1,500", "0", "0"],
];

/** The activity table as the page opens, or of the whole period. */
export const jmbActivityTable = (whole = false) => ({
  page: "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do",
  title: "JALマイレージバンク - マイル詳細",
  headings: [
    ...["日付", "内容", "マイル", "ボーナスマイル", "合計マイル＋", "有効マイル", "FLYON"],
    ...["ポイント", "回数"],
  ],
  balance: ["（2096年03月01日現在）", "1,200マイル"],
  rows: [
    ...(whole
      ? [
          ["", "～2095年02月28日まで", "", "", "", "900", "", ""],
          ["95/06/15", "架空の提携サービス", "100", "0", "100", "1,000", "0", "0"],
        ]
      : [["", "～2095年11月30日まで", "", "", "", "1,000", "", ""]]),
    ...FEBRUARY,
    ["96/03/01", "架空の特典交換", "-300", "0", "-300", "1,200", "0", "0"],
  ],
});

export const jmbActivityMonth = () => ({
  page: "https://www121.jal.co.jp/JmbWeb/JR/CnfMlg_ja.do",
  title: "JALマイレージバンク - マイル詳細",
  month: "2096-02",
  opening: "1,000",
  rows: FEBRUARY.map((row) => [...row]),
});

export const jmbEmptyMonth = (month = "2096-01") => ({ ...jmbActivityMonth(), month, rows: [] });
