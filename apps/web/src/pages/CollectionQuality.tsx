import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { getJson } from "../api.ts";
import { Time } from "../changes-since.tsx";
import { Link, useLocation } from "../router.tsx";
import { EmptyState, Kv, KvRow, Panel, QueryBoundary } from "../ui.tsx";
import {
  COLLECTION_QUALITY_PATH,
  COLLECTION_STATUS_VIEW,
  STATUS_DEGRADED_AFTER_DAYS,
  type CollectionStatus,
  type CollectionStatusRun,
  type CollectionStatusState,
  type AccountCoverage,
  type AccountCoveragePeriod,
  type AccountStanding,
  type CollectionQualityPeriod,
  type MappingStatus,
  type ObservationKind,
  type CollectionQualityCell,
  type CollectionQualityCells,
  type CollectionQualitySchedule,
  type CollectionQualitySummary,
  type CellReason,
  type CollectionFreshness,
  type DataTypeStatus,
  type ProviderDataType,
  type ProviderDataTypeEntry,
  type SourceReason,
} from "../../../../packages/observation-shared/src/collection-quality-contract.ts";

const QUALITY_REASON_LABELS: Record<CellReason | SourceReason, string> = {
  no_collector: "収集方法が登録されていません",
  no_schedule: "実行予定がありません",
  schedule_disabled: "定期実行を停止しています",
  schedule_unsupported: "定期実行は未対応です",
  schedule_never_ran: "実行記録がありません",
  occurrence_running: "実行中・結果待ちです",
  occurrence_failed: "最終試行が失敗しました",
  occurrence_uncertain: "最終試行の結果を確認できません",
  occurrence_not_dispatched: "収集の呼び出し前に停止しました",
  user_action_required: "本人による認証・操作が必要です",
  lease_held: "実行中または実行の終了を確認できません",
  terminal_unrecorded: "取得結果がまだ届いていません",
  terminal_registration_pending: "取得結果の登録待ちです",
  terminal_registration_blocked: "取得結果の登録が拒否されました",
  acquisition_partial: "取得元の結果は一部のみです",
  acquisition_failed: "取得元で失敗しました",
  coverage_partial: "取得範囲は一部のみです",
  coverage_unknown: "取得範囲の完全性が不明です",
  unregistered_terminals: "未登録の取得結果があります",
  no_registered_run: "保存済みの取得記録がありません",
  latest_run_not_successful: "最新の取得は成功していません",
  dataset_withheld: "公開を保留しているデータがあります",
  unit_without_artifacts: "この口座・カードの原本ファイルがありません",
  unit_outcome_unknown: "この口座・カードの取得結果が不明です",
  identity_unresolved: "対応が未確定の口座があります",
  identity_not_recorded: "口座の対応付けがまだ記録されていません",
  published_without_observations:
    "公開された解析に観測行がありません（取引ゼロの証明ではありません）",
  retention_not_assessed: "取得元の保持上限による欠落は未判定です",
  run_not_successful: "この取得記録は成功していません",
  unit_failed: "この口座・カードの取得が不完全です",
  raw_not_reachable: "原本の保存記録に到達できません",
  parse_not_queued: "解析待ちに登録されていません",
  not_parse_eligible: "解析対象にできません",
  parse_pending: "解析待ち・解析中です",
  parse_failed: "解析が失敗しました",
  parser_rejected: "解析が拒否されました",
  parse_unpublished: "解析済みですが公開されていません",
  coverage_incomplete: "ページや対象範囲の完全性が確認できません",
  coverage_not_recorded: "解析の網羅性が記録されていません",
  newer_capture_not_current: "新しい取得を公開に採用できず、過去の取得を表示しています",
  no_current_capture: "現在の表示に採用された取得がありません",
  period_unplaced: "対象期間を確定できません",
  query_rule_not_composed: "現在の表示との対応が未確認です",
  not_in_latest_run: "より新しい実行に、このデータがありません",
};
const instant = (value: string | null): string => (value === null ? "記録なし・未確認" : value);
/** `collection-freshness-v1`: the age of the capture the data stands on, and why it is not fresh. */
function freshnessText(value: CollectionFreshness): string {
  const age =
    value.ageDays === null
      ? "取得なし"
      : value.ageDays === 0
        ? "当日の取得"
        : `${value.ageDays}日前の取得`;
  switch (value.state) {
    case "same-day":
    case "recent":
      return age;
    case "stale":
      return `古い（${age}）`;
    case "human-required":
      return `本人操作待ち（${age}）`;
    case "disabled":
      return `定期実行の停止中（${age}）`;
    case "no-capture":
      return "取得なし";
  }
}
const DATA_TYPE_LABELS: Record<ProviderDataType, string> = {
  balance: "残高",
  cash_movement: "入出金明細",
  card_usage: "カード利用明細",
  card_statement: "カードの請求・支払額",
  position: "保有銘柄・数量",
  execution: "約定・取引履歴",
  settlement_cash: "証券口座の預り金と入出金",
  asset_transfer: "証券・暗号資産の入出庫",
  income: "配当・分配金・利息・報酬",
  valuation_history: "評価額・資産推移・実現損益",
  term_deposit: "定期預金等の契約明細",
  document: "取引報告書・電子交付書面",
  fx_rate: "為替レート",
  reward_balance: "ポイント残高",
  reward_activity: "ポイント履歴",
  reward_expiry: "ポイントの有効期限",
};
const DATA_TYPE_STATUS_LABELS: Record<DataTypeStatus, string> = {
  collected: "収集・解析済み",
  partial: "一部のみ収集",
  not_collected: "未収集",
};
function DataTypes({ entries }: { entries: readonly ProviderDataTypeEntry[] | null }): ReactNode {
  if (entries === null)
    return (
      <p className="panel-body">この取得元のデータ種別一覧はありません（収集方法が未登録）。</p>
    );
  return (
    <ul className="panel-body">
      {entries.map((entry) => (
        <li key={entry.type} data-status={entry.status}>
          {DATA_TYPE_LABELS[entry.type]}: {DATA_TYPE_STATUS_LABELS[entry.status]}{" "}
          <code>{entry.type}</code>
          {entry.parsers.length ? (
            <>
              {" "}
              · 解析:{" "}
              {entry.parsers.map((parser) => (
                <code key={parser}>{parser} </code>
              ))}
            </>
          ) : null}
          {entry.issue !== null ? (
            <>
              {" "}
              ·{" "}
              <a href={`https://github.com/risu729/kogane/issues/${entry.issue}`}>
                残りの対応 #{entry.issue}
              </a>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
function Freshness({ value }: { value: CollectionFreshness }): ReactNode {
  return (
    <span className="freshness" data-state={value.state}>
      {freshnessText(value)}
    </span>
  );
}
function Reasons({ codes }: { codes: readonly (CellReason | SourceReason)[] }): ReactNode {
  return (
    <ul className="warning-list">
      {codes.map((code) => (
        <li key={code}>
          {QUALITY_REASON_LABELS[code]} <code>{code}</code>
        </li>
      ))}
    </ul>
  );
}
function Schedule({ value }: { value: CollectionQualitySchedule }): ReactNode {
  return (
    <article className="panel-body">
      <h3>{value.id}</h3>
      <p>
        {value.supported
          ? value.enabled
            ? "定期実行が有効"
            : "定期実行を停止中"
          : "自動実行は未対応"}{" "}
        · {value.kind}
      </p>
      <Kv>
        <KvRow label="次回の予定時刻">{instant(value.nextNominalAt)}</KvRow>
        <KvRow label="メンテナンス考慮後の予定">{instant(value.nextRunAt)}</KvRow>
        <KvRow label="実際の Alarm 予約">
          {value.alarm.status === "unavailable"
            ? "予約状態を確認できません"
            : value.alarm.actualAt === null
              ? "予約なし（確認済み）"
              : value.alarm.actualAt}
        </KvRow>
        {value.alarm.status === "observed" &&
        ((value.enabled &&
          (value.alarm.actualAt === null || value.alarm.actualAt !== value.nextRunAt)) ||
          (!value.enabled && value.alarm.actualAt !== null)) ? (
          <KvRow label="予約の不一致">
            設定と実際の予約が一致していません。予約の反映待ち・停止状態を確認してください。
          </KvRow>
        ) : null}
        <KvRow label="最後の予定時刻">{instant(value.latest?.nominalAt ?? null)}</KvRow>
        <KvRow label="最後の試行開始">{instant(value.latest?.startedAt ?? null)}</KvRow>
        <KvRow label="試行の終了">{instant(value.latest?.finishedAt ?? null)}</KvRow>
        <KvRow label="試行の状態">
          {value.latest?.status ?? "実行記録なし"}{" "}
          {value.latest?.failureCode ? <code>{value.latest.failureCode}</code> : null}
        </KvRow>
        <KvRow label="実行の占有開始">{instant(value.leaseStartedAt)}</KvRow>
      </Kv>
      {value.latest?.terminals.map((terminal, index) => (
        <p key={index}>
          {terminal.collector}: 取得 {terminal.outcome ?? "不明"} / 範囲{" "}
          {terminal.coverage ?? "不明"} / 保存 {terminal.registration}
          {terminal.blockedCode ? (
            <>
              {" "}
              · <code>{terminal.blockedCode}</code>
            </>
          ) : null}
          {terminal.failureCode ? (
            <>
              {" "}
              · <code>{terminal.failureCode}</code>
            </>
          ) : null}
          {terminal.fetchRunId !== null ? (
            <>
              {" "}
              · <Link to={`/runs/r_${terminal.fetchRunId}`}>取得記録</Link>
            </>
          ) : null}
        </p>
      ))}
    </article>
  );
}
function QualityCell({ value }: { value: CollectionQualityCell }): ReactNode {
  const n = value.newest;
  return (
    <Panel
      title={`${value.dataset ?? "データ種別不明"} / ${value.unitKey ?? "口座・カードの区分なし"}`}
    >
      <div className="panel-body">
        <p>
          期間:{" "}
          {value.period.kind === "latest" ? "期間の区分なし" : (value.period.value ?? "期間未確定")}{" "}
          {value.period.state ?? ""} · 解析: {value.parser ?? "解析の指定なし"}
        </p>
        <Kv>
          <KvRow label="新しさ">
            <Freshness value={value.freshness} />
          </KvRow>
          <KvRow label={n.artifacts === 0 ? "原本がない試行の時刻" : "最新の取得時刻"}>
            {n.capturedAt} · <Link to={`/runs/r_${n.fetchRunId}`}>取得記録</Link>
          </KvRow>
          <KvRow label="取得">
            {n.runSucceeded ? "実行成功" : "成功未確認"} /{" "}
            {n.unitFailed
              ? "口座・カードの取得不完全"
              : n.artifacts === 0
                ? "原本なし・完全性未確認"
                : "記録された原本を対象"}{" "}
            {n.unitFailureCode ? <code>{n.unitFailureCode}</code> : null}
          </KvRow>
          <KvRow label="原本の保存">
            {n.artifacts === 0
              ? "原本なし。空の履歴や完全取得を意味しません。"
              : `${n.rawStored} / ${n.artifacts} ファイルの保存記録あり（実ファイルの存在はダウンロード時に確認）`}
          </KvRow>
          <KvRow label="解析">
            公開 {n.parses.published} / 待機 {n.parses.pending} / 失敗 {n.parses.failed} / 未公開{" "}
            {n.parses.unpublished} / 未登録 {n.parses.notQueued} / 対象外 {n.parses.notEligible}
          </KvRow>
          <KvRow label="採用・公開">
            {value.state === "current"
              ? "最新の取得が現在の表示対象"
              : value.state === "older-current"
                ? "過去の取得が現在の表示対象"
                : "現在の表示対象なし"}{" "}
            ·{" "}
            {n.parses.published === 0
              ? "保存された観測は未集計（公開された解析なし）"
              : `保存された観測 ${n.observations} 件`}
          </KvRow>
          <KvRow label="現在の表示の取得時刻">
            {instant(value.current?.capturedAt ?? null)}{" "}
            {value.current ? (
              <Link to={`/runs/r_${value.current.fetchRunId}`}>採用された取得記録</Link>
            ) : null}
          </KvRow>
          <KvRow label="口座の対応">
            {n.parses.published === 0 || value.reasons.includes("identity_not_recorded")
              ? "未確定の観測は未集計（口座の対応付けの記録なし）。"
              : `未確定の観測 ${n.unresolvedIdentities} 件。`}
            取得単位のキーと整理済みの口座は同一とは限りません。
          </KvRow>
          <KvRow label="網羅性">
            不完全な解析の宣言 {n.incompleteCoverage}{" "}
            件。公開・採用だけでは全履歴の取得を証明できません。
          </KvRow>
        </Kv>
        <Reasons codes={value.reasons} />
        {[...n.failureCodes, ...n.coverageCauses].length > 0 ? (
          <p>
            解析・網羅性の理由:{" "}
            {[...new Set([...n.failureCodes, ...n.coverageCauses])].map((code) => (
              <code key={code}>{code} </code>
            ))}
          </p>
        ) : null}
      </div>
    </Panel>
  );
}
function SourceCells({ sourceId, offset }: { sourceId: string; offset: number }): ReactNode {
  const query = useQuery({
    queryKey: ["collection-quality", sourceId, offset],
    queryFn: ({ signal }) =>
      getJson<CollectionQualityCells>(
        // The page shows every cell; the route's default is the summary (ADR 0123).
        `${COLLECTION_QUALITY_PATH}/${encodeURIComponent(sourceId)}?offset=${offset}&detail=full`,
        signal,
      ),
  });
  return (
    <QueryBoundary query={query} label="取得・解析・公開の状態">
      {(data) => (
        <>
          <h2>口座・カード × データ種別 × 期間</h2>
          <p>
            このページは {offset + 1}{" "}
            件目からの保存記録です。対象外・未宣言の口座や期間は列挙できません。新しさは現在の表示に採用された取得の日付から{" "}
            {data.freshnessAsOf.date}
            （日本時間）までの日数です。4日以上前の取得は「古い」と表示し、本人の操作待ちや定期実行の停止が理由のときはそれぞれ「本人操作待ち」「定期実行の停止中」と表示します。
          </p>
          {query.dataUpdatedAt ? (
            <p>
              表示を読んだ時刻: <Time value={new Date(query.dataUpdatedAt).toISOString()} />
              （日本時間）
            </p>
          ) : null}
          {data.cells.length === 0 ? (
            <EmptyState>
              この範囲の取得・解析記録がありません。完全取得や取引ゼロとは判定できません。
            </EmptyState>
          ) : (
            data.cells.map((value) => (
              <QualityCell
                key={JSON.stringify([
                  value.dataset,
                  value.parser,
                  value.unitKey,
                  value.period,
                  value.currentRule,
                ])}
                value={value}
              />
            ))
          )}
          <nav aria-label="収集品質のページ">
            {offset > 0 ? (
              <Link
                to={`/collection-quality?source=${encodeURIComponent(sourceId)}&offset=${Math.max(0, offset - data.coverage.limit)}`}
              >
                前のページ
              </Link>
            ) : null}
            {data.coverage.nextOffset !== null ? (
              <Link
                to={`/collection-quality?source=${encodeURIComponent(sourceId)}&offset=${data.coverage.nextOffset}`}
              >
                次のページ（続きあり）
              </Link>
            ) : null}
          </nav>
          <p>
            {data.coverage.truncated
              ? "続きがあります。このページだけでは対象全体を検証できません。"
              : "このページが保存記録の末尾です。取得元の全範囲の網羅性は別の確認が必要です。"}
          </p>
        </>
      )}
    </QueryBoundary>
  );
}
const KIND_LABELS: Record<ObservationKind, string> = {
  transaction: "取引",
  balance: "残高",
  position: "保有",
  valuation: "評価額",
};
const MAPPING_STATUS_LABELS: Record<MappingStatus, string> = {
  identified: "口座を特定済み",
  "provider-local": "取得元の中だけで区別した口座",
  aggregate: "集計された区分",
  unresolved: "口座の対応が未確定",
};
const STANDING_LABELS: Record<AccountStanding, string> = {
  current: "最新の取得が現在の表示対象",
  "older-current": "過去の取得が現在の表示対象（新しい取得は採用されていません）",
  "newest-not-current": "最新の取得にのみあり、現在の表示対象ではありません",
};
function periodLabel(period: CollectionQualityPeriod): string {
  if (period.kind === "latest") return "期間の区分なし";
  return `${period.value ?? "期間未確定"}${period.state ? ` ${period.state}` : ""}`;
}
function AccountPeriod({ value }: { value: AccountCoveragePeriod }): ReactNode {
  return (
    <li>
      <p>
        期間: {periodLabel(value.period)} · 取得単位: {value.unitKey ?? "区分なし"} ·{" "}
        {STANDING_LABELS[value.standing]}
      </p>
      <p>
        取得時刻 {value.capture.capturedAt} ·{" "}
        <Link to={`/runs/r_${value.capture.fetchRunId}`}>取得記録</Link> · この口座の観測{" "}
        {value.observations} 件 · 新しさ: <Freshness value={value.freshness} />
      </p>
      <Reasons codes={value.reasons} />
    </li>
  );
}
function SourceAccounts({ sourceId }: { sourceId: string }): ReactNode {
  const query = useQuery({
    queryKey: ["collection-quality", sourceId, "accounts"],
    queryFn: ({ signal }) =>
      getJson<AccountCoverage>(
        // A literal suffix (ACCOUNT_COVERAGE_SUFFIX), so the UI/MCP parity scan
        // sees the route. The page shows every period: it asks for the full
        // answer, the route's default being the summary (ADR 0123, amendment
        // 2026-11-20).
        `${COLLECTION_QUALITY_PATH}/${encodeURIComponent(sourceId)}/accounts?detail=full`,
        signal,
      ),
  });
  return (
    <QueryBoundary query={query} label="口座ごとの取得状況">
      {(data) => (
        <>
          <h2>口座 × データ種別 × 期間</h2>
          <p>
            この取得元の保存記録 {data.cells}{" "}
            件を、観測が対応付けられた口座ごとに並べます。保存記録のない期間は列挙できず、欠落とも取得済みとも判定しません。別の取得元にある同じ口座は、その取得元で表示します。
          </p>
          <p>
            新しさは、各期間に表示する取得の日付から {data.freshnessAsOf.date}
            （日本時間）までの日数です。口座とデータ種別の新しさは、その中で最も新しい取得のものです。現在の表示への採用状況は、各期間に別に表示します。
          </p>
          <Panel title="口座表示の提供元データ種別">
            <DataTypes entries={data.dataTypes} />
          </Panel>
          {data.accounts.length === 0 ? (
            <EmptyState>
              口座に対応付けられた観測がありません。取得や取引がないことの証明ではありません。
            </EmptyState>
          ) : (
            data.accounts.map((account) => (
              <Panel
                key={account.accountId}
                // A stored label may be empty; the heading still names the panel.
                title={account.label.trim() === "" ? "ラベルのない口座" : account.label}
              >
                <div className="panel-body">
                  <p>
                    口座 <code>{account.accountId}</code> ·{" "}
                    {account.statuses.map((status) => MAPPING_STATUS_LABELS[status]).join(" / ")} ·
                    新しさ: <Freshness value={account.freshness} />
                  </p>
                  {account.dataTypes.map((type) => (
                    <section key={`${type.dataset}/${type.parser}/${type.kind}`}>
                      <h3>
                        {type.providerTypes.length
                          ? type.providerTypes.map((value) => DATA_TYPE_LABELS[value]).join(" / ")
                          : "提供元のデータ種別不明"}{" "}
                        · {KIND_LABELS[type.kind]} · {type.dataset ?? "データ種別不明"}
                      </h3>
                      <p>
                        解析: {type.parser} · 新しさ: <Freshness value={type.freshness} />
                      </p>
                      <ul>
                        {type.periods.map((value) => (
                          <AccountPeriod
                            key={JSON.stringify([value.unitKey, value.period, value.currentRule])}
                            value={value}
                          />
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
              </Panel>
            ))
          )}
          <Panel title="口座に対応付けられない保存記録">
            {data.unattributed.length === 0 ? (
              <p className="panel-body">なし</p>
            ) : (
              <ul className="panel-body">
                {data.unattributed.map((value) => (
                  <li
                    key={JSON.stringify([
                      value.dataset,
                      value.parser,
                      value.unitKey,
                      value.period,
                      value.currentRule,
                    ])}
                  >
                    <p>
                      {value.dataset ?? "データ種別不明"} · 取得単位: {value.unitKey ?? "区分なし"}{" "}
                      · 期間: {periodLabel(value.period)}
                    </p>
                    <Reasons codes={value.reasons} />
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>
      )}
    </QueryBoundary>
  );
}
const STATUS_STATE_LABELS: Record<CollectionStatusState, string> = {
  disabled: "定期実行を停止中",
  "needs-owner": "本人の操作待ち",
  failing: "失敗が続いています",
  degraded: `取得は成功、${STATUS_DEGRADED_AFTER_DAYS}日を超えて解析・公開されていないデータ、使い始めたのに集めていないデータ、使い始めたか確認できていないデータのいずれかあり`,
  ok: "問題は見つかっていません",
};
const RUN_STATUS_LABELS: Record<CollectionStatusRun["status"], string> = {
  started: "実行中",
  completed: "完了",
  failed: "失敗",
  uncertain: "結果不明",
  not_dispatched: "呼び出し前に停止",
};
function StatusRun({ value }: { value: CollectionStatusRun | null }): ReactNode {
  if (value === null) return "実行記録なし";
  return (
    <>
      {value.at} · {RUN_STATUS_LABELS[value.status]}
      {value.failureCode !== undefined ? (
        <>
          {" "}
          <code>{value.failureCode}</code>
        </>
      ) : null}
      {value.recovered !== undefined ? <> · {value.recovered.at} の取得で回復</> : null}
    </>
  );
}
type LinkProps = { line: CollectionStatus["sources"][number]; data: CollectionStatus };
function DirectCollection({
  job,
  data,
}: {
  job: string | undefined;
  data: CollectionStatus;
}): ReactNode {
  const direct = job === undefined ? undefined : data.sources.find((row) => row.job === job);
  if (!direct) return null;
  return (
    <div>
      同じ金融機関の直接取得 <code>{direct.job}</code> · {STATUS_STATE_LABELS[direct.state]} ·
      最後の成功 {instant(direct.lastSuccessAt)}
    </div>
  );
}

/** Said once per list: a named job covers the institution, not each account. */
function DirectCollectionNote({
  entries,
}: {
  entries: readonly { directJob?: string | undefined }[];
}): ReactNode {
  return entries.some((entry) => entry.directJob !== undefined) ? (
    <li>直接取得との個別口座の一致は未確認</li>
  ) : null;
}

/**
 * The aggregator's own links that are not updating (ADR 0132), beside the
 * job's state: they never change it. The capture they were read from is
 * shown, so an older index read while a newer one waits is not taken as now.
 */
function ProviderLinkErrors({ line, data }: LinkProps): ReactNode {
  const values = line.providerLinkErrors;
  if (values === undefined || values.length === 0) return null;
  return (
    <ul aria-label="取得元側の連携エラー">
      <li>{line.providerLinksCapturedAt} 取得の一覧より</li>
      {values.map((entry, index) => (
        <li key={`${entry.unit ?? "unattributed"}-${index}`}>
          取得元側の連携 {entry.source === undefined ? null : <code>{entry.source}</code>}{" "}
          <code>{entry.reason ?? entry.state}</code>
          {entry.failedAt === null ? "" : ` · 失敗 ${entry.failedAt}`} ·{" "}
          {entry.lastFetchedAt === null
            ? "最終取得 不明"
            : `最終取得 ${entry.lastFetchedAt}（${entry.lastFetchedAgeDays}日前）`}{" "}
          · 取得単位 {entry.unit === null ? "不明" : <code>{entry.unit}</code>}
          <DirectCollection job={entry.directJob} data={data} />
        </li>
      ))}
      <DirectCollectionNote entries={values} />
    </ul>
  );
}

function ProviderLinkUpdates({ line, data }: LinkProps): ReactNode {
  const updates = line.providerLinkUpdates;
  if (!updates?.length) return null;
  return (
    <details>
      <summary>正常な連携先の最終取得（{updates.length}件）</summary>
      <p>一覧取得 {line.providerLinksCapturedAt}</p>
      <ul aria-label="マネーフォワードの最終取得">
        {updates.map((entry, index) => (
          <li key={`${entry.unit ?? "unattributed"}-${index}`}>
            <code>{entry.source ?? "連携先不明"}</code>
            {" · "}
            {entry.lastFetchedAt === null
              ? "最終取得 不明"
              : `最終取得 ${entry.lastFetchedAt}（${entry.lastFetchedAgeDays}日前）`}
            {entry.unit === null ? null : (
              <>
                {" "}
                · 取得単位 <code>{entry.unit}</code>
              </>
            )}
            <DirectCollection job={entry.directJob} data={data} />
          </li>
        ))}
        <DirectCollectionNote entries={updates} />
      </ul>
    </details>
  );
}

const USE_STATE_LABELS: Record<
  NonNullable<CollectionStatus["sources"][number]["uncollectedUse"]>[number]["state"],
  string
> = {
  in_use: "使い始めたが未収集",
  unreadable: "使い始めたか読み取れず",
  overdue: "使い始めたか確認できていない",
};
/** Data Kogane does not collect that may now be in use (ADR 0152). */
function UncollectedUse({ line }: Pick<LinkProps, "line">): ReactNode {
  if (!line.uncollectedUse?.length) return null;
  return (
    <ul aria-label="集めていないデータの確認">
      {line.uncollectedUse.map((entry) => (
        <li key={`${entry.check} ${entry.type} ${entry.issue}`}>
          {USE_STATE_LABELS[entry.state]} <code>{entry.check}</code>
          {entry.checkedAt === null ? "" : ` · 最後の確認 ${entry.checkedAt}`} ·{" "}
          <a href={`https://github.com/risu729/kogane/issues/${entry.issue}`}>#{entry.issue}</a>
        </li>
      ))}
    </ul>
  );
}

/** The status view (ADR 0045, amendment 2026-11-19): one line per configured job. */
function StatusTable(): ReactNode {
  const query = useQuery({
    queryKey: ["collection-quality", "status"],
    queryFn: ({ signal }) =>
      getJson<CollectionStatus>(
        `${COLLECTION_QUALITY_PATH}?view=${COLLECTION_STATUS_VIEW}&detail=full`,
        signal,
      ),
  });
  return (
    <QueryBoundary query={query} label="収集の状況">
      {(data) => (
        <Panel title="収集の状況（実行予定ごと）">
          <div className="table-scroll" role="region" aria-label="収集の状況" tabIndex={0}>
            <table className="collection-status-table">
              <caption>
                {data.asOf}{" "}
                時点（日数は日本時間）。失敗の後、次の実行より前に同じ取得元の取得が成功した場合は回復とし（解析・公開の遅れは「公開されていないデータ」に表示します）、失敗に数えません。失敗回数は直近
                100 件の実行記録まで数えます。
              </caption>
              <thead>
                <tr>
                  <th scope="col">実行予定</th>
                  <th scope="col">状態</th>
                  <th scope="col">最後の実行</th>
                  <th scope="col">最後の成功</th>
                  <th scope="col">成功後の失敗</th>
                  <th scope="col">公開されていないデータ</th>
                </tr>
              </thead>
              <tbody>
                {data.sources.map((line) => (
                  <tr key={line.job} data-state={line.state}>
                    <th scope="row">
                      {line.job}
                      {line.source !== null && line.source !== line.job ? ` (${line.source})` : ""}
                    </th>
                    <td>
                      {STATUS_STATE_LABELS[line.state]} <code>{line.state}</code>
                      <UncollectedUse line={line} />
                      <ProviderLinkErrors line={line} data={data} />
                      <ProviderLinkUpdates line={line} data={data} />
                    </td>
                    <td>
                      <StatusRun value={line.lastRun} />
                    </td>
                    <td>{instant(line.lastSuccessAt)}</td>
                    <td>
                      {line.failuresSinceSuccess === 0
                        ? "なし"
                        : `${line.failuresSinceSuccess === "100+" ? "100件以上" : `${line.failuresSinceSuccess}件`}`}
                      {line.failureCode !== null ? (
                        <>
                          {" "}
                          <code>{line.failureCode}</code>
                        </>
                      ) : null}
                    </td>
                    <td>
                      {line.notPublishing.length === 0 ? (
                        line.enabled ? (
                          "なし"
                        ) : (
                          "停止中のため未確認"
                        )
                      ) : (
                        <ul>
                          {line.notPublishing.map((entry) => (
                            <li key={entry.dataset}>
                              <code>{entry.dataset}</code> · 取得単位 {entry.units} ·{" "}
                              {entry.newestParsedCapture === null
                                ? `公開された取得なし（${entry.ageDays}日待ち）`
                                : `最後に公開された取得 ${entry.newestParsedCapture}（${entry.ageDays}日前）`}
                              <Reasons codes={entry.reasons} />
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </QueryBoundary>
  );
}
export function CollectionQualityPage(): ReactNode {
  const params = new URLSearchParams(useLocation().split("?", 2)[1] ?? "");
  const sourceId = params.get("source");
  const byAccount = params.get("view") === "accounts";
  const offsetText = params.get("offset") ?? "0";
  const validOffset = /^(?:0|[1-9][0-9]{0,6})$/u.test(offsetText);
  const query = useQuery({
    queryKey: ["collection-quality", "summary"],
    queryFn: ({ signal }) =>
      getJson<CollectionQualitySummary>(`${COLLECTION_QUALITY_PATH}?detail=full`, signal),
  });
  return (
    <div className="wrap-any">
      <div className="page-head">
        <h1>収集品質</h1>
        <p className="lede">試行、取得、原本保存、解析、公開、新しさを取得元ごとに確認します。</p>
        <Link to="/schedules">収集スケジュール</Link> · <Link to="/evidence">取得履歴と原本</Link>
      </div>
      <StatusTable />
      <p>
        空表示は完全取得や取引ゼロの証明ではありません。本人操作待ちや個別復旧は{" "}
        <a href="https://github.com/risu729/kogane/issues/440">収集の復旧記録</a>で追跡します。
      </p>
      <QueryBoundary query={query} label="収集方法と実行予定">
        {(data) => {
          const selected = data.sources.find((source) => source.sourceId === sourceId);
          return (
            <>
              <nav aria-label="取得元を選択">
                <ul>
                  {data.sources.map((source) => (
                    <li key={source.sourceId}>
                      <Link
                        to={`/collection-quality?source=${encodeURIComponent(source.sourceId)}`}
                        current={sourceId === source.sourceId}
                      >
                        {source.sourceId}
                      </Link>{" "}
                      · <Freshness value={source.freshness} /> ·{" "}
                      {source.dataTypes?.some((entry) => entry.status !== "collected")
                        ? `未収集・一部のみのデータ種別 ${source.dataTypes.filter((entry) => entry.status !== "collected").length} 件 · `
                        : null}
                      {source.reasons.length
                        ? `${source.reasons.length} 個の未完了・未確認理由`
                        : "実行の記録あり（網羅性は個別確認）"}
                    </li>
                  ))}
                </ul>
              </nav>
              {sourceId === null ? (
                <EmptyState>取得元を選ぶと、対象を限定して状態を読み込みます。</EmptyState>
              ) : selected === undefined ? (
                <EmptyState>
                  この取得元は一覧にありません。全範囲の取得成功とは判定できません。
                </EmptyState>
              ) : (
                <>
                  <h2>{selected.sourceId}</h2>
                  <p>登録された収集方法: {selected.collectors.join(" / ") || "なし"}</p>
                  <p>
                    最新の取得記録の新しさ: <Freshness value={selected.freshness} />（
                    {data.freshnessAsOf.date}{" "}
                    日本時間基準。成否を問わず最新の取得記録の日付。データ種別ごとの新しさは下の一覧）
                  </p>
                  <Reasons codes={selected.reasons} />
                  {!byAccount ? (
                    <Panel title="取得元が提供するデータ種別">
                      <DataTypes entries={selected.dataTypes} />
                    </Panel>
                  ) : null}
                  <Panel title="最後の試行と取得結果">
                    {selected.schedules.length ? (
                      selected.schedules.map((schedule) => (
                        <Schedule key={schedule.id} value={schedule} />
                      ))
                    ) : (
                      <p className="panel-body">実行予定の記録なし</p>
                    )}
                  </Panel>
                  {selected.unregistered.map((item, index) => (
                    <p key={`${item.collector}/${item.blockedCode}/${item.failureCode}/${index}`}>
                      {item.collector}: 未登録 {item.runs} 件 · 最後の確認 {item.newestSeenAt} ·{" "}
                      {item.blockedCode ?? "登録待ち"}
                      {item.failureCode ? (
                        <>
                          {" "}
                          · <code>{item.failureCode}</code>
                        </>
                      ) : null}
                    </p>
                  ))}
                  <nav aria-label="収集品質の表示単位">
                    <Link
                      to={`/collection-quality?source=${encodeURIComponent(sourceId)}`}
                      current={!byAccount}
                    >
                      取得単位ごと
                    </Link>{" "}
                    ·{" "}
                    <Link
                      to={`/collection-quality?source=${encodeURIComponent(sourceId)}&view=accounts`}
                      current={byAccount}
                    >
                      口座ごと
                    </Link>
                  </nav>
                  {byAccount ? (
                    <SourceAccounts key={sourceId} sourceId={sourceId} />
                  ) : validOffset ? (
                    <SourceCells key={sourceId} sourceId={sourceId} offset={Number(offsetText)} />
                  ) : (
                    <EmptyState>
                      ページ指定が正しくありません。取得元を選び直してください。
                    </EmptyState>
                  )}
                </>
              )}
              {data.otherSchedules.length ? (
                <Panel title="取得元に属さない実行予定">
                  {data.otherSchedules.map((schedule) => (
                    <Schedule key={schedule.id} value={schedule} />
                  ))}
                </Panel>
              ) : null}
            </>
          );
        }}
      </QueryBoundary>
    </div>
  );
}
