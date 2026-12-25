// 基準日の保有状況: every account as its provider last reported it in a
// complete capture before the end of a chosen date (Asia/Tokyo), with the card
// statements due around it and the payments the card company's skip-payment
// page scheduled (docs/reported-state.md). The page lists provider figures as
// they were reported and never adds, converts or compares them itself: the one
// figure it shows is the answer's known net, beside everything that figure
// leaves out. A container without a capture is named, not shown as zero.
import { useState, type ReactNode } from "react";
import { ApiError, useFeatures } from "../api.ts";
import { SettlementQuantity, SETTLEMENT_STATUS } from "../reconciliation-display.tsx";
import {
  tokyoToday,
  useReportedState,
  type ReportedAccount,
  type ReportedPayable,
  type ReportedScheduledPaymentCapture,
  type ReportedSnapshot,
  type ReportedState,
} from "../reported-state-api.ts";
import { Link } from "../router.tsx";
import { HoldingsChangePanel } from "./ReportedHoldingsChange.tsx";
import {
  Badge,
  EmptyState,
  Kv,
  KvRow,
  Loading,
  Notice,
  Nullable,
  Panel,
  QueryBoundary,
  SourceAccount,
  type Tone,
} from "../ui.tsx";
import { useViewState } from "../view-state.tsx";

const DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;

const FRESHNESS: Record<ReportedSnapshot["freshness"], { label: string; tone: Tone }> = {
  "same-day": { label: "当日取得", tone: "ok" },
  recent: { label: "3日以内に取得", tone: "neutral" },
  stale: { label: "4日以上前の取得", tone: "warn" },
};
const PAYABLE: Record<ReportedPayable["status"], { label: string; tone: Tone }> = {
  due_after_date: { label: "基準日より後に引落予定", tone: "neutral" },
  settled_on_or_before_date: { label: "基準日までに引落を確認", tone: "ok" },
  due_unsettled: { label: "引落予定日を過ぎ、引落は未確認", tone: "warn" },
  payment_date_unknown: { label: "引落予定日が不明", tone: "warn" },
};
const SCHEDULED_DUE: Record<
  ReportedScheduledPaymentCapture["payments"][number]["dueStatus"],
  { label: string; tone: Tone }
> = {
  due_after_date: { label: "基準日より後に支払予定", tone: "neutral" },
  due_on_or_before_date: { label: "支払予定日が基準日以前（支払は未確認）", tone: "warn" },
};
const IDENTITY: Record<ReportedAccount["identityStatus"], string> = {
  identified: "口座を特定済み",
  "provider-local": "取得元の中だけで識別",
  aggregate: "複数口座の集約",
  unresolved: "口座が未解決",
  "not-recorded": "口座の対応付けなし",
};
const AGGREGATION: Record<string, string> = {
  "sum-disjoint": "別の口座となら合算できる残高",
  "select-one": "同じ残高の別表示（どれか1つ）",
  "non-additive": "合算しない値",
  "domain-specific": "個別の規則",
};
const EXCLUSIONS: Record<string, string> = {
  aggregator: "集約サービス（MoneyForward）の表示",
  aggregate_total: "取得元が表示する合計額（口座ごとの値と重複）",
  balance_after_transaction: "取引ごとの残高（その時点の残高とは別）",
  reward_units: "ポイント",
};
const LIABILITY_GAPS: Record<string, string> = {
  unbilled_card_usage: "まだ請求に載っていないカード利用",
  installment_remaining: "分割払いの残り",
  loan_balances: "ローン残高",
  statements_before_window:
    "引落予定日が基準日の31日より前の請求と、引落予定日が不明で45日より前に取得した請求",
};
const WINDOW_REASONS: Record<string, string> = {
  due_before_window: "引落予定日が基準日の31日より前",
  undated_captured_before_window: "引落予定日が不明で、基準日の45日より前に取得",
};

