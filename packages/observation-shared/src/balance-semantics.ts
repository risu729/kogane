import { validFinancialProductClaim, type FinancialProductClaim } from "./financial-products";

export interface BalanceSemantic {
  kind: "asset" | "liability" | "statement" | "aggregate" | "period_total" | "other";
  measurementKind?:
    | "balance"
    | "aggregate_balance"
    | "period_total"
    | "statement_amount"
    | "capacity"
    | "unknown";
  assetClass?: "cash" | "prepaid" | "reward" | "mixed" | "unknown";
  timeBasis?:
    | "reported_snapshot"
    | "event_report"
    | "previous_calendar_month"
    | "statement_month"
    | "unknown";
  label: string;
  netAssetEligible: false;
  reason: string;
}
export interface BalanceSemanticInput {
  sourceId: string;
  parserName: string | null;
  metric: string;
  sourceAccount: string;
}
/** No observation is summable before a reconciler establishes a complete, non-overlapping universe. */
export function classifyBalance(input: BalanceSemanticInput): BalanceSemantic {
  const result = (
    kind: BalanceSemantic["kind"],
    label: string,
    reason: string,
    details: Partial<Pick<BalanceSemantic, "measurementKind" | "assetClass" | "timeBasis">> = {},
  ): BalanceSemantic => ({
    kind,
    label,
    netAssetEligible: false,
    reason,
    measurementKind:
      kind === "asset" || kind === "liability"
        ? "balance"
        : kind === "aggregate"
          ? "aggregate_balance"
          : kind === "statement"
            ? "statement_amount"
            : kind === "period_total"
              ? "period_total"
              : "unknown",
    assetClass: "unknown",
    timeBasis: "unknown",
    ...details,
  });
  if (input.sourceId === "vpass" && input.parserName === "vpass-credit-snapshot") {
    const scopes = ["overall", "card", "revolving", "installment_twice_bonus"];
    if (
      scopes.some((scope) =>
        ["limit", "available"].some(
          (measure) => input.metric === `reported_${scope}_${measure}_thousand_yen`,
        ),
      )
    )
      return result(
        "other",
        "Reported credit capacity (1,000 JPY precision)",
        "Shared provider-reported credit; non-additive.",
        { measurementKind: "capacity" },
      );
    if (
      scopes.some((scope) => input.metric === `reported_${scope}_outstanding_thousand_yen`) ||
      input.metric === "reported_revolving_outstanding_yen"
    )
      return result(
        "other",
        input.metric.endsWith("_thousand_yen")
          ? "Reported outstanding (1,000 JPY precision)"
          : "Reported revolving outstanding (JPY)",
        "Overlapping provider-reported snapshots; non-additive.",
        { measurementKind: "balance", timeBasis: "reported_snapshot" },
      );
    if (input.metric === "reported_revolving_repayment_yen")
      return result(
        "other",
        "Reported revolving repayment (JPY)",
        "Reported repayment is not an additional debt or bank balance.",
      );
  }
  const matches = (source: string, parser: string, metrics: string[]) =>
    input.sourceId === source && input.parserName === parser && metrics.includes(input.metric);
  if (matches("vpass", "vpass-benefit-progress", ["reported_benefit_spending_yen"]))
    return result(
      "period_total",
      "特典達成状況 現在の累計金額",
      "カードの特典の対象期間に数えられた利用額です。残高でも請求額でもなく、加算しません。",
    );
  if (matches("yodobashi", "yodobashi-balance", ["displayed_yodobashi_gold_points"]))
    return result(
      "asset",
      "ヨドバシ ゴールドポイント",
      "会員画面に表示された残高です。店頭のポイントカードとの共通化状況は確認できません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (
    matches("wester", "wester-points-balance", [
      "displayed_wester_total",
      "displayed_wester_basic",
      "displayed_wester_limited",
    ])
  )
    return result(
      "asset",
      input.metric === "displayed_wester_total"
        ? "WESTERポイント 合計"
        : input.metric === "displayed_wester_basic"
          ? "WESTER 基本ポイント（内数）"
          : "WESTER 期間・用途限定ポイント（内数）",
      "基本ポイントと期間・用途限定ポイントは表示された合計に含まれます。チャージ専用ポイントは未確認です。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (
    matches("smart-ex", "smart-ex-points-balance", [
      "displayed_ex_point_total",
      "displayed_ex_point_basic",
      "displayed_ex_point_limited",
    ])
  )
    return result(
      "asset",
      input.metric === "displayed_ex_point_total"
        ? "EXポイント 合計"
        : input.metric === "displayed_ex_point_basic"
          ? "EXポイント 基本（内数）"
          : "EXポイント 限定（内数）",
      "基本と限定は、表示された合計に含まれます。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("ponta", "ponta-balance", ["displayed_ponta_points"]))
    return result(
      "asset",
      "Pontaポイント",
      "PontaWeb で確認した残高です。リクルートポイントとサイト限定分は含みません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("moppy", "moppy-balance", ["displayed_moppy_held"]))
    return result(
      "asset",
      "モッピー 所有ポイント",
      "所有ポイントです。判定中のポイントは含みません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("moppy", "moppy-balance", ["displayed_moppy_pending"]))
    return result(
      "other",
      "モッピー 判定中ポイント",
      "承認前の参考値です。保有残高や獲得済みのポイントには加算しません。",
      { timeBasis: "reported_snapshot" },
    );
  if (matches("mercari-family", "merpay-points-balance", ["displayed_merpay_points"]))
    return result(
      "asset",
      "メルカリポイント",
      "有効期限別の内訳と照合したポイント残高です。メルペイ残高やdポイントは含みません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("jal", "jal-mileage-bank-miles-balance", ["displayed_jmb_valid_miles"]))
    return result(
      "asset",
      "JALマイレージバンク 有効マイル",
      "会員ページに表示された有効マイルです。JAL Payの残高やステイタス判定用のポイントは含みません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("recruit-point", "recruit-point-balances", ["displayed_recruit_points"]))
    return result(
      "asset",
      "リクルートポイント残高",
      "連携中の他社ポイントやサイト限定分は含みません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("recruit-point", "recruit-point-balances", ["displayed_site_limited_points"]))
    return result(
      "asset",
      "サイト限定ポイント残高",
      "サイト別の期間限定分です。最短の有効期限に失効する数量は未確認です。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (
    matches("d-point", "d-point-balance", [
      "displayed_d_point_total",
      "displayed_d_point_limited",
      "derived_d_point_regular",
    ])
  )
    return result(
      "asset",
      input.metric === "displayed_d_point_total"
        ? "dポイント 合計"
        : input.metric === "displayed_d_point_limited"
          ? "dポイント 期間・用途限定（内数）"
          : "dポイント 通常（差し引き計算）",
      "期間・用途限定は合計に含まれます。通常分は同じ画面の合計から限定分を引いた値です。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (
    matches("mufg-card", "mufg-card-billing-overview", [
      "displayed_confirmed_payment_yen",
      "displayed_provisional_payment_yen",
    ])
  )
    return result(
      "statement",
      input.metric === "displayed_confirmed_payment_yen"
        ? "三菱UFJニコス 確定分"
        : "三菱UFJニコス 未確定分",
      "照会時点の請求額です。口座からの引き落としは別途確認します。",
      { timeBasis: "reported_snapshot" },
    );
  if (matches("mufg-card", "mufg-card-billing-overview", ["displayed_exchangeable_points"]))
    return result(
      "asset",
      "My Digital Connect 交換可能ポイント",
      "銀行やウォレットの表示と重複する可能性があります。有効期限は未確認です。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (
    matches("epos", "epos-payments", [
      "displayed_current_payment_yen",
      "displayed_next_payment_yen",
    ])
  )
    return result(
      "statement",
      input.metric === "displayed_current_payment_yen"
        ? "エポス 今回のお支払い予定額"
        : "エポス 次回のお支払い予定額",
      "照会時点の予定額です。確定の表示だけでは口座からの引き落としを確認できません。",
      { timeBasis: "reported_snapshot" },
    );
  if (matches("epos", "epos-points", ["displayed_epos_point_total"]))
    return result(
      "asset",
      "エポスポイント残高",
      "月ごとの加算・減算を残高に足しません。失効月は未確認です。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("epos", "epos-prepaid-balance", ["displayed_epos_prepaid_balance"]))
    return result(
      "asset",
      "エポス プリペイド残高",
      "表示された基準日の円残高です。カードの請求額やポイントと分けて表示します。",
      { assetClass: "prepaid", timeBasis: "reported_snapshot" },
    );
  if (
    matches("myjcb", "myjcb-jpoint-history", [
      "jpoint_acquisition_earned",
      "jpoint_acquisition_used",
      "jpoint_acquisition_expired",
    ])
  )
    return result(
      "period_total",
      "獲得月のポイント活動集計",
      "取得元が月ごとに示した獲得・使用・失効の集計です。獲得日別の保有残高とは別の値で、保有額へ加算しません。",
      { assetClass: "reward" },
    );
  if (matches("myjcb", "myjcb-jpoint-history", ["jpoint_acquisition_remaining"]))
    return result(
      "asset",
      "獲得日別のポイント残高",
      "取得元が示す獲得日別の残高です。プログラムの合計表示や別の取得時点と重複加算しません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (
    matches("myjcb", "myjcb-credit-past-month-balances", ["credit_statement_payment_amount"]) ||
    matches("myjcb", "myjcb-credit-statement-total", ["credit_statement_payment_amount"]) ||
    matches("vpass", "vpass-statement-page", ["credit_statement_payment_amount"])
  )
    return result(
      "statement",
      "請求額",
      "請求月の支払額です。支払済みか未払いかを証明しないため、負債残高には加算しません。",
      { timeBasis: "statement_month" },
    );
  if (
    matches("sony-bank", "sony-bank-gross-balance", ["gross_asset_balance", "gross_loan_balance"])
  )
    return result(
      "aggregate",
      input.metric === "gross_loan_balance" ? "借入区分集計" : "資産区分集計",
      "商品別の個別残高と重なる取得元の区分集計です。純資産には自動加算しません。",
    );
  if (matches("v-point", "v-point-smfg-point", ["displayed_point_balance"]))
    return result(
      "period_total",
      "先月の獲得ポイント",
      "公式マイページで先月分の獲得実績として表示される項目です。保有残高ではなく、残高に加算しません。取得APIに対象年月がないため絶対年月は未特定です。",
      { assetClass: "reward", timeBasis: "previous_calendar_month" },
    );
  if (matches("v-point", "v-point-balance-info", ["available_point_bucket"]))
    return result(
      "asset",
      input.sourceAccount.startsWith("v-point:store-limited:")
        ? "店舗限定ポイント残高"
        : "保有ポイント残高",
      "ポイント単位の保有内訳です。期限・利用先制限は原本で確認できます。円への換算や先月獲得実績との加算はしません。配列番号は継続的な口座IDではありません。",
      { assetClass: "reward", timeBasis: "reported_snapshot" },
    );
  if (matches("v-point-pay", "v-point-pay-notification-event", ["prepaid_balance_after_event"]))
    return result(
      "asset",
      "通知時のプリペイド残高",
      "通知に記載された残高です。最終決済や現在残高を保証しません。",
      { assetClass: "prepaid", timeBasis: "event_report" },
    );
  if (matches("prestia", "prestia-bank-balances", ["available_balance"]))
    return result(
      "other",
      "利用可能額",
      "取得元の利用可能額です。預金元本や円換算集計とは重複加算しません。",
      { measurementKind: "capacity" },
    );
  if (
    matches("prestia", "prestia-bank-balances", [
      "provider_yen_equivalent",
      "provider_balance_group_total",
    ])
  )
    return result(
      "aggregate",
      "取得元の残高集計",
      "銀行が報告した区分集計です。外貨の円換算は銀行TTBによる集計であり個別口座への配賦や純資産への自動加算はしません。",
      { assetClass: "mixed", timeBasis: "reported_snapshot" },
    );
  if (
    matches("prestia", "prestia-bank-balances", [
      "provider_monthly_average_total_relationship_balance",
      "provider_monthly_average_foreign_currency_balance",
      "provider_monthly_average_liquid_deposit_balance",
    ])
  )
    return result(
      "other",
      "月間平均残高（資格判定）",
      "銀行が報告する資格判定用の月間平均です。対象暦月を推定せず、現在残高や収入に加算しません。",
    );
  const deposit =
    matches("sbi-shinsei-bank", "sbi-shinsei-yen-deposit-account", [
      "yen_deposit_account_balance",
      "yen_deposit_savings_balance",
    ]) ||
    matches("sbi-shinsei-bank", "sbi-shinsei-top-balances-and-activity", [
      "account_balance",
      "activity_current_balance",
    ]) ||
    matches("prestia", "prestia-bank-balances", ["term_deposit_principal"]) ||
    matches("smbc-bank", "smbc-direct-balance", ["account_balance"]) ||
    matches("smbc-bank", "smbc-foreign-ordinary-balance", ["account_balance"]) ||
    matches("mizuho-bank", "mizuho-account-list", ["account_balance"]) ||
    matches("sumishin-sbi-bank", "sumishin-sbi-bank-balance", ["account_balance"]) ||
    matches("sony-bank", "sony-bank-history-json", ["available_after_transaction"]) ||
    matches("sony-bank", "sony-bank-history-csv", ["available_after_transaction"]);
  if (deposit)
    return result(
      "asset",
      "預金残高",
      "取得元が示した時点の預金残高です。異なる時点や重複する表示を合計しません。",
      { assetClass: "cash", timeBasis: "reported_snapshot" },
    );
  if (
    matches("mobile-suica", "mobile-suica-sf-history", ["sf_balance_after_transaction"]) &&
    input.sourceAccount === "mobile-suica:sf"
  )
    return result(
      "asset",
      "SF残高",
      "取引後の電子マネー残高です。定期券や現在残高の証明ではありません。",
      { assetClass: "prepaid", timeBasis: "event_report" },
    );
  if (
    matches("sbi-vc-trade", "sbi-vc-cash-balances", ["cash_balance"]) ||
    matches("sbi-vc-trade", "sbi-vc-cashflows", ["cash_balance_after_cashflow"])
  )
    return result(
      "asset",
      "取引所現金残高",
      "取得元が報告した現金残高です。証拠金や決済内訳と重複加算しません。",
      { assetClass: "cash", timeBasis: "reported_snapshot" },
    );
  if (matches("sbi-securities", "sbi-foreign-cash-balances", ["keep_cash"]))
    return result(
      "asset",
      "外貨預り金",
      "取得元の預り金です。買付余力・振替可能額とは区別します。",
      { assetClass: "cash", timeBasis: "reported_snapshot" },
    );
  if (input.sourceId === "sbi-securities" && input.parserName === "sbi-foreign-cash-balances")
    return result(
      "other",
      "余力・決済関連額",
      "買付・振替の可能額や決済関連の項目であり、独立した資産として加算しません。",
      {
        measurementKind: [
          "buy_possible_amount",
          "transfer_possible_amount",
          "remaining_buy_possible_amount",
        ].includes(input.metric)
          ? "capacity"
          : "unknown",
      },
    );
  if (
    input.sourceId === "sbi-vc-trade" &&
    ["sbi-vc-account-margin", "sbi-vc-cash-balances"].includes(input.parserName ?? "")
  )
    return result(
      "other",
      "証拠金・決済関連額",
      "証拠金・制限・決済内訳は独立した残高として自動加算しません。",
      { measurementKind: input.metric === "withdrawal_limit" ? "capacity" : "unknown" },
    );
  if (matches("mizuho-bank", "mizuho-account-list", ["available_balance"]))
    return result(
      "other",
      "引出可能額",
      "預金残高と重なる利用可能額です。独立した資産残高として加算しません。",
      { measurementKind: "capacity" },
    );
  // MoneyForward, Vpass, GLOBAL PASS and unknown/new metrics have no generic asset inference.
  return result(
    "other",
    "その他の観測額",
    "この項目の資産・負債としての意味は未確認です。純資産には加算しません。",
  );
}

export interface BalanceProjectionInput extends BalanceSemanticInput {
  id: number;
  accountReference: string | null;
  accountTarget: string | null;
  currency: string;
  amountText: string | null;
  amountMinor: string | null;
  artifactId: number | null;
  parseRunId: number | null;
  rawLocator: string | null;
  asOf: string | null;
  observedAt: string | null;
  product: FinancialProductClaim | null;
}
interface BalanceEvidenceRef {
  id: number;
  artifactId: number | null;
  parseRunId: number | null;
  rawLocator: string | null;
  metric: string;
}
export interface BalanceProjectionGroup<T extends BalanceProjectionInput> {
  representative: T;
  members: T[];
  evidence: BalanceEvidenceRef[];
  duplicateCount: number;
  conflict: boolean;
}
export interface BalanceInterpretation {
  policyVersion: "balance-view-v1" | "financial-measures-v2";
  semantic: BalanceSemantic;
  evidence: Array<{ id: number; metric: string }>;
  duplicateCount: number;
  conflict: boolean;
}
export const BALANCE_INTERPRETATION_POLICY_VERSION = "financial-measures-v2";
export function validBalanceInterpretation(value: unknown): value is BalanceInterpretation {
  const object = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const text = (v: unknown, max: number): v is string =>
    typeof v === "string" && v.length > 0 && v.length <= max;
  const row = object(value);
  const semantic = object(row.semantic);
  if (
    typeof row.policyVersion !== "string" ||
    !["balance-view-v1", BALANCE_INTERPRETATION_POLICY_VERSION].includes(row.policyVersion) ||
    typeof row.conflict !== "boolean" ||
    semantic.netAssetEligible !== false ||
    typeof semantic.kind !== "string" ||
    !["asset", "liability", "statement", "aggregate", "period_total", "other"].includes(
      semantic.kind,
    ) ||
    !text(semantic.label, 128) ||
    !text(semantic.reason, 1000) ||
    !Array.isArray(row.evidence) ||
    row.evidence.length < 1 ||
    row.evidence.length > 2 ||
    row.duplicateCount !== row.evidence.length - 1 ||
    (row.conflict && row.duplicateCount !== 0)
  )
    return false;
  for (const [key, allowed] of Object.entries({
    measurementKind: [
      "balance",
      "aggregate_balance",
      "period_total",
      "statement_amount",
      "capacity",
      "unknown",
    ],
    assetClass: ["cash", "prepaid", "reward", "mixed", "unknown"],
    timeBasis: [
      "reported_snapshot",
      "event_report",
      "previous_calendar_month",
      "statement_month",
      "unknown",
    ],
  })) {
    if (
      (row.policyVersion === BALANCE_INTERPRETATION_POLICY_VERSION ||
        semantic[key] !== undefined) &&
      (typeof semantic[key] !== "string" || !allowed.includes(semantic[key]))
    )
      return false;
  }
  const ids = new Set<number>();
  for (const item of row.evidence) {
    const ref = object(item);
    if (
      typeof ref.id !== "number" ||
      !Number.isSafeInteger(ref.id) ||
      ref.id < 1 ||
      ids.has(ref.id) ||
      !text(ref.metric, 128)
    )
      return false;
    ids.add(ref.id);
  }
  return true;
}
/** Same currency uses its exact provider minor-unit integer; raw text must also agree. */
function amountKey(row: BalanceProjectionInput): string | null {
  if (
    typeof row.amountMinor !== "string" ||
    row.amountMinor.length > 128 ||
    !/^-?\d+$/u.test(row.amountMinor)
  )
    return null;
  if (
    row.amountText !== null &&
    (typeof row.amountText !== "string" || row.amountText.length > 128)
  )
    return null;
  return JSON.stringify([BigInt(row.amountMinor).toString(), row.amountText]);
}
function candidateKey(row: BalanceProjectionInput): string | null {
  if (
    row.sourceId !== "sbi-shinsei-bank" ||
    row.parserName !== "sbi-shinsei-yen-deposit-account" ||
    !["yen_deposit_account_balance", "yen_deposit_savings_balance"].includes(row.metric) ||
    !row.accountReference ||
    row.accountReference.length > 512 ||
    !row.asOf ||
    !row.product ||
    !validFinancialProductClaim(row.product) ||
    row.product.status !== "identified"
  )
    return null;
  const origin = row.product.origin;
  if (
    origin.kind !== "balance" ||
    origin.id !== row.id ||
    origin.artifactId !== row.artifactId ||
    origin.parseRunId !== row.parseRunId ||
    origin.rawLocator !== row.rawLocator ||
    origin.parserName !== row.parserName ||
    origin.asOf !== row.asOf ||
    origin.observedAt !== row.observedAt ||
    row.product.nativeCurrency !== row.currency ||
    row.product.institution?.id !== row.sourceId
  )
    return null;
  const section =
    row.metric === "yen_deposit_account_balance" ? "debitAccountDetails" : "savingsDetails";
  if (!row.rawLocator?.startsWith(`json:$.responseParam.${section}[`)) return null;
  if (row.accountTarget !== null && (!row.accountTarget || row.accountTarget.length > 512))
    return null;
  return JSON.stringify([
    row.sourceId,
    row.parserName,
    row.sourceAccount,
    row.accountReference,
    row.accountTarget,
    row.currency,
    row.artifactId,
    row.parseRunId,
    row.asOf,
    row.observedAt,
    row.product.productId,
  ]);
}
/** Project a bounded complete candidate set before pagination; original B rows are never changed. */
export function projectBalanceRows<T extends BalanceProjectionInput>(
  rows: readonly T[],
): BalanceProjectionGroup<T>[] {
  if (rows.length > 10000) throw new Error("balance_projection_row_limit");
  const result: BalanceProjectionGroup<T>[] = rows.map((row) => ({
    representative: row,
    members: [row],
    evidence: [
      {
        id: row.id,
        artifactId: row.artifactId,
        parseRunId: row.parseRunId,
        rawLocator: row.rawLocator,
        metric: row.metric,
      },
    ],
    duplicateCount: 0,
    conflict: false,
  }));
  const candidates = new Map<string, number[]>();
  for (const [index, row] of rows.entries()) {
    const key = candidateKey(row);
    if (key !== null) {
      const indexes = candidates.get(key) ?? [];
      indexes.push(index);
      candidates.set(key, indexes);
    }
  }
  const removed = new Set<number>();
  for (const indexes of candidates.values()) {
    if (indexes.length < 2 || new Set(indexes.map((i) => rows[i]!.metric)).size !== 2) continue;
    const amounts = indexes.map((i) => amountKey(rows[i]!));
    if (
      amounts.some((v) => v === null) ||
      new Set(amounts).size !== 1 ||
      indexes.length !== 2 ||
      new Set(indexes.map((i) => rows[i]!.id)).size !== indexes.length
    ) {
      for (const index of indexes) result[index]!.conflict = true;
      continue;
    }
    const first = indexes[0]!;
    const second = indexes[1]!;
    result[first]!.evidence.push(...result[second]!.evidence);
    result[first]!.members.push(...result[second]!.members);
    result[first]!.duplicateCount = 1;
    removed.add(second);
  }
  return result.filter((_, index) => !removed.has(index));
}
