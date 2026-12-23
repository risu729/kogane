// Only invented rendered fields. No member HTML or account identifiers.
export function dPointDetails() {
  return {
    total: { label: "ポイント合計", amount: "1,240", unit: "P" },
    limited: { label: "うち期間・用途限定", amount: "310", unit: "P" },
    oneYearExpiry: [{ through: "2096/04/30まで", amount: "-120", unit: "P" }],
  };
}

export function dPointMonth() {
  const award = {
    reflectedDate: "2096/02/29",
    reflectedLabel: "(反映日)",
    description: "合成キャンペーン",
    amount: "+1,200",
    unit: "P",
    action: "獲得",
    actionClass: "point_get",
    usedDate: "利用日：2096/01/28",
    expirationDate: "有効期限：2096/04/30",
    icons: ["期間・用途限定"],
  };
  return {
    monthValue: "209602",
    monthLabel: "2096年02月分",
    filter: "すべて",
    emptyMessage: null,
    rows: [
      award,
      { ...award },
      {
        ...award,
        description: "合成店舗",
        amount: "-10",
        action: "利用",
        actionClass: "point_use",
        expirationDate: null,
      },
      { ...award, amount: "+2", usedDate: null, expirationDate: null, icons: [] },
    ],
  };
}

export function dPointEmptyMonth() {
  return { ...dPointMonth(), rows: [], emptyMessage: "表示可能な履歴情報がありません。" };
}
