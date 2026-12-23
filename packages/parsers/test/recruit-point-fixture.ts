// Synthetic values in the six observed slots. No linked-program or usable
// total cells are part of the projected balance view.
export function recruitBalancesFixture() {
  return {
    total: { label: "ポイント合計", points: "1,380" },
    common: { label: "リクルートポイント", points: "1,000", expiry: "（2099/12/31まで）" },
    limited: { label: "期間限定ポイント合計", points: "380" },
    headers: ["サイト名", "期間限定ポイント", "最短の有効期限", "合計ポイント", ""],
    sites: [
      { site: "じゃらんnet", points: "180", earliestExpiry: "2099/08/24", noPoint: false },
      {
        site: "ホットペッパー グルメ",
        points: "130",
        earliestExpiry: "2099/08/31",
        noPoint: false,
      },
      { site: "HOT PEPPER Beauty", points: "0", earliestExpiry: "", noPoint: true },
      { site: "Oisix", points: "70", earliestExpiry: "2099/10/01", noPoint: false },
      { site: "じゃらんゴルフ", points: "0", earliestExpiry: "", noPoint: true },
    ],
  };
}
