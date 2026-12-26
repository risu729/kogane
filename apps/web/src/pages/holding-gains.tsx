// The stocks held, one by one, on 損益の推移 (#556 #557): what SBI証券 states
// each cost and gained, and one chosen stock day by day. Every amount comes from
// `GET /api/v2/holding-gains`; the page adds nothing up.
import { useState, type ReactNode } from "react";
import { compareDecimals, decimalLiteral } from "../../../../packages/domain/src/values.ts";
import type {
  HoldingAmounts,
  HoldingGain,
} from "../../../../packages/observation-shared/src/holding-gains-contract.ts";
import type { ChartPoint } from "../chart-scale.ts";
import { LineChart } from "../line-chart.tsx";
import { formatDecimalText } from "../money.ts";
import { useHoldingHistory, useLatestHoldings, type LatestHoldings } from "../profit-loss-api.ts";
import { Link } from "../router.tsx";
import { tokyoTime } from "../tokyo-time.ts";
import { EmptyState, Notice, Nullable, Panel, QueryBoundary } from "../ui.tsx";

/** A day without a capture leaves a gap. */
const NEXT_DAY = 1;
const keyOf = (item: HoldingGain) =>
  `${item.sourceAccount} ${item.market ?? ""} ${item.code} ${item.account ?? ""}`;
const nameOf = (item: HoldingGain) => `${item.code} ${item.name ?? ""}`.trim();

/** The account class, with what tells two holdings apart that would read the same. */
function accountOf(item: HoldingGain, all: readonly HoldingGain[]): string {
  const account = item.account ?? "記録なし";
  if (all.every((one) => one === item || one.code !== item.code || one.account !== item.account))
    return account;
  const deposit = item.sourceAccount.split("deposit-type=")[1];
  return [
    account,
    ...(deposit === undefined ? [] : [`預り区分コード ${deposit}`]),
    `市場 ${item.market ?? "記録なし"}`,
  ].join("、");
}

/**
 * The yen amount, below it the same in the stock's own currency, and for the
 * gain what of it is the price and what the exchange rate.
 */
function Amounts({ item, field }: { item: HoldingGain; field: keyof HoldingAmounts }): ReactNode {
  const one = (value: string | null, unit: string) =>
    value === null ? (
      <Nullable value={null} placeholder="記録なし" />
    ) : (
      `${formatDecimalText(value)} ${unit}`
    );
  return (
    <td className="num">
      {one(item[field], "円")}
      {item.own === null ? null : (
        <span className="holdings-change-capture dim">
          {one(item.own[field], item.own.currency)}
        </span>
      )}
      {field !== "gain" || item.gainParts === null ? null : (
        <>
          <span className="holdings-change-capture dim">
            うち株価 {one(item.gainParts.price, "円")}
          </span>
          <span className="holdings-change-capture dim">
            うち為替 {one(item.gainParts.exchange, "円")}
          </span>
        </>
      )}
    </td>
  );
}

function Quantity({ item }: { item: HoldingGain }): ReactNode {
  return (
    <td className="num">
      {item.quantity === null ? (
        <Nullable value={null} placeholder="記録なし" />
      ) : (
        `${formatDecimalText(item.quantity)} 株`
      )}
    </td>
  );
}

const byValue = (a: HoldingGain, b: HoldingGain): number =>
  a.value === null || b.value === null
    ? Number(a.value === null) - Number(b.value === null)
    : compareDecimals(decimalLiteral(b.value), decimalLiteral(a.value));

