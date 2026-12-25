// Reward programmes: native quantity, buckets, observed expiry, estimate state
// and membership, each in its own block (addendum 08 §8).
//
// Three display rules are load-bearing here, not decoration.
//   * A quantity is shown in the programme's own unit. There is no yen column
//     for points and no combined total anywhere on this page.
//   * A bucket whose deadline is not confirmed stays in the deadline list as
//     「期限未確認」. It is never dropped for being undated.
//   * Confidence is written out. Every row says whether its date is
//     provider-observed or policy-estimated, and every reason code has text;
//     colour alone never carries the meaning.
import { displayLabel } from "../labels.ts";
import type { RewardProviderExpirySection } from "../../../../packages/domain/src/reward-expiry-observations.ts";
import type {
  ExchangeCandidate,
  ExchangeCondition,
} from "../../../../packages/domain/src/reward-exchange.ts";
import { type ReactNode } from "react";
import { useFeatures } from "../api.ts";
import { formatDecimal, formatDecimalText } from "../money.ts";
import { Badge, EmptyState, Kv, KvRow, Loading, Nullable, Panel, QueryBoundary } from "../ui.tsx";
import {
  useRewardExpiry,
  useRewardHoldings,
  validRewardExpiryBasis,
  type RewardExpiryBasis,
  type RewardExpiryRow,
  type RewardReadExpiryRow,
  type RewardExpiryPage,
  type RewardExchange,
  type RewardHoldingRow,
  type RewardQuantity,
  type RewardTime,
} from "../rewards-api.ts";

const BUCKET_LABELS: Record<string, string> = {
  regular: "通常",
  restricted: "用途限定",
  "time-limited": "期間限定",
  "pending-award": "付与予定",
  qualification: "資格指標",
  unclassified: "種類未確認",
};
const STATE_LABELS: Record<string, string> = {
  computed: "規約から算定",
  partial: "情報不足のため一部のみ",
  conflict: "表示期限と算定結果が不一致",
  "needs-rule-verification": "規約未確認",
};
const BASIS_LABELS: Record<string, string> = {
  "provider-observed": "取得元の表示",
  "policy-estimated": "規約からの推定",
  unknown: "期限未確認",
};
/** Displayed against computed, in words; never carried by colour alone. */
const AGREEMENT_LABELS: Record<string, string> = {
  agree: "取得元の表示期限と規約からの算定が一致しています",
  disagree: "取得元の表示期限と規約からの算定が異なります。両方を表示しています",
  "not-comparable":
    "照合できません（どちらかが無い、読み取れない、または暦日どうしとして比べられません）",
};
const VERIFICATION_LABELS: Record<string, string> = {
  verified: "規約の確認済み",
  "needs-rule-verification": "規約未確認",
};
const COMPLETENESS_LABELS: Record<string, string> = {
  complete: "取得範囲は完全",
  partial: "古い側が未取得",
  unknown: "完全性は未確認",
};
const HOLDING_KIND_LABELS: Record<string, string> = {
  "reward-points": "ポイント",
  "prepaid-balance": "前払式残高",
};
/**
 * Every uncertainty and reason code the API can return, in words. A code with
 * no entry is still shown verbatim rather than hidden.
 */
