// The BTC part of 損益の推移 (#557, ADR 0051 amendment of 2026-12-25): the gain
// not yet taken and the value beside its cost, day by day, and the gain of each
// sale. Every amount comes computed from `GET /api/v2/bitcoin-gains`; the page
// adds nothing up.
import type { ReactNode } from "react";
import type {
  CoinDayReason,
  CoinTradeReason,
} from "../../../../packages/domain/src/bitcoin-gains.ts";
import { civilDateOfInstant } from "../../../../packages/domain/src/civil-date.ts";
import type {
  BitcoinDay,
  BitcoinTrade,
} from "../../../../packages/observation-shared/src/bitcoin-gains-contract.ts";
import type { ChartPoint } from "../chart-scale.ts";
import { LineChart } from "../line-chart.tsx";
import { formatDecimalText } from "../money.ts";
import { useBitcoinGains, type BitcoinGains } from "../profit-loss-api.ts";
import { Link } from "../router.tsx";
import { tokyoTime } from "../tokyo-time.ts";
import { EmptyState, Notice, Nullable, Panel, QueryBoundary } from "../ui.tsx";

const REASONS: Record<CoinDayReason | CoinTradeReason, string> = {
  balance_not_explained_by_trades: "残高が売買の記録と合いません",
  cost_unknown: "買った値段を計算できません",
  trade_yen_unknown: "この売買の円の金額が分かりません",
  provider_value_missing: "円の金額の記録がありません",
};
/** A day without a balance leaves a gap: what was held between is not known. */
const NEXT_DAY = 1;

function Amount({
  value,
  unit = "円",
  missing = "計算できません",
}: {
  value: string | null;
  unit?: string;
  missing?: string;
}): ReactNode {
  return value === null ? (
    <Nullable value={null} placeholder={missing} />
  ) : (
    <span>
      {formatDecimalText(value)} {unit}
    </span>
  );
}

const pointsOf = (days: readonly BitcoinDay[], field: "value" | "cost" | "gain") =>
  days.flatMap((day): ChartPoint[] =>
    day[field] === null ? [] : [{ date: day.date, value: day[field] }],
  );