const NET_KINDS: Record<string, string> = {
  deposit: "預金",
  balance: "そのほかの残高",
  position: "保有銘柄",
  bill: "カードの請求",
  scheduled: "スキップ払いの予定",
};
const NET_REASONS: Record<string, string> = {
  capture_stale: "最新の取得が基準日の4日以上前",
  not_reported: "基準日までの取得結果に預金残高の記載がない",
  account_unresolved: "どの口座のものか決まっていない",
  readings_disagree: "同じ口座の表示が食い違う",
  bill_listed_twice: "同じカード・同じ月の請求の表示が食い違う",
  refund_total: "返金（マイナスの請求）。口座に入金されるか次の請求から引かれるか不明",
  obligation_not_compared: "請求額の表示。ほかの請求と重複していないか確かめていない",
  amount_not_exact: "金額を読み取れない",
  other_currency: "円以外の通貨（換算しない）",
  not_addable: "預金と足し引きしてよいか決まっていない",
  not_valued: "評価額の決め方がまだない",
  debit_unconfirmed: "引落予定日が基準日以前で、引落を確認できていない",
  debit_after_reading: "残高の取得日以後に引落。残高に反映されているか不明",
  due_date_unknown: "引落予定日が不明",
  meaning_unconfirmed: "1回分か残り全額か確認できていない",
};
const NET_ABSENT: Record<string, string> = {
  filtered: "一部の口座だけの表示では計算しません。",
  no_deposit_added: "足せる円預金がないため、計算していません（0 ではありません）。",
};

const label = (labels: Record<string, string>, code: string): string =>
  Object.hasOwn(labels, code) ? labels[code]! : code;
const idOf = (ref: string): string => ref.slice(ref.indexOf(":") + 1);

function UnavailableNotice(): ReactNode {
  return <EmptyState>この接続先は基準日の保有状況を提供していません。</EmptyState>;
}

function SnapshotLine({
  snapshot,
  withSource = false,
}: {
  snapshot: ReportedSnapshot;
  /** Name the source first, for a capture shown outside its account's card. */
  withSource?: boolean;
}): ReactNode {
  const freshness = FRESHNESS[snapshot.freshness];
  return (
    <li>
      {withSource ? <>{snapshot.sourceId}: </> : null}
      取得日時 <time dateTime={snapshot.capturedAt}>{snapshot.capturedAt}</time>{" "}
      <span className="dim">（日本時間 {snapshot.captureDate}）</span>{" "}
      <Badge tone={freshness.tone} title={`基準日の${snapshot.ageDays}日前`}>
        {freshness.label}
      </Badge>{" "}
      <span className="dim">
        {snapshot.parserName} · <Link to={`/artifacts/${idOf(snapshot.ref)}`}>原本</Link>
      </span>
    </li>
  );
}