const REASON_LABELS: Record<string, string> = {
  history_incomplete: "取得できた履歴が途中からのため、延長活動の有無を確定できません",
  history_completeness_unknown: "履歴の完全性が未確認です",
  no_qualifying_activity_observed: "期限延長の対象になる活動を観測できていません",
  rule_not_verified: "この制度の規約を確認できていません",
  rule_family_unsupported: "規約の内容を計算方法へ落とし込めていません",
  rule_out_of_force: "この規約版の有効期間外です",
  bucket_kind_unclassified: "ポイントの種類が未確認のため、利用可能量や期限を算定できません",
  rule_bucket_kind_not_covered: "この規約はこの種類のポイントを対象にしていません",
  membership_required: "会員資格が条件に含まれます",
  membership_self_reported: "会員資格が自己申告で、取得元で確認できていません",
  membership_not_retroactive: "会員資格の適用期間が対象時点をさかのぼりません",
  membership_out_of_scope: "対象になる会員資格を確認できていません",
  deadline_zone_assumed: "期限のタイムゾーンは規約に明記がなく、仮置きです",
  provider_and_policy_differ: "取得元の表示期限と規約からの算定が異なります",
  provider_expiry_only: "取得元の表示期限だけがあり、算定との照合はできていません",
  no_expiry_under_verified_terms: "規約上、期限がないことを確認しています",
  acquisition_date_unknown: "取得日が分からないため期限を算定できません",
  activity_date_unknown: "活動日を読み取れませんでした",
  deadline_passed: "期限を過ぎています",
  qualification_measures_reported_separately: "資格指標は保有量と別に表示しています",
  unit_mismatch: "単位が異なるため合算していません",
  qualification_not_consumable: "資格指標は利用できる量ではありません",
  award_not_yet_held: "付与予定であり、まだ保有していません",
  observed_at_unparsed: "取得時刻の表記を読み取れませんでした",
  rule_transition_unconfirmed:
    "期限か起算日がこの規約版の適用期間を外れ、版の切替時の扱いが記録されていません",
  fixed_deadline_not_derivable:
    "この規約では期限が個別に決まり、取得元の表示以外に根拠がありません",
  qualifying_activity_policy_missing: "期限延長の対象になる活動の定義が見つかりません",
  deadline_calendar_unreadable:
    "期限を数える暦（タイムゾーンと日の区切り）の保存値を読み取れないため、期限を算定していません",
  provider_expiry_unparsed: "取得元の期限表示を読み取れませんでした",
  provider_expiry_not_a_calendar_date: "取得元の期限表示が暦日として成立しません",
  stored_expiry_invalid: "保存された期限の形式を読み取れませんでした",
  below_minimum: "最低交換数に届きません",
  capped_by_maximum: "1回に交換できる上限までの量です",
  rounded_down_to_increment: "交換単位に満たない分は残ります",
  bucket_kind_assumed_regular: "種類が未確認の分を、通常のポイントとみなして計算しています",
  some_buckets_excluded: "交換に使えない分と、種類が未確認の分は含めていません",
  holding_not_read: "保有量を読み取れていないため計算できません",
  offer_version_not_selected: "交換条件の版が複数あり、どれを使うか決められません",
  no_eligible_bucket: "この交換に使えるポイントを確認できません",
  displayed_expiry_unknown: "期限の表示がない分を含みます",
  offer_not_valid_at_clock: "この交換条件の適用期間外です",
  application_deadline_passed: "申込期限を過ぎています",
  offer_period_unknown: "この交換条件の適用期間を確認できません",
  quota_use_unknown: "期間あたりの上限をすでにどれだけ使ったかは分かりません",
  fee_applies: "手数料がかかります",
  quantity_not_exact: "保有量を読み取れないため計算できません",
  offer_set_too_large: "登録された交換条件が多すぎるため計算していません",
  offer_terms_unreadable: "読み取れない交換条件があり、その分は表示していません",
  holding_cut_by_page:
    "この残高の内訳がページの上限で途中までしか読めていないため、合計を出していません",
};

/** What each exchange gives, by its unit; a unit with no entry shows its reference. */
const UNIT_LABELS: Record<string, string> = {
  "miles:ana-mileage-club": "ANA マイル",
  "miles:delta-skymiles": "デルタ スカイマイル",
  "miles:jal-mileage-bank": "JAL マイル",
  "points:bic-camera": "ビックポイント",
  "points:d-point": "dポイント",
  "points:joshin": "ジョーシンポイント",
  "points:nanaco": "nanaco ポイント",
  "points:paypay": "PayPay ポイント",
  "points:ponta": "Ponta ポイント（au）",
  "points:rakuten": "楽天ポイント",
  "points:waon-point": "WAON POINT",
};
/** What the provider asks for and Kogane cannot check, to be read before applying. */
const CONDITION_LABELS: Record<ExchangeCondition, string> = {
  destination_member_number_required: "交換先の会員番号が必要",
  au_mobile_contract_required: "au・UQ mobile（5G）・povo1.0 の契約が必要",
  corporate_card_excluded: "法人カードは対象外",
  airline_card_points_excluded: "他の航空会社提携カードでためた分は対象外",
  receipt_step_required: "交換後に、店頭などでの受け取り操作が必要",
  account_link_required: "PayPay と V会員の連携（同じ電話番号）が必要",
  once_a_day: "1日1回まで",
  smbc_ana_card_uses_another_route: "三井住友カードが発行する ANA カードは別の手続き",
  ana_jcb_card_uses_another_route: "ANA JCB カードは専用の交換コース（比率が異なる）",
  waon_6900_card_only: "番号が 6900 で始まる WAON だけが対象（JMB WAON などは対象外）",
  docomo_business_members_excluded: "ドコモビジネスメンバーズは対象外",
  cannot_be_cancelled: "申込後の取り消しはできません",
  conditions_not_recorded: "申込条件は未登録",
};

