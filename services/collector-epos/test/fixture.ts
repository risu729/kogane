import type { Target } from "../src/inquiry";
export const startedAt = "2023-12-31T15:00:00.000Z";
export function sample(target: Target) {
  switch (target.dataset) {
    case "monthly-usage": {
      const headers = [
        "ご利用年月日",
        "ご利用場所",
        "ご利用内容",
        "ご利用金額（元金）",
        "支払区分",
        "お支払開始月",
        "備考",
      ];
      const month = target.month;
      const ym = month.replace("-", "/");
      const empty = [["ご利用履歴はございません。"]];
      return {
        month,
        shopping: {
          headers,
          rows:
            month === "2023-11"
              ? empty
              : [
                  [ym + "/01", "SYNTHETIC STORE", "－", "1,234円", "1回払い", ym, ""],
                  [
                    ym + "/01",
                    "SYNTHETIC STORE",
                    "－",
                    "-1,234円",
                    "1回払い",
                    ym,
                    "お取消日" + month.replace("-", "年") + "月10日",
                  ],
                ],
        },
        cashAdvances: { headers: headers.filter((h) => h !== "ご利用内容"), rows: empty },
      };
    }
    case "payments":
      return {
        columns: ["", "今回お支払い分", "次回お支払い分"],
        dates: ["お支払い予定日", "2024年01月10日(お引落し日 2024年01月11日)", "2024年02月10日"],
        amounts: ["お支払い予定額", "220円(確定)", "350円(未確定)"],
      };
    case "payment-history":
      return {
        headers: ["お支払日", "お支払額", "お支払方法", ""],
        rows: [
          ["2023/12/10", "1,200円", "口座引落", ""],
          ["2023/9/10", "100円", "口座引落", ""],
        ],
      };
    case "points":
      return {
        label: "現在のポイント残高",
        balance: "1,000ポイント",
        months: [12, 11, 10, 9, 8, 7].map((m) => ({
          month: "2023年" + m + "月",
          credit: "加算：20ポイント",
          debit: "減算：0ポイント",
        })),
      };
    case "prepaid-balance":
      return { label: "現在の残高(2024/01/01現在)", balance: "1,200円" };
  }
}
