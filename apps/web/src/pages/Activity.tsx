// 振替・売買の記録: the transfers between the owner's accounts (ADR 0154) and
// the securities trades (ADR 0157) that rules recorded, each as it stands now.
// One page of `GET /api/v2/activity` for one event kind at a time, the same
// answer as `kogane.events.read`. The page adds nothing up: a transfer is one
// amount on two accounts, a trade is a quantity on one.
//
// A transfer can be taken back here (`economic-event.withdraw`): the form makes
// a plan and the next screen approves and commits it, as every decision does.
// A trade has no such command: its rule follows the provider's own list.
import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ActivityEvent } from "../../../../packages/observation-shared/src/activity-contract.ts";
import { ACTIVITY_READS, useActivity, type ActivityListKind } from "../activity-api.ts";
import { ApiError, useFeatures } from "../api.ts";
import { BusyButton } from "../busy-button.tsx";
import { postCommand, StalePlanError, type ChangePlanView } from "../command-api.ts";
import { useIdentityAccountList, useIdentityInstruments } from "../identity-api.ts";
import { formatDecimal } from "../money.ts";
import { CursorPager } from "../pagination.tsx";
import {
  PlanRefreshNotice,
  PlanRefreshScope,
  PlanRefusal,
  usePlanRefresh,
} from "../plan-refresh.tsx";
import { DateValue } from "../reconciliation-display.tsx";
import { navigate } from "../router.tsx";
import { accountOf, Evidence, Named, TransferTable, type Names } from "../transfer-table.tsx";
import { EmptyState, Loading, Nullable, Panel, QueryBoundary } from "../ui.tsx";

const KINDS: Record<ActivityListKind, { label: string; empty: string; note: string }> = {
  transfer: {
    label: "口座間の振替",
    empty: "記録された振替はありません。",
    note: "自分の口座の間で動いた金額です。支出にも収入にも数えません。",
  },
  trade: {
    label: "証券の売買",
    empty: "記録された売買はありません。",
    note: "約定日ごとの数量です。金額は記録していません。",
  },
};
/** Plans taking one recorded transfer back, and opens the confirmation. */
function WithdrawForm({ event }: { event: ActivityEvent }): ReactNode {
  const [reason, setReason] = useState("");
  const refresh = usePlanRefresh();
  const subject = `economic-event:${event.eventId}`;
  const plan = useMutation({
    ...refresh,
    mutationFn: async () => {
      const { plan: made } = await postCommand<{ plan: ChangePlanView }>(
        "plan",
        {
          kind: "economic-event.withdraw",
          payload: {
            family: "bank-movement",
            eventId: event.eventId,
            revision: event.revision,
            decisionRevisionId: event.decisionRevisionRef,
            reason: reason.trim(),
          },
          baseContextId: `${subject}@${event.revision}`,
        },
        new AbortController().signal,
      );
      if (made.expectedRevisions[subject] !== event.revision)
        throw new StalePlanError(
          "この振替の記録が更新されています。表示を読み直すので、確認し直してください。",
        );
      return made;
    },
    onSuccess: (made) => navigate(`/confirm/${made.planId}`),
  });
  return (
    <details className="inline-disclosure">
      <summary>記録を取り消す</summary>
      <div>
        <label className="filter-field">
          取り消す理由
          <textarea
            rows={2}
            maxLength={1000}
            value={reason}
            onChange={(changed) => setReason(changed.target.value)}
            disabled={plan.isPending}
          />
        </label>
        <BusyButton
          busy={plan.isPending}
          disabled={reason.trim().length === 0}
          onClick={() => plan.mutate()}
        >
          取り消す内容を確認
        </BusyButton>
        <PlanRefusal error={plan.error} />
        <p className="footnote">
          同じ2件の明細だと誤って判断された場合に使います。取り消した振替は、あとから記録し直せません。次の画面で承認するまで何も変わりません。
        </p>
      </div>
    </details>
  );
}

function TradeTable({
  events,
  accounts,
  instruments,
}: {
  events: readonly ActivityEvent[];
  accounts: Names;
  instruments: Names;
}): ReactNode {
  return (
    <table>
      <caption className="visually-hidden">
        証券の売買。約定日、売買、銘柄、数量、口座、元の記録。
      </caption>
      <thead>
        <tr>
          <th scope="col">約定日</th>
          <th scope="col">売買</th>
          <th scope="col">銘柄</th>
          <th scope="col" className="num">
            数量
          </th>
          <th scope="col">口座</th>
          <th scope="col">元の記録</th>
        </tr>
      </thead>
      <tbody>
        {events.flatMap((event) =>
          event.legs.map((leg) => (
            <tr key={`${event.eventId}#${leg.legIndex}`}>
              <th scope="row">
                <DateValue value={event.effectiveTime} />
              </th>
              <td>
                {leg.role === "increase" ? (
                  "買い"
                ) : leg.role === "decrease" ? (
                  "売り"
                ) : (
                  <code>{leg.role}</code>
                )}
              </td>
              <td>
                <Named id={leg.quantity.unitRef} names={instruments} />
              </td>
              <td className="num">
                {leg.quantity.value.status === "exact" ? (
                  formatDecimal(leg.quantity.value.value)
                ) : (
                  <Nullable value={null} placeholder={`不明（${leg.quantity.value.reasonCode}）`} />
                )}
              </td>
              <td>
                <Named id={accountOf(leg)} names={accounts} />
              </td>
              <td>
                <Evidence event={event} />
              </td>
            </tr>
          )),
        )}
      </tbody>
    </table>
  );
}

/** The form of a transfer that can be taken back; any other state has none. */
const withdrawal = (event: ActivityEvent): ReactNode =>
  event.state === "credited" ? <WithdrawForm event={event} /> : null;

