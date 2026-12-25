// Only invented rendered fields. No member page, name or number.
export function smartExBalance() {
  return {
    label: "現在の利用可能EXポイント",
    amount: "1,350",
    unit: "ポイント",
    categories: [
      {
        label: "EXポイント(基本)",
        amount: "1,230",
        unit: "ポイント",
        rows: [
          { label: "有効期限", through: "2097/03/31", amount: "1,200", unit: "ポイント" },
          { label: "有効期限", through: "2098/03/31", amount: "30", unit: "ポイント" },
        ],
      },
      {
        label: "EXポイント(限定)",
        amount: "120",
        unit: "ポイント",
        rows: [{ label: "有効期限", through: "2096/04/30", amount: "120", unit: "ポイント" }],
      },
    ],
  };
}

/** The limited part as it looks with nothing in it: a zero and no dated row. */
export function smartExBalanceWithoutLimited() {
  const balance = smartExBalance();
  return {
    ...balance,
    amount: "1,230",
    categories: [balance.categories[0]!, { ...balance.categories[1]!, amount: "0", rows: [] }],
  };
}

export function smartExMonth() {
  const ride = {
    reflectedDate: "2096/02/11",
    action: "獲得",
    category: "EXポイント(基本)",
    amount: "+120",
    reason:
      "乗車日：2096/02/10 ／お預り番号：0001\n合成甲駅→合成乙駅／普通車指定席／1名／スマートEX",
  };
  return {
    month: "2096/02",
    pagerItems: 1,
    emptyMessage: null as string | null,
    rows: [
      ride,
      { ...ride },
      { ...ride, category: "EXポイント(限定)", amount: "+1,000", reason: "合成キャンペーン" },
      {
        ...ride,
        reflectedDate: "2096/02/29",
        action: "失効",
        category: "EXポイント(限定)",
        amount: "-880",
        reason: "限定ポイントの失効",
      },
    ],
  };
}

export function smartExEmptyMonth(month = "2096/02") {
  return { month, rows: [], pagerItems: 0, emptyMessage: "参照可能なポイント情報はございません。" };
}

/** A kept trip above a cancelled one, whose items no longer show a ride day. */
export function smartExUsage() {
  const range = "2094年12月1日〜2096年2月29日";
  return {
    offered: "照会期間（" + range + "）",
    range,
    count: "合計4件",
    emptyMessage: null as string | null,
    reservations: [
      {
        number: "お預かり番号：0002",
        rows: [
          { billedOn: "2096年2月3日", kind: "購入", rideOn: "2096年2月10日", amount: "￥12,340" },
        ],
      },
      {
        number: "お預かり番号：0001",
        rows: [
          { billedOn: "2095年11月20日", kind: "払戻手数料", rideOn: "", amount: "￥560" },
          { billedOn: "2095年11月20日", kind: "取消", rideOn: "", amount: "￥-7,890" },
          { billedOn: "2095年11月2日", kind: "購入", rideOn: "", amount: "￥7,890" },
        ],
      },
    ],
  };
}

export function smartExEmptyUsage() {
  return {
    ...smartExUsage(),
    count: "合計0件",
    emptyMessage: "指定された期間の履歴はありません。",
    reservations: [],
  };
}