function DayTable({ days }: { days: readonly BitcoinDay[] }): ReactNode {
  return (
    <details className="panel-body">
      <summary>BTC の日ごとの数字 {days.length} 日分</summary>
      <div className="table-scroll" role="region" aria-label="BTC の日ごとの数字" tabIndex={0}>
        <table className="profit-loss-table">
          <caption>新しい日付が上です。その日の最後に取得した残高です。</caption>
          <thead>
            <tr>
              <th scope="col">日付</th>
              <th scope="col" className="num">
                数量
              </th>
              <th scope="col" className="num">
                評価額
              </th>
              <th scope="col" className="num">
                買った値段
              </th>
              <th scope="col" className="num">
                含み損益
              </th>
            </tr>
          </thead>
          <tbody>
            {[...days].reverse().map((day) => (
              <tr key={day.ref}>
                <th scope="row">
                  <Link to={`/observations/balance/${day.ref.slice("balance:".length)}`}>
                    {day.date}
                  </Link>
                </th>
                <td className="num">
                  <Amount value={day.quantity} unit="BTC" />
                </td>
                <td className="num">
                  <Amount value={day.value} missing="記録なし" />
                </td>
                <td className="num">
                  <Amount value={day.cost} />
                </td>
                <td className="num">
                  <Amount
                    value={day.gain}
                    {...(day.reasonCode === null ? {} : { missing: REASONS[day.reasonCode] })}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Days({ days }: { days: readonly BitcoinDay[] }): ReactNode {
  const gains = pointsOf(days, "gain");
  const without = days.length - gains.length;
  return (
    <>
      <Panel id="profit-loss-bitcoin" title="持っている BTC の含み損益">
        <div className="panel-body">
          <LineChart
            label="持っている BTC の含み損益"
            unit="円"
            gapDays={NEXT_DAY}
            series={[{ key: "gain", label: "含み損益", tone: "total", points: gains }]}
          />
          {without === 0 ? null : (
            <Notice tone="warn" role="note">
              {without} 日分は含み損益を計算できません。理由は日ごとの数字にあります。
            </Notice>
          )}
          <p className="footnote">
            SBI
            VCトレードが示す円の金額から、買った値段を引いた金額です。買った値段は、保存している売買の記録から移動平均で計算しています。別の計算方法では違う金額になります。
          </p>
        </div>
      </Panel>
      <Panel id="profit-loss-bitcoin-value" title="BTC の評価額と買った値段">
        <div className="panel-body">
          <LineChart
            label="BTC の評価額と買った値段"
            unit="円"
            gapDays={NEXT_DAY}
            series={[
              { key: "value", label: "評価額", tone: "total", points: pointsOf(days, "value") },
              {
                key: "cost",
                label: "買った値段",
                tone: "cost",
                missing: "計算できません",
                points: pointsOf(days, "cost"),
              },
            ]}
          />
        </div>
        <DayTable days={days} />
      </Panel>
    </>
  );
}

const tradeDate = (trade: BitcoinTrade) => civilDateOfInstant(trade.executedAt, "Asia/Tokyo")!;

/** The running total from the first trade to the newest balance, or null when a sale's gain is unknown. */
function realisedPoints({ trades, capturedAt }: BitcoinGains): ChartPoint[] | null {
  const byDate = new Map([[tradeDate(trades[0]!), "0"]]);
  for (const trade of trades) {
    if (trade.realisedGain === null) return null;
    byDate.set(tradeDate(trade), trade.realisedGain);
  }
  const until = capturedAt === null ? null : civilDateOfInstant(capturedAt, "Asia/Tokyo");
  const last = trades.at(-1)!;
  if (until !== null && until > tradeDate(last)) byDate.set(until, last.realisedGain!);
  return [...byDate].map(([date, value]) => ({ date, value }));
}

function Trades({ data }: { data: BitcoinGains }): ReactNode {
  const { trades } = data;
  if (trades.length === 0)
    return (
      <EmptyState>
        BTC の売買の記録はありません。売買がなかったという意味ではありません。
      </EmptyState>
    );
  const points = realisedPoints(data);
  return (
    <>
      <div className="panel-body">
        {points === null ? (
          <Notice tone="warn" role="note">
            損益を計算できない売却があるため、積み上げた金額は出しません。
          </Notice>
        ) : (
          <LineChart
            label="BTC を売って確定した損益の積み上げ"
            unit="円"
            step
            series={[{ key: "realised", label: "確定した損益の積み上げ", tone: "total", points }]}
          />
        )}
      </div>
      <div className="table-scroll" role="region" aria-label="BTC の売買の一覧" tabIndex={0}>
        <table className="profit-loss-table profit-loss-trades">
          <caption>新しい売買が上です。同じ秒の同じ向きの約定は1行にまとめています。</caption>
          <thead>
            <tr>
              <th scope="col">約定日時</th>
              <th scope="col">売買</th>
              {[
                "払った / 受け取った金額",
                "売った分の買った値段",
                "損益",
                "損益の積み上げ",
                "残りの数量",
                "残りの買った値段",
              ].map((label) => (
                <th key={label} scope="col" className="num">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...trades].reverse().map((trade) => {
              const bought = trade.direction === "buy";
              const reason =
                trade.reasonCode === null ? "計算できません" : REASONS[trade.reasonCode];
              const missing = bought ? "なし" : reason;
              return (
                <tr key={trade.fills[0]!.ref}>
                  <th scope="row">{tokyoTime(trade.executedAt)}</th>
                  <td>
                    {bought ? "買い" : "売り"} {formatDecimalText(trade.quantity)} BTC
                    <span className="holdings-change-capture dim">
                      {trade.fills.map((fill, index) => (
                        <span key={fill.ref}>
                          {index === 0 ? null : " · "}
                          <Link
                            to={`/observations/transaction/${fill.ref.slice("transaction:".length)}`}
                          >
                            {trade.fills.length === 1 ? "約定の記録" : `約定の記録 ${index + 1}`}
                          </Link>
                        </span>
                      ))}
                    </span>
                  </td>
                  <td className="num">
                    <Amount value={trade.yen} />
                  </td>
                  <td className="num">
                    <Amount value={trade.soldCost} missing={missing} />
                  </td>
                  <td className="num">
                    <Amount value={trade.gain} missing={missing} />
                  </td>
                  <td className="num">
                    <Amount value={trade.realisedGain} />
                  </td>
                  <td className="num">
                    <Amount value={trade.heldQuantity} unit="BTC" />
                  </td>
                  <td className="num">
                    <Amount value={trade.heldCost} missing={reason} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function BitcoinGainsPanels(): ReactNode {
  const gains = useBitcoinGains();
  return (
    <QueryBoundary query={gains} label="BTC の損益">
      {(data) => (
        <>
          {data.days.length === 0 ? (
            <EmptyState>
              BTC の残高の記録がまだありません。損益がないという意味ではありません。
            </EmptyState>
          ) : (
            <Days days={data.days} />
          )}
          <Panel
            id="profit-loss-bitcoin-sales"
            title="BTC を売って確定した損益"
            note="SBI VCトレードの現物の売買を積み上げた金額です。受け取った金額から、売った分の買った値段（移動平均）を引いています。別の計算方法では違う金額になります。"
          >
            <Trades data={data} />
          </Panel>
        </>
      )}
    </QueryBoundary>
  );
}