function reasonText(code: string): string {
  return displayLabel(REASON_LABELS, code);
}

/**
 * A DOM id for a panel heading, built from the API's reference strings so that
 * the panel's `aria-labelledby` points at a real element. Only id-safe
 * characters survive; the references themselves are still printed verbatim.
 */
function domId(prefix: string, ...parts: string[]): string {
  return [prefix, ...parts].join("-").replace(/[^A-Za-z0-9_-]+/g, "-");
}

/**
 * A native quantity, set like an <Amount>: mono tabular digits with the unit
 * attached and muted. This number is not yen unless the unit says so.
 */
function Quantity({ quantity }: { quantity: RewardQuantity }): ReactNode {
  if (quantity.value.status !== "exact")
    return (
      <span>
        <Badge tone="warn" title={quantity.value.reasonCode}>
          未確定
        </Badge>{" "}
        <span className="reward-unit">{reasonText(quantity.value.reasonCode)}</span>
      </span>
    );
  return (
    <span className="amount">
      {formatDecimal(quantity.value.value)} <span className="reward-unit">{quantity.unitRef}</span>
    </span>
  );
}

/** An unconfirmed date is a warning in words; an absent one is a missing value. */
function Time({ time }: { time: RewardTime | null }): ReactNode {
  if (time === null) return <Nullable value={null} placeholder="期限の表示なし" />;
  if (time.kind === "unknown")
    return (
      <Badge tone="warn" title={time.reasonCode}>
        期限未確認
      </Badge>
    );
  if (time.kind === "period")
    return (
      <span>
        {time.start} 〜 {time.end}
      </span>
    );
  return (
    <span>
      {time.value}
      {time.zone ? <span className="reward-unit"> {time.zone}</span> : null}
    </span>
  );
}

function Codes({ codes }: { codes: string[] }): ReactNode {
  if (codes.length === 0) return null;
  return (
    <ul className="warning-list">
      {codes.map((code) => (
        <li key={code}>{reasonText(code)}</li>
      ))}
    </ul>
  );
}