/** The day an event is listed under; an event without one goes last. */
const dayOf = (event: ActivityEvent): string => {
  const time = event.effectiveTime;
  return time.kind === "local-date" || time.kind === "instant" ? time.value : "";
};

function LaterPageFailure({
  refused,
  retrying,
  onRetry,
  onRestart,
}: {
  refused: boolean;
  retrying: boolean;
  onRetry: () => void;
  onRestart: () => void;
}): ReactNode {
  return (
    <div className="state state-error" role="alert">
      <span className="state-title">このページの続きを読み込めません</span>
      <p>
        {refused
          ? "一覧の続きの位置が使えなくなりました。最初のページから読み直してください。"
          : "時間をおいて再試行するか、最初のページから読み直してください。"}
      </p>
      <div className="button-row">
        {refused ? null : (
          <BusyButton busy={retrying} onClick={onRetry}>
            {retrying ? "再試行中…" : "再試行"}
          </BusyButton>
        )}
        <button className="button" type="button" onClick={onRestart}>
          最初のページから読み直す
        </button>
      </div>
    </div>
  );
}

function Events({ kind }: { kind: ActivityListKind }): ReactNode {
  const features = useFeatures();
  // The cursors that led to each page shown so far; the first page has none.
  const [trail, setTrail] = useState<(string | null)[]>([null]);
  const query = useActivity(kind, trail.at(-1) ?? null);
  // Names only: a row whose name is not on the first page shows its id.
  const accountList = useIdentityAccountList("", 0);
  const instrumentList = useIdentityInstruments("sbi-securities", 0, kind === "trade");
  const accounts: Names = new Map(
    (accountList.data?.rows ?? []).map((row) => [row.account, row.label]),
  );
  const instruments: Names = new Map(
    (instrumentList.data?.rows ?? []).map((row) => [row.referenceId, row.label]),
  );
  // Only a later page has another to go back to. One the server refuses (its
  // cursor belongs to a list it no longer serves) is refused again on a retry.
  if (query.isError && query.data === undefined && trail.length > 1)
    return (
      <LaterPageFailure
        refused={query.error instanceof ApiError && query.error.status === 400}
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
        onRestart={() => setTrail([null])}
      />
    );
  return (
    <QueryBoundary query={query} label={KINDS[kind].label} coverageNotice={false}>
      {(page) => {
        const events = [...page.items].sort(
          (a, b) =>
            dayOf(b).localeCompare(dayOf(a), "en") || a.eventId.localeCompare(b.eventId, "en"),
        );
        // While the next page is read, the page before stays (`useActivity`).
        const shown = !query.isPlaceholderData
          ? trail.length
          : trail.length + (page.nextCursor === trail.at(-1) ? -1 : 1);
        const paged = shown > 1 || page.nextCursor !== null;
        return (
          <Panel
            id="activity-list"
            title={KINDS[kind].label}
            count={paged ? `${shown}ページ目 · このページ${events.length}件` : `${events.length}件`}
            note={`${KINDS[kind].note}${paged ? "日付の新しい順はページの中だけの順です。" : "日付の新しい順です。"}`}
          >
            {events.length === 0 ? (
              <div className="panel-body">
                <EmptyState>
                  {paged ? "このページに記録はありません。" : KINDS[kind].empty}
                </EmptyState>
              </div>
            ) : (
              <div
                className="table-scroll"
                role="region"
                aria-label={`${KINDS[kind].label}の表`}
                tabIndex={0}
              >
                {kind === "transfer" ? (
                  <TransferTable
                    events={events}
                    accounts={accounts}
                    {...(features.known && features.commands ? { action: withdrawal } : {})}
                  />
                ) : (
                  <TradeTable events={events} accounts={accounts} instruments={instruments} />
                )}
              </div>
            )}
            {paged ? (
              <CursorPager
                label="記録の一覧のページ"
                fetching={query.isFetching}
                canGoBack={trail.length > 1}
                hasMore={page.nextCursor !== null}
                onPrevious={() => setTrail(trail.slice(0, -1))}
                onNext={() => setTrail([...trail, page.nextCursor])}
              />
            ) : null}
          </Panel>
        );
      }}
    </QueryBoundary>
  );
}

export function ActivityPage(): ReactNode {
  const features = useFeatures();
  const [kind, setKind] = useState<ActivityListKind>("transfer");
  if (!features.known) return <Loading label="振替・売買の記録" />;
  return (
    <PlanRefreshScope queryKeys={ACTIVITY_READS}>
      <div className="page-head">
        <h1>振替・売買の記録</h1>
        <p className="lede">
          金融機関の明細から規則で自動的に記録した、自分の口座の間の振替と証券の売買です。取り消した記録は表示しません。
        </p>
        <p className="footnote">
          明細のすべてではなく、規則が確かだと判断できたものだけを記録しています。ここにない明細は「取引」で確認できます。
        </p>
      </div>
      {!features.economicEvents ? (
        <EmptyState>この接続先は振替・売買の記録を提供していません。</EmptyState>
      ) : (
        <>
          <PlanRefreshNotice />
          <section className="panel" aria-label="記録の種類">
            <div className="filter-grid">
              <label className="filter-field">
                種類
                <select
                  name="activity-kind"
                  value={kind}
                  onChange={(event) => setKind(event.target.value as ActivityListKind)}
                >
                  {(Object.keys(KINDS) as ActivityListKind[]).map((value) => (
                    <option key={value} value={value}>
                      {KINDS[value].label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </section>
          {/* Another kind is another list: its pages start again. */}
          <Events key={kind} kind={kind} />
        </>
      )}
    </PlanRefreshScope>
  );
}