function DayTable({ days }: { days: readonly HoldingGain[] }): ReactNode {
  return (
    <details>
      <summary>この銘柄の日ごとの数字 {days.length} 日分</summary>
      <div className="table-scroll" role="region" aria-label="銘柄の日ごとの数字" tabIndex={0}>
        <table className="profit-loss-table">
          <caption>新しい日付が上です。その日の最後に取得した記録です。</caption>
          <thead>
            <tr>
              <th scope="col">日付</th>
              <th scope="col" className="num">
                数量
              </th>
              <th scope="col" className="num">
                買った値段
              </th>
              <th scope="col" className="num">
                評価額
              </th>
              <th scope="col" className="num">
                含み損益
              </th>
            </tr>
          </thead>
          <tbody>
            {[...days].reverse().map((day) => (
              <tr key={day.ref}>
                <th scope="row">{day.date}</th>
                <Quantity item={day} />
                <Amounts item={day} field="cost" />
                <Amounts item={day} field="value" />
                <Amounts item={day} field="gain" />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function History({ item }: { item: HoldingGain }): ReactNode {
  const history = useHoldingHistory(item.code);
  const label = `${nameOf(item)} の含み損益`;
  return (
    <QueryBoundary query={history} label={label}>
      {(items) => {
        const days = items.filter((day) => keyOf(day) === keyOf(item));
        const points = days.flatMap((day): ChartPoint[] =>
          day.gain === null ? [] : [{ date: day.date, value: day.gain }],
        );
        return days.length === 0 ? (
          <EmptyState>この銘柄の日ごとの記録はありません。</EmptyState>
        ) : (
          <>
            {points.length === 0 ? (
              <Notice tone="warn" role="note">
                含み損益の記録がある日がないため、グラフは出しません。
              </Notice>
            ) : null}
            <LineChart
              label={label}
              unit="円"
              gapDays={NEXT_DAY}
              series={[{ key: "gain", label: "含み損益", tone: "total", points }]}
            />
            <DayTable days={days} />
          </>
        );
      }}
    </QueryBoundary>
  );
}

function Holdings({ data }: { data: LatestHoldings }): ReactNode {
  const [chosen, setChosen] = useState<string | null>(null);
  const { captures } = data;
  const items = [...data.items].sort(byValue);
  const item = items.find((one) => keyOf(one) === chosen) ?? items[0];
  const captured = (
    <p className="footnote">
      {[
        captures.domestic === null
          ? "国内株の記録はまだありません。"
          : `国内株は ${tokyoTime(captures.domestic)} に取得した記録です。`,
        captures.foreign === null
          ? "米国株の記録はまだありません。"
          : `米国株は ${tokyoTime(captures.foreign)} に取得した記録です。`,
      ].join("")}
    </p>
  );
  if (item === undefined)
    return (
      <div className="panel-body">
        <EmptyState>
          {captures.domestic === null || captures.foreign === null
            ? "SBI証券の持ち株の記録がまだそろっていません。持っていないという意味ではありません。"
            : "SBI証券が示す持ち株はありません。"}
        </EmptyState>
        {captured}
      </div>
    );
  return (
    <>
      <div className="panel-body">
        <h3>{nameOf(item)}</h3>
        <p className="footnote">
          口座区分 {accountOf(item, items)}。下の表で銘柄を選ぶと、ここに推移が出ます。
        </p>
        <History key={keyOf(item)} item={item} />
      </div>
      <div className="table-scroll" role="region" aria-label="銘柄ごとの一覧" tabIndex={0}>
        <table className="profit-loss-table">
          <caption>評価額が大きい順です。米国株は、円の金額の下にドルの金額も出します。</caption>
          <thead>
            <tr>
              <th scope="col">銘柄</th>
              <th scope="col" className="num">
                数量
              </th>
              <th scope="col" className="num">
                1株の買った値段
              </th>
              <th scope="col" className="num">
                買った値段
              </th>
              <th scope="col" className="num">
                評価額
              </th>
              <th scope="col" className="num">
                含み損益
              </th>
              <th scope="col">推移</th>
            </tr>
          </thead>
          <tbody>
            {items.map((one) => (
              <tr key={one.ref}>
                <td>
                  <Link to={`/observations/position/${one.ref.slice("position:".length)}`}>
                    {nameOf(one)}
                  </Link>
                  <span className="holdings-change-capture dim">
                    口座区分 {accountOf(one, items)}
                  </span>
                </td>
                <Quantity item={one} />
                <Amounts item={one} field="unitCost" />
                <Amounts item={one} field="cost" />
                <Amounts item={one} field="value" />
                <Amounts item={one} field="gain" />
                <td>
                  <button
                    type="button"
                    className="button"
                    aria-pressed={one === item}
                    aria-label={`${nameOf(one)}（${accountOf(one, items)}）の推移を見る`}
                    onClick={() => setChosen(keyOf(one))}
                  >
                    見る
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel-body">{captured}</div>
    </>
  );
}

export function HoldingGainsPanel(): ReactNode {
  const latest = useLatestHoldings();
  return (
    <Panel
      id="profit-loss-holdings"
      title="銘柄ごとの買った値段と含み損益"
      note="SBI証券が示す金額です。買った値段は、評価額から含み損益を引いた金額です。米国株の円の含み損益は、Kogane が株価の分と為替の分に分けています。株価の分は、ドルの含み損益を、その記録の為替（円の評価額÷ドルの評価額）で円にした金額です。残りが為替の分です。投資信託は含みません。"
    >
      <QueryBoundary query={latest} label="銘柄ごとの含み損益">
        {(data) => <Holdings data={data} />}
      </QueryBoundary>
    </Panel>
  );
}