function Holding({ holding }: { holding: RewardHoldingRow }): ReactNode {
  // Named by its holding: a page lists several, and each region is a landmark.
  const caption = `${holding.programRef}（${holding.holdingRef}）の保有内訳`;
  return (
    <Panel
      id={domId("reward-holding", holding.programId, holding.holdingRef)}
      title={`${holding.programRef}（${displayLabel(HOLDING_KIND_LABELS, holding.holdingKind)}）`}
      note={
        <>
          取得元 {holding.sourceId} ／ 単位 {holding.unitRef}。
          この数量は他のプログラムや円の残高と合計していません。
        </>
      }
    >
      <div className="table-scroll" role="region" aria-label={caption} tabIndex={0}>
        <table className="reward-holding-table">
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">区分</th>
              <th scope="col">数量</th>
              <th scope="col">利用制限</th>
              <th scope="col">取得元が表示した期限</th>
            </tr>
          </thead>
          <tbody>
            {holding.buckets.map((bucket) => (
              <tr key={bucket.bucketRef}>
                <td>{displayLabel(BUCKET_LABELS, bucket.kind)}</td>
                <td>
                  <Quantity quantity={bucket.quantity} />
                </td>
                <td>
                  {bucket.restrictionRefs.length === 0
                    ? "指定なし"
                    : bucket.restrictionRefs.join("、")}
                </td>
                <td>
                  <Time time={bucket.observedExpiry} />
                </td>
              </tr>
            ))}
            <tr>
              <th scope="row">利用できる量の合計</th>
              <td colSpan={3}>
                <Quantity quantity={holding.consumable} />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="panel-body">
        {holding.qualificationMeasures.length > 0 ? (
          <section className="reward-block">
            <h3>資格指標（利用できる量ではありません）</h3>
            <ul className="plain-list">
              {holding.qualificationMeasures.map((measure) => (
                <li key={measure.measureRef}>
                  {measure.metricRef}: <Quantity quantity={measure.quantity} />（
                  <Time time={measure.period} />）
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {holding.excluded.length > 0 ? (
          <section className="reward-block">
            <h3>合計に含めていないもの</h3>
            <ul className="plain-list">
              {holding.excluded.map((row) => (
                <li key={row.bucketRef}>
                  {displayLabel(BUCKET_LABELS, row.kind)}: {reasonText(row.reasonCode)}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <section className="reward-block">
          <h3>会員資格</h3>
          {holding.membership.length === 0 ? (
            <p className="reward-block-text">会員資格の記録はありません。</p>
          ) : (
            <ul className="plain-list">
              {holding.membership.map((state) => (
                <li key={`${state.tier}${state.source}`}>
                  {state.tier}（<Time time={state.valid} />）
                  {state.source === "provider" ? "取得元で確認" : "自己申告"}
                </li>
              ))}
            </ul>
          )}
        </section>
        {holding.exchange === undefined ? null : (
          <Exchange
            exchange={holding.exchange}
            caption={`${holding.programRef}（${holding.holdingRef}）の交換の見込み`}
          />
        )}
        <p className="footnote">
          表示されている量を円などへ換算した金額は出していません。換金の目安は、条件・手数料・期限を伴う
          個別の交換条件を指定したときにだけ算出できます。
        </p>
      </div>
    </Panel>
  );
}

/** One exchange, one row; the page that states its terms is linked by its name. */
function ExchangeRow({
  candidate,
  shared,
  showExpiry,
}: {
  candidate: ExchangeCandidate;
  shared: ReadonlySet<string>;
  showExpiry: boolean;
}): ReactNode {
  const name = displayLabel(UNIT_LABELS, candidate.toUnitRef);
  const terms = candidate.evidenceRefs.find((ref) => ref.startsWith("https://"));
  const reasons = candidate.reasonCodes.filter((code) => !shared.has(code));
  const minimum = `${formatDecimalText(candidate.minimum)} から ${formatDecimalText(candidate.increment)} 単位`;
  const maximum =
    candidate.maximumPerRequest === null
      ? ""
      : `、最大 ${formatDecimalText(candidate.maximumPerRequest)}`;
  return (
    <tr>
      <th scope="row">
        {terms === undefined ? (
          name
        ) : (
          <a href={terms} target="_blank" rel="noreferrer">
            {name}
          </a>
        )}
      </th>
      <td>
        {formatDecimalText(candidate.ratio.from)} → {formatDecimalText(candidate.ratio.to)}
        <div className="reward-unit">
          {minimum}
          {maximum}
        </div>
      </td>
      {candidate.use === null || candidate.receive === null || candidate.remainder === null ? (
        <td colSpan={3}>
          <Badge tone="warn">
            {candidate.state === "not-possible" ? "交換できません" : "計算できません"}
          </Badge>
        </td>
      ) : (
        <>
          <td className="amount">{formatDecimalText(candidate.use)}</td>
          <td className="amount">{formatDecimalText(candidate.receive)}</td>
          <td className="amount">{formatDecimalText(candidate.remainder)}</td>
        </>
      )}
      <td>
        <Nullable value={candidate.creditExpectedBy} placeholder="—" />
      </td>
      <td>
        <ul className="plain-list">
          {showExpiry && candidate.earliestDisplayedExpiry !== null ? (
            <li>
              最も早い期限: <Time time={candidate.earliestDisplayedExpiry} />
            </li>
          ) : null}
          {reasons.map((code) => (
            <li key={code}>{reasonText(code)}</li>
          ))}
          {candidate.conditions.map((code) => (
            <li key={code}>{displayLabel(CONDITION_LABELS, code)}</li>
          ))}
        </ul>
      </td>
    </tr>
  );
}

/**
 * What the holding would become if all of it that can be exchanged went to one
 * destination today. Rows are alternatives over one balance, never a sum.
 */
function Exchange({ exchange, caption }: { exchange: RewardExchange; caption: string }): ReactNode {
  const { candidates, reasonCode } = exchange;
  // Most programmes have no stored offer: a heading over nothing says less than none.
  if (reasonCode === "no_stored_offer") return null;
  // Said once below the table instead of on every row.
  const shared = new Set(
    candidates.length < 2
      ? []
      : candidates[0]!.reasonCodes.filter((code) =>
          candidates.every((candidate) => candidate.reasonCodes.includes(code)),
        ),
  );
  // One line for the table while every row counts the same earliest expiry.
  const expiry = candidates[0]?.earliestDisplayedExpiry ?? null;
  const sameExpiry = candidates.every(
    (candidate) => JSON.stringify(candidate.earliestDisplayedExpiry) === JSON.stringify(expiry),
  );
  return (
    <section className="reward-block">
      <h3>{exchange.appliedOn} に全部を1つの交換先へ申し込んだ場合の見込み</h3>
      {candidates.length === 0 ? null : (
        <div className="table-scroll" role="region" aria-label={caption} tabIndex={0}>
          <table className="reward-exchange-table">
            <caption className="visually-hidden">{caption}</caption>
            <thead>
              <tr>
                <th scope="col">交換先</th>
                <th scope="col">交換比率と単位</th>
                <th scope="col">使う量</th>
                <th scope="col">受け取る量</th>
                <th scope="col">残る量</th>
                <th scope="col">届く日の目安（遅い方）</th>
                <th scope="col">確認すること</th>
              </tr>
            </thead>
            <tbody>
              {candidates.map((candidate) => (
                <ExchangeRow
                  key={`${candidate.offerId}@${candidate.version}`}
                  candidate={candidate}
                  shared={shared}
                  showExpiry={!sameExpiry}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {expiry === null || !sameExpiry ? null : (
        <p className="reward-block-text">
          取得元が表示する最も早い期限: <Time time={expiry} />
        </p>
      )}
      <Codes codes={[...(reasonCode === null ? [] : [reasonCode]), ...shared]} />
      {candidates.length === 0 ? null : (
        <p className="footnote">
          各行は同じ残高を使う別々の選択肢で、足し合わせられません。この画面から交換は申し込めません。
        </p>
      )}
    </section>
  );
}

function Expiry({ row }: { row: RewardExpiryRow }): ReactNode {
  // One table per holding and rule; the rule alone can repeat across holdings.
  const caption = `${row.holdingRef} ／ ${row.ruleRef} の期限の内訳`;
  return (
    <Panel
      id={domId("reward-expiry", row.holdingRef, row.ruleRef)}
      // Named by its holding too: one rule can apply to several holdings.
      title={`${row.ruleRef}（${row.holdingRef}）`}
      note={
        <>
          判定: {displayLabel(STATE_LABELS, row.state)} ／ 規約の確認状況:{" "}
          {row.verification === "verified" ? "確認済み" : "未確認"} ／ 期限の基準時間帯:{" "}
          {row.deadlineZone}
          {row.deadlineZoneBasis === "assumed" ? "（規約に明記なし・仮置き）" : "（規約に明記）"}
        </>
      }
    >
      <div className="table-scroll" role="region" aria-label={caption} tabIndex={0}>
        <table className="reward-expiry-table">
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">対象</th>
              <th scope="col">数量</th>
              <th scope="col">期限</th>
              <th scope="col">根拠</th>
              <th scope="col">取得元の表示</th>
              <th scope="col">規約からの算定</th>
            </tr>
          </thead>
          <tbody>
            {/* Undated buckets stay in this list: an unknown deadline is a row,
              not an omission. */}
            {row.rows.map((bucket) => (
              <tr key={bucket.bucketRef}>
                <td>{bucket.bucketRef}</td>
                <td>
                  <Quantity quantity={bucket.quantity} />
                </td>
                <td>
                  <Time time={bucket.deadline} />
                </td>
                <td>{displayLabel(BASIS_LABELS, bucket.basis)}</td>
                <td>
                  <Time time={bucket.providerObserved} />
                </td>
                <td>
                  <Time time={bucket.policyEstimated} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {row.uncertaintyCodes.length > 0 ? (
        <div className="panel-body">
          <Codes codes={row.uncertaintyCodes} />
        </div>
      ) : null}
    </Panel>
  );
}

/**
 * One bucket's deadline from both sides: the provider's display as observed,
 * and the computed answer with the rule version, activity and membership it
 * used — or the one reason it could not be computed. A missing basis is said
 * in words; it is never shown as "no expiry".
 */
function ExpiryBasisView({ basis }: { basis: RewardExpiryBasis | null }): ReactNode {
  if (basis === null)
    return (
      <p className="footnote">
        この判定には、表示期限と算定期限を分けた根拠の記録がありません（記録を始める前の判定か、保存された根拠を読み取れませんでした）。
      </p>
    );
  const { displayed, computed, agreement } = basis;
  return (
    <>
      <section className="reward-block">
        <h3>取得元が表示した期限（観測）</h3>
        {displayed === null ? (
          <p className="reward-block-text">取得元は期限を表示していません。</p>
        ) : (
          <Kv>
            <KvRow label="表示">
              <Time time={displayed.value} />
              {displayed.value.kind === "unknown"
                ? ` ${reasonText(displayed.value.reasonCode)}`
                : null}
            </KvRow>
            <KvRow label="取得時点">
              <Time time={displayed.observedAt} />
            </KvRow>
            <KvRow label="取得元の記録">{displayed.sourceFactRefs.join("、")}</KvRow>
          </Kv>
        )}
      </section>
      <section className="reward-block">
        <h3>規約からの算定（導出）</h3>
        <Kv>
          <KvRow label="結果">
            {computed.status === "date" ? (
              <Time time={computed.value} />
            ) : computed.status === "no-expiry" ? (
              "確認済みの規約上、期限はありません"
            ) : (
              <>
                <Badge tone="warn">算定できません</Badge> {reasonText(computed.reasonCode ?? "")}
              </>
            )}
          </KvRow>
          <KvRow label="規約版">
            {computed.rule.ruleRef}（{displayLabel(VERIFICATION_LABELS, computed.rule.verification)}
            ）
          </KvRow>
          <KvRow label="適用期間">
            {computed.rule.validPeriod === null ? (
              "期間の定めなし"
            ) : (
              <Time time={computed.rule.validPeriod} />
            )}
          </KvRow>
          <KvRow label="規約の根拠">
            {computed.rule.evidenceRefs.length === 0
              ? "記録なし"
              : computed.rule.evidenceRefs.join("、")}
          </KvRow>
          {computed.activity === null ? null : (
            <KvRow label="活動履歴">
              {computed.activity.anchorActivityRef === null || computed.activity.anchorDate === null
                ? "対象になる活動なし"
                : `履歴で最も新しい対象の取引: ${computed.activity.anchorDate.value}（${computed.activity.anchorActivityRef}）`}{" "}
              ／ {displayLabel(COMPLETENESS_LABELS, computed.activity.completeness)}
              {computed.activity.completeness === "unknown"
                ? "（履歴に出ない取引で期限が延びることがあります）"
                : ""}{" "}
              <span className="dim">{computed.activity.windowRef}</span>
            </KvRow>
          )}
          {computed.membership === null ? null : (
            <KvRow label="会員資格">
              必要: {computed.membership.requiredTiers.join("、")} ／{" "}
              {computed.membership.claims.length === 0
                ? "該当する記録なし"
                : computed.membership.claims
                    .map(
                      (claim) =>
                        `${claim.tier}（${claim.source === "provider" ? "取得元で確認" : "自己申告"}）`,
                    )
                    .join("、")}
            </KvRow>
          )}
          <KvRow label="照合">{displayLabel(AGREEMENT_LABELS, agreement)}</KvRow>
        </Kv>
        <Codes codes={computed.uncertaintyCodes} />
      </section>
    </>
  );
}

function ReadExpiry({ row }: { row: RewardReadExpiryRow }): ReactNode {
  const codes = [...new Set([...row.reasonCodes, ...row.uncertaintyCodes])];
  // The response check already refused a malformed basis; a row rendered
  // without that check still shows one as "not recorded", never trusted.
  const basis = validRewardExpiryBasis(row.expiryBasis) ? row.expiryBasis : null;
  return (
    <Panel
      id={domId("reward-read-expiry", row.holdingRef, row.ruleRef, row.bucketRef)}
      // Named by its bucket and rule too: a programme can hold several buckets
      // of one kind, and the snapshot holds one row per bucket for every rule
      // version of the programme. The holding is not needed: a bucket
      // reference already names the provider account it came from.
      title={`${row.programId} ／ ${displayLabel(BUCKET_LABELS, row.bucketKind)}（${row.bucketRef} ／ 規約 ${row.ruleRef}）`}
      note={<>判定: {displayLabel(STATE_LABELS, row.state)}</>}
    >
      <div className="panel-body">
        <Kv>
          <KvRow label="数量">
            <Quantity quantity={row.quantity} />
          </KvRow>
          <KvRow label="期限">{row.expiresOn ?? <Badge tone="warn">期限未確認</Badge>}</KvRow>
          <KvRow label="根拠">{displayLabel(BASIS_LABELS, row.basis)}</KvRow>
          <KvRow label="取得元の表示">
            <Time time={row.providerObserved} />
          </KvRow>
          <KvRow label="規約からの算定">
            <Time time={row.policyEstimated} />
          </KvRow>
        </Kv>
        <Codes codes={codes} />
        <ExpiryBasisView basis={basis} />
      </div>
    </Panel>
  );
}

function ProviderExpirySection({ section }: { section: RewardProviderExpirySection }): ReactNode {
  return (
    <Panel
      id={domId("reward-provider-expiry", section.holdingRef, section.parentBucketRef)}
      // One section per provider bucket: two accounts of one programme are two
      // sections, told apart by the bucket they describe.
      title={`${section.programId === "program:j-point" ? "J-POINT" : section.programId} ／ 取得元の失効予定表示（${section.parentBucketRef}）`}
      note="保有ポイントのうち、取得元が失効予定として表示した分です。合計残高へは加算しません。"
    >
      <div className="panel-body">
        {section.coverage !== "observed" ? (
          <p>
            取得元の期限表示{section.coverage === "not-displayed" ? "なし" : "未確認"} ／ 期限未確認
          </p>
        ) : section.displays.length === 0 ? (
          <p>取得元の表示範囲に失効予定量の記載なし ／ 期限未確認</p>
        ) : (
          section.displays.map((display) => (
            <Kv key={display.displayRef}>
              <KvRow label="失効予定の部分量">
                <Quantity quantity={display.quantity} />
              </KvRow>
              <KvRow label="取得元の表示期限">
                <Time time={display.expires} />
              </KvRow>
            </Kv>
          ))
        )}
        <Kv>
          <KvRow label="観測時点">
            <Time time={section.observedAt} />
          </KvRow>
          <KvRow label="元観測">{section.sourceFactRefs.join(" ／ ")}</KvRow>
        </Kv>
      </div>
    </Panel>
  );
}
/** The READ endpoint returns estimates and non-additive provider display sections. */
export function RewardExpiryResults({ data }: { data: RewardExpiryPage }): ReactNode {
  if ("snapshot" in data)
    return (
      <>
        <p className="footnote">
          判定時点: {data.snapshot.evaluatedAt} ／ 暦の基準: {data.snapshot.evaluationCalendar}
        </p>
        {data.providerObservedLots?.rows.map((lot) => (
          <Panel
            key={lot.bucketRef}
            id={domId("reward-observed-lot", lot.holdingRef, lot.bucketRef)}
            title={"J-POINT ／ 失効予定月 " + lot.expiresMonth}
            note="取得元が獲得分ごとに表示した月です。日付は未確定です。合計残高へは加算しません。"
          >
            <div className="panel-body">
              <Kv>
                <KvRow label="失効予定のポイント">
                  <Quantity quantity={lot.quantity} />
                </KvRow>
                <KvRow label="獲得分">{lot.bucketRef}</KvRow>
                <KvRow label="元観測">{lot.sourceFactRef}</KvRow>
              </Kv>
            </div>
          </Panel>
        ))}
        {data.providerObservedLots?.counts.leftOut.map((left) => (
          <p key={left.reasonCode} className="footnote">
            J-POINT ／{" "}
            {left.reasonCode === "lot_expiry_not_displayed"
              ? "失効予定月の表示なし"
              : "失効予定月を確認できません"}
            （{left.count} 件）
          </p>
        ))}
        {(data.providerDisplaySections ?? []).map((section) => (
          <ProviderExpirySection key={section.parentBucketRef} section={section} />
        ))}
        {data.rows.map((row) => (
          <ReadExpiry key={`${row.holdingRef}:${row.ruleRef}:${row.bucketRef}`} row={row} />
        ))}
        {data.page.hasMore ? (
          <p className="footnote">表示は先頭 {data.page.limit} 件です。残りは取得していません。</p>
        ) : null}
      </>
    );
  return (
    <>
      {data.rows.map((row) => (
        <Expiry key={`${row.holdingRef}:${row.ruleRef}`} row={row} />
      ))}
      {data.coverage.truncated ? (
        <p className="footnote">
          表示は先頭 {data.coverage.limit} 件です。残りは取得していません。
        </p>
      ) : null}
    </>
  );
}

export function RewardsPage(): ReactNode {
  const features = useFeatures();
  const holdings = useRewardHoldings();
  const expiry = useRewardExpiry();
  if (!features.known) return <Loading label="ポイント・前払式残高" />;
  return (
    <>
      <div className="page-head">
        <h1>ポイント・前払式残高</h1>
        <p className="lede">
          プログラムごとの保有量、用途別の内訳、取得元が表示した期限、規約からの期限の見込み、
          会員資格、資格指標を分けて表示します。円建ての合計や純資産へは加算しません。
        </p>
      </div>
      {/* Without the reward routes nothing is requested, so nothing is loading either. */}
      {!features.rewards ? (
        <EmptyState>この接続先はポイント・前払式残高を提供していません。</EmptyState>
      ) : (
        <RewardResults holdings={holdings} expiry={expiry} />
      )}
    </>
  );
}

function RewardResults({
  holdings,
  expiry,
}: {
  holdings: ReturnType<typeof useRewardHoldings>;
  expiry: ReturnType<typeof useRewardExpiry>;
}): ReactNode {
  // Each block states its own bound ("表示は先頭 N 件です"); the shared notice's
  // next-500 link would reopen this page at the same first page, which is all
  // it requests.
  return (
    <>
      <QueryBoundary
        query={holdings}
        label="ポイント保有"
        coverageNotice={false}
        isEmpty={(data) => data.rows.length === 0}
        empty={<EmptyState>保有の記録がまだありません。</EmptyState>}
      >
        {(data) => (
          <>
            {data.rows.map((holding) => (
              <Holding key={`${holding.programId}${holding.holdingRef}`} holding={holding} />
            ))}
            {data.coverage.truncated ? (
              <p className="footnote">
                表示は先頭 {data.coverage.limit} 件です。残りは取得していません。
              </p>
            ) : null}
          </>
        )}
      </QueryBoundary>
      <QueryBoundary
        query={expiry}
        label="期限の表示・見込み"
        coverageNotice={false}
        isEmpty={(data) =>
          data.rows.length === 0 &&
          (!("snapshot" in data) ||
            ((data.providerDisplaySections ?? []).length === 0 && !data.providerObservedLots))
        }
        empty={<EmptyState>期限を判定できる規約がまだありません。</EmptyState>}
      >
        {(data) => (
          <>
            <RewardExpiryResults data={data} />
            <p className="footnote">
              期限が確認できない残高も一覧から外さず「期限未確認」として残しています。
              交換の可否や必要な手続きは、この画面では実行できません。
            </p>
          </>
        )}
      </QueryBoundary>
    </>
  );
}