function AccountCard({
  account,
  index,
  split,
}: {
  account: ReportedAccount;
  index: number;
  /** The provider account is listed more than once (its rows map to several accounts). */
  split: boolean;
}): ReactNode {
  const id = `reported-account-${index}`;
  // Every account has these tables; the account names each one apart, and a
  // provider account listed once per resolved account is named by that account.
  const resolved = account.accountId ?? IDENTITY[account.identityStatus];
  const accountName = `${account.sourceId} · ${account.sourceAccount}${split ? ` · ${resolved}` : ""}`;
  return (
    <Panel
      id={id}
      title={
        <>
          <SourceAccount source={account.sourceId} account={account.sourceAccount} />
          {split ? <span className="table-secondary">{resolved}</span> : null}
        </>
      }
      count={
        <Badge tone={account.identityStatus === "identified" ? "ok" : "neutral"}>
          {IDENTITY[account.identityStatus]}
        </Badge>
      }
    >
      <div className="panel-body">
        <ul className="plain-list" aria-label="この口座の取得結果">
          {account.snapshots.map((snapshot) => (
            <SnapshotLine key={snapshot.ref} snapshot={snapshot} />
          ))}
        </ul>
        {account.accountId === null ? null : (
          <p className="footnote">
            口座 ID: <code>{account.accountId}</code>
          </p>
        )}
      </div>
      {account.positions.length === 0 ? null : (
        <div
          className="table-scroll"
          role="region"
          aria-label={`${accountName}の保有銘柄`}
          tabIndex={0}
        >
          <table className="reported-state-table">
            <caption>取得元の評価額は取得元の通貨のまま表示し、換算・合算しません。</caption>
            <thead>
              <tr>
                <th scope="col">銘柄</th>
                <th scope="col" className="num">
                  数量
                </th>
                <th scope="col">取得元の評価額</th>
              </tr>
            </thead>
            <tbody>
              {account.positions.map((position) => (
                <tr key={position.ref}>
                  <td>
                    <Link to={`/observations/position/${idOf(position.ref)}`}>
                      {position.securityCode}
                    </Link>{" "}
                    <Nullable value={position.securityName} placeholder="名称未記録" />
                  </td>
                  <td className="num">
                    {position.quantityText}
                    {position.currency === null ? null : (
                      <span className="dim"> · {position.currency}</span>
                    )}
                  </td>
                  <td>
                    {position.valuations.length === 0 ? (
                      <Nullable value={null} placeholder="評価額の報告なし" />
                    ) : (
                      <ul className="plain-list">
                        {position.valuations.map((valuation) => (
                          <li key={valuation.ref}>
                            <span className="dim">{valuation.metric}</span>{" "}
                            <SettlementQuantity value={valuation.amount} />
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
      )}
      {account.balances.length === 0 ? null : (
        <div
          className="table-scroll"
          role="region"
          aria-label={`${accountName}の残高`}
          tabIndex={0}
        >
          <table className="reported-state-table">
            <caption>取得元が報告した残高です。口座をまたいで合算していません。</caption>
            <thead>
              <tr>
                <th scope="col">項目</th>
                <th scope="col" className="num">
                  金額
                </th>
                <th scope="col">合算の扱い</th>
              </tr>
            </thead>
            <tbody>
              {account.balances.map((balance) => (
                <tr key={balance.ref}>
                  <td>
                    <Link to={`/observations/balance/${idOf(balance.ref)}`}>
                      {balance.providerMetric}
                    </Link>
                  </td>
                  <td className="num">
                    <SettlementQuantity value={balance.amount} />
                  </td>
                  <td>{label(AGGREGATION, balance.metric.aggregationRule)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function PayableTable({ payables }: { payables: ReportedPayable[] }): ReactNode {
  return (
    <div className="table-scroll" role="region" aria-label="カードの請求の一覧" tabIndex={0}>
      <table className="reported-state-table">
        <caption>カード会社が報告した請求額です。合算していません。</caption>
        <thead>
          <tr>
            <th scope="col">カード</th>
            <th scope="col">請求月</th>
            <th scope="col">引落予定日</th>
            <th scope="col" className="num">
              請求額
            </th>
            <th scope="col">基準日の状態</th>
            <th scope="col">引落の照合</th>
          </tr>
        </thead>
        <tbody>
          {payables.map((payable) => {
            const status = PAYABLE[payable.status];
            return (
              <tr key={payable.ref}>
                <td>
                  <SourceAccount source={payable.sourceId} account={payable.sourceAccount} />
                </td>
                <td>
                  <Nullable value={payable.period} />
                </td>
                <td>
                  {/* Null only when no `_kogane.paymentDate` is recorded: a value
                      that is not a civil date is shown as stored, and the
                      status says the due date is unknown either way. */}
                  <Nullable value={payable.paymentDate} placeholder="引落予定日未記録" />
                </td>
                <td className="num">
                  <Link to={`/observations/balance/${idOf(payable.ref)}`}>
                    <SettlementQuantity value={payable.amount} />
                  </Link>
                </td>
                <td>
                  <Badge tone={status.tone}>{status.label}</Badge>
                </td>
                <td>
                  {payable.settlement === null ? (
                    <Nullable value={null} placeholder="照合候補なし" />
                  ) : (
                    <>
                      {SETTLEMENT_STATUS[payable.settlement.reviewStatus]}
                      {payable.settlement.debitDate === null ? null : (
                        <span className="dim"> · 出金日 {payable.settlement.debitDate}</span>
                      )}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ScheduledCapture({ capture }: { capture: ReportedScheduledPaymentCapture }): ReactNode {
  const freshness = FRESHNESS[capture.freshness];
  // A page that listed none names no provider account; its source names it.
  const account = capture.payments[0]?.sourceAccount ?? null;
  const name = account ?? capture.sourceId;
  return (
    <div className="panel-body">
      {account === null ? (
        <p>{capture.sourceId}</p>
      ) : (
        <SourceAccount source={capture.sourceId} account={account} />
      )}
      <p>
        取得日時 <time dateTime={capture.capturedAt}>{capture.capturedAt}</time>{" "}
        <span className="dim">（日本時間 {capture.captureDate}）</span>{" "}
        <Badge tone={freshness.tone} title={`基準日の${capture.ageDays}日前`}>
          {freshness.label}
        </Badge>{" "}
        <span className="dim">
          <Link to={`/artifacts/${idOf(capture.ref)}`}>原本</Link>
        </span>
      </p>
      {capture.payments.length === 0 ? (
        <p>この取得では、スキップ払いの予定は表示されていませんでした。</p>
      ) : (
        <div
          className="table-scroll"
          role="region"
          aria-label={`${name}のスキップ払いの予定（${capture.captureDate} 取得）`}
          tabIndex={0}
        >
          <table className="reported-state-table">
            <caption>
              カード会社の明細に表示された「今後のお支払い金額」です。請求額とは照合せず、合算していません。
            </caption>
            <thead>
              <tr>
                <th scope="col">ご利用日</th>
                <th scope="col">ご利用先</th>
                <th scope="col">お支払日</th>
                <th scope="col" className="num">
                  今後のお支払い金額
                </th>
                <th scope="col">基準日の状態</th>
              </tr>
            </thead>
            <tbody>
              {capture.payments.map((payment) => {
                const status = SCHEDULED_DUE[payment.dueStatus];
                return (
                  <tr key={payment.ref}>
                    <td>{payment.usageDate}</td>
                    <td>{payment.counterparty}</td>
                    <td>{payment.dueDate}</td>
                    <td className="num">
                      <SettlementQuantity value={payment.amount} />
                    </td>
                    <td>
                      <Badge tone={status.tone}>{status.label}</Badge>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ScheduledPayments({ state }: { state: ReportedState }): ReactNode {
  const count = state.scheduledPayments.reduce(
    (total, capture) => total + capture.payments.length,
    0,
  );
  return (
    <Panel
      id="reported-state-scheduled-payments"
      title="スキップ払いの予定"
      count={`${count}件`}
      note="基準日までの最新の取得で、カード会社が今後の支払として表示していたものです。1回分か残り全額かは確認されていないため、負債には数えていません。"
    >
      {state.coverage.scheduledPayments === "not_listed_account_filter" ? (
        <div className="panel-body">
          <p>
            口座で絞り込んだため表示していません（スキップ払いの予定は口座に対応付けていません）。
          </p>
        </div>
      ) : state.scheduledPayments.length === 0 ? (
        <div className="panel-body">
          <p>
            基準日までにスキップ払いの明細は取得されていません。予定がないという意味ではありません。
          </p>
        </div>
      ) : (
        state.scheduledPayments.map((capture) => (
          <ScheduledCapture key={capture.ref} capture={capture} />
        ))
      )}
    </Panel>
  );
}

function KnownNetPanel({ state }: { state: ReportedState }): ReactNode {
  const { knownNet } = state;
  return (
    <Panel
      id="reported-state-known-net"
      title="把握できている範囲の差引"
      note="足してよいと分かっている円預金から、基準日より後に引き落とされるカードの請求を引いた額です。純資産ではありません。"
    >
      <div className="panel-body">
        {knownNet.reasonCode === null ? (
          <Kv>
            <KvRow label={`円預金（${knownNet.deposits.length} 口座）`}>
              <SettlementQuantity value={knownNet.depositsTotal} />
            </KvRow>
            <KvRow label={`基準日より後に引き落とされる請求（${knownNet.bills.length} 件）`}>
              <SettlementQuantity value={knownNet.billsTotal} />
            </KvRow>
            <KvRow label="差引">
              <strong>
                <SettlementQuantity value={knownNet.net} />
              </strong>
            </KvRow>
          </Kv>
        ) : (
          <p>{label(NET_ABSENT, knownNet.reasonCode)}</p>
        )}
        {knownNet.reasonCode !== null ? null : (
          <details className="inline-disclosure">
            <summary>計算に入れたもの</summary>
            <ul className="plain-list" aria-label="計算に入れたもの">
              {knownNet.deposits.map((deposit) => (
                <li key={deposit.ref}>
                  <SourceAccount source={deposit.sourceId} account={deposit.sourceAccount} />{" "}
                  <SettlementQuantity value={deposit.amount} />
                </li>
              ))}
              {knownNet.bills.map((bill) => (
                <li key={bill.ref}>
                  <SourceAccount source={bill.sourceId} account={bill.sourceAccount} />{" "}
                  請求上の引落予定日 {bill.paymentDate} <SettlementQuantity value={bill.amount} />
                </li>
              ))}
            </ul>
          </details>
        )}
        {knownNet.notCounted.length === 0 ? null : (
          <>
            <p>次のものは計算に入れていません。</p>
            <ul className="warning-list" aria-label="計算に入れていないもの">
              {knownNet.notCounted.map((entry) => (
                <li key={`${entry.kind}/${entry.sourceId}/${entry.reasonCode}`}>
                  {entry.sourceId}{" "}
                  <span className="dim">
                    · {label(NET_KINDS, entry.kind)} · {label(NET_REASONS, entry.reasonCode)}
                  </span>
                  : {entry.count} 件
                </li>
              ))}
            </ul>
          </>
        )}
        <p>
          この一覧にないもの（
          {state.coverage.liabilitiesMissing.map((code) => label(LIABILITY_GAPS, code)).join("、")}
          ）も入っていません。
        </p>
      </div>
    </Panel>
  );
}

function CoverageNotes({ state }: { state: ReportedState }): ReactNode {
  const { coverage } = state;
  return (
    <Notice tone="warn" role="note">
      <p>
        <strong>この一覧は資産や負債の合計ではありません。</strong>
        取得元ごとの報告を並べたもので、換算や純資産の計算はしていません。
      </p>
      {coverage.containersWithoutSnapshot.length === 0 ? null : (
        <>
          <p>
            基準日までに完全な取得結果がないため、表示していない取得元があります（0
            ではありません）。
          </p>
          <ul className="warning-list" aria-label="取得結果のない取得元">
            {coverage.containersWithoutSnapshot.map((entry) => (
              <li key={`${entry.sourceId}/${entry.parserName}/${entry.dataset}`}>
                {entry.sourceId} <span className="dim">· {entry.parserName}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {coverage.staleSnapshots.length === 0 ? null : (
        <p>
          {coverage.staleSnapshots.length}{" "}
          件の取得結果は基準日の4日以上前のものです。その後の変化は反映されていません。
        </p>
      )}
      <p>
        負債は一部だけです。次のものは含まれていません:{" "}
        {coverage.liabilitiesMissing.map((code) => label(LIABILITY_GAPS, code)).join("、")}。
      </p>
      {coverage.statementsBeforeWindow.length === 0 ? null : (
        <>
          <p>
            次の請求は期間外のため一覧にありません。引落済みかどうかはここでは確認していません。
          </p>
          <ul className="warning-list" aria-label="一覧にない期間外の請求">
            {coverage.statementsBeforeWindow.map((entry) => (
              <li key={`${entry.sourceId}/${entry.reasonCode}`}>
                {entry.sourceId}{" "}
                <span className="dim">· {label(WINDOW_REASONS, entry.reasonCode)}</span>:{" "}
                {entry.count} 件
              </li>
            ))}
          </ul>
        </>
      )}
      <details className="inline-disclosure">
        <summary>対象外にしているもの</summary>
        <ul className="warning-list">
          {coverage.excluded.map((entry) => (
            <li key={entry.scope}>{label(EXCLUSIONS, entry.reasonCode)}</li>
          ))}
        </ul>
        {coverage.excludedRows.map((entry) => (
          <p key={entry.reasonCode} className="footnote">
            {label(EXCLUSIONS, entry.reasonCode)}: {entry.count} 件を一覧から除いています。
          </p>
        ))}
      </details>
    </Notice>
  );
}

/**
 * The chosen captures no listed account came from. Each is complete, yet
 * nothing in it is a position or a balance this page lists per account: the
 * provider listed nothing, or only rows the coverage counts as excluded, or
 * only rows the answer never lists per account (the perimeter's exchange-rate,
 * income and realised-gains containers hold valuations only). The page cannot
 * tell these apart, so it names each capture and says all three. Without an
 * account filter every chosen capture is a capture of the whole answer, so one
 * no account names is shown here rather than left out. Two parsers can read
 * one artifact, so a capture is its ref and parser.
 */
function unlistedSnapshots(state: ReportedState): ReportedSnapshot[] {
  if (state.filters.account !== null) return [];
  const listed = new Set(
    state.accounts.flatMap((account) =>
      account.snapshots.map((snapshot) => JSON.stringify([snapshot.ref, snapshot.parserName])),
    ),
  );
  return state.snapshots.filter(
    (snapshot) => !listed.has(JSON.stringify([snapshot.ref, snapshot.parserName])),
  );
}

function UnlistedCaptures({ state }: { state: ReportedState }): ReactNode {
  const snapshots = unlistedSnapshots(state);
  if (snapshots.length === 0) return null;
  return (
    <Panel
      id="reported-state-unlisted-captures"
      title="表示する記載のない取得結果"
      count={`${snapshots.length}件`}
    >
      <div className="panel-body">
        <p>
          完全な取得結果ですが、口座ごとに表示する保有や残高の記載はありません。取得元が何も記載していないか、記載がこの一覧に載せないものだけです（取引ごとの残高やポイント、または為替レート・受取額・実現損益のように保有や残高ではないもの）。
        </p>
        <ul className="plain-list" aria-label="表示する記載のない取得結果">
          {snapshots.map((snapshot) => (
            <SnapshotLine
              key={`${snapshot.ref}/${snapshot.parserName}`}
              snapshot={snapshot}
              withSource
            />
          ))}
        </ul>
      </div>
    </Panel>
  );
}

export function ReportedStatePage(): ReactNode {
  const features = useFeatures();
  const today = tokyoToday();
  const [chosen, setChosen] = useViewState("reportedState.date");
  const date = chosen === "" ? today : chosen;
  const [draft, setDraft] = useState(date);
  const invalid = !DATE.test(draft) || draft > today;
  const query = useReportedState(date);
  const tooLarge = query.error instanceof ApiError && query.error.status === 413;
  if (!features.known) return <Loading label="基準日の保有状況" />;
  return (
    <>
      <div className="page-head">
        <h1>基準日の保有状況</h1>
        <p className="lede">
          基準日の終わり（日本時間）までに各取得元が報告した、最新の完全な取得結果を口座ごとに表示します。
        </p>
        <p className="footnote">
          金額は取得元の表示のままで、通貨換算はしていません。足し引きしたのは「把握できている範囲の差引」だけです。取得結果のない取得元は
          0 として扱わず、下の注記に挙げます。
        </p>
      </div>
      {!features.reportedStateOnDate ? (
        <UnavailableNotice />
      ) : (
        <>
          <Panel id="reported-state-date" title="基準日を選ぶ">
            <form
              className="filter-grid"
              onSubmit={(event) => {
                event.preventDefault();
                if (invalid) return;
                setChosen(draft);
              }}
            >
              <label className="filter-field">
                基準日
                <input
                  type="date"
                  name="reported-state-date"
                  value={draft}
                  max={today}
                  aria-invalid={invalid || undefined}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </label>
              <button className="button" type="submit" disabled={invalid}>
                表示する
              </button>
              {invalid ? (
                <p role="alert">基準日は今日以前の日付を 2026-09-10 のように指定してください。</p>
              ) : null}
            </form>
          </Panel>
          {tooLarge ? (
            <Notice tone="warn" role="note">
              この基準日の記録は多すぎて、一度に表示できません。一部だけの表示はしません。
            </Notice>
          ) : (
            <QueryBoundary query={query} label="基準日の保有状況">
              {(state) => (
                <>
                  <Panel id="reported-state-summary" title={`${state.date} の保有状況`}>
                    <div className="panel-body">
                      <Kv>
                        <KvRow label="対象の取得">
                          <time dateTime={state.cutoff}>{state.cutoff}</time> より前（UTC）
                        </KvRow>
                        <KvRow label="口座">{state.accounts.length} 件</KvRow>
                        <KvRow label="カードの請求">{state.payables.length} 件</KvRow>
                        <KvRow label="照会 ID">
                          <code>{state.contextId.slice(0, 12)}</code>
                        </KvRow>
                      </Kv>
                    </div>
                  </Panel>
                  <KnownNetPanel state={state} />
                  <CoverageNotes state={state} />
                  {state.accounts.length === 0 ? (
                    <EmptyState>
                      {unlistedSnapshots(state).length === 0 ? (
                        <>
                          <p>この基準日までに完全な取得結果のある口座はありません。</p>
                          <p>保有がないという意味ではありません。</p>
                        </>
                      ) : (
                        <p>
                          この基準日までの完全な取得結果に、口座ごとに表示する記載はありません。取得結果は下に挙げます。
                        </p>
                      )}
                    </EmptyState>
                  ) : (
                    state.accounts.map((account, index) => (
                      <AccountCard
                        key={JSON.stringify([
                          account.sourceId,
                          account.sourceAccount,
                          account.accountId,
                        ])}
                        account={account}
                        index={index}
                        split={
                          state.accounts.filter(
                            (other) =>
                              other.sourceId === account.sourceId &&
                              other.sourceAccount === account.sourceAccount,
                          ).length > 1
                        }
                      />
                    ))
                  )}
                  <UnlistedCaptures state={state} />
                  <Panel
                    id="reported-state-payables"
                    title="カードの請求"
                    count={`${state.payables.length}件`}
                    note={`引落予定日が ${state.coverage.payablesFromPaymentDate} 以降の請求と、引落予定日が不明な最近の請求です。`}
                  >
                    {state.payables.length === 0 ? (
                      <div className="panel-body">
                        <p>この期間の請求は取得されていません。</p>
                      </div>
                    ) : (
                      <PayableTable payables={state.payables} />
                    )}
                  </Panel>
                  <ScheduledPayments state={state} />
                </>
              )}
            </QueryBoundary>
          )}
          <HoldingsChangePanel to={date} />
        </>
      )}
    </>
  );
}
