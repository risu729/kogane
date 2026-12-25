// 損益の推移: how SBI証券's stocks have gained or lost over time (#557). Three
// things are drawn apart and never added into one number: the gain not yet
// taken, week by week, as SBI証券 states it (ADR 0098); the gain of each sale;
// and the dividends received (ADR 0106, amendment of 2026-12-25). The page
// adds up only the running totals of sales and of dividends, one currency at a
// time and exactly. Nothing here is a tax result.
import type { ReactNode } from "react";
import { civilDateOfInstant } from "../../../../packages/domain/src/civil-date.ts";
import {
  addDecimals,
  decimalLiteral,
  decimalToString,
} from "../../../../packages/domain/src/values.ts";
import {
  INVESTMENT_INCOME_SINCE,
  type DividendPayment,
  type InvestmentIncomeCurrency,
  type StockSale,
} from "../../../../packages/observation-shared/src/investment-income-contract.ts";
import { useFeatures } from "../api.ts";
import type { ChartPoint } from "../chart-scale.ts";
import { LineChart, type ChartSeries } from "../line-chart.tsx";
import { formatDecimalText } from "../money.ts";
import {
  useDividends,
  useSales,
  useWeeklyStocks,
  type IncomeList,
  type StockCategory,
  type WeeklyPoint,
} from "../profit-loss-api.ts";
import { Link } from "../router.tsx";
import { EmptyState, Loading, Notice, Nullable, Panel, QueryBoundary } from "../ui.tsx";

const UNITS: Record<InvestmentIncomeCurrency, string> = { JPY: "円", USD: "USD" };
const ACCOUNTS: Record<string, string> = {
  NISA_GROWTH: "NISA（成長投資枠）",
  SPECIFIC_NORMAL: "特定口座",
};
const STOCKS: Record<StockCategory, { label: string; tone: ChartSeries["tone"] }> = {
  ALL: { label: "合計", tone: "total" },
  DOMESTIC_STOCK_SPOT: { label: "国内株", tone: "domestic" },
  FOREIGN_STOCK_US: { label: "米国株", tone: "us" },
};
const CATEGORIES = Object.keys(STOCKS) as StockCategory[];
/** The record is weekly: two points further apart have a week between them that is not known. */
const WEEK_DAYS = 7;

const accountLabel = (code: string): string =>
  Object.hasOwn(ACCOUNTS, code) ? ACCOUNTS[code]! : code;

function Money({ value, unit }: { value: string | null; unit: string }): ReactNode {
  return value === null ? (
    <Nullable value={null} placeholder="記録なし" />
  ) : (
    <span>
      {formatDecimalText(value)} {unit}
    </span>
  );
}

const pointsOf = (weeks: readonly WeeklyPoint[], field: "valuation" | "cost" | "gain") =>
  weeks.flatMap((week): ChartPoint[] =>
    week[field] === null ? [] : [{ date: week.date, value: week[field] }],
  );

function WeeklyTable({ weekly }: { weekly: Record<StockCategory, WeeklyPoint[]> }): ReactNode {
  const held = CATEGORIES.map(
    (category) => new Map(weekly[category].map((week) => [week.date, week])),
  );
  const dates = [...new Set(held.flatMap((weeks) => [...weeks.keys()]))].sort().reverse();
  return (
    <details className="panel-body">
      <summary>週ごとの数字 {dates.length} 週分</summary>
      <div className="table-scroll" role="region" aria-label="週ごとの数字" tabIndex={0}>
        <table>
          <caption>新しい週が上です。単位は円で、SBI証券が示す金額をそのまま出しています。</caption>
          <thead>
            <tr>
              <th scope="col">週（土曜日）</th>
              {CATEGORIES.map((category) => (
                <th key={category} scope="col" className="num">
                  {STOCKS[category].label}の含み損益
                </th>
              ))}
              <th scope="col" className="num">
                合計の評価額
              </th>
              <th scope="col" className="num">
                合計の買った値段
              </th>
            </tr>
          </thead>
          <tbody>
            {dates.map((date) => (
              <tr key={date}>
                <th scope="row">{date}</th>
                {held.map((weeks, index) => (
                  <td key={CATEGORIES[index]} className="num">
                    <Money value={weeks.get(date)?.gain ?? null} unit="円" />
                  </td>
                ))}
                <td className="num">
                  <Money value={held[0]!.get(date)?.valuation ?? null} unit="円" />
                </td>
                <td className="num">
                  <Money value={held[0]!.get(date)?.cost ?? null} unit="円" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Weekly({ weekly }: { weekly: Record<StockCategory, WeeklyPoint[]> }): ReactNode {
  if (CATEGORIES.every((category) => weekly[category].length === 0))
    return (
      <EmptyState>
        SBI証券の週ごとの記録がまだありません。損益がないという意味ではありません。
      </EmptyState>
    );
  return (
    <>
      <Panel id="profit-loss-unrealised" title="持っている株の含み損益">
        <div className="panel-body">
          <LineChart
            label="持っている株の含み損益"
            unit="円"
            gapDays={WEEK_DAYS}
            series={CATEGORIES.map((category) => ({
              key: category,
              ...STOCKS[category],
              points: pointsOf(weekly[category], "gain"),
            }))}
          />
          <p className="footnote">
            SBI証券が毎週土曜日の時点で示す金額です。米国株は為替の変動を含みます。売った株の損益と配当は含みません。
          </p>
        </div>
      </Panel>
      <Panel id="profit-loss-value" title="株の評価額と買った値段">
        <div className="panel-body">
          <LineChart
            label="株の評価額と買った値段"
            unit="円"
            gapDays={WEEK_DAYS}
            series={[
              {
                key: "valuation",
                label: "評価額",
                tone: "total",
                points: pointsOf(weekly.ALL, "valuation"),
              },
              {
                key: "cost",
                label: "買った値段",
                tone: "cost",
                points: pointsOf(weekly.ALL, "cost"),
              },
            ]}
          />
          <p className="footnote">
            国内株と米国株の合計です。買い足すと両方の線が上がります。2本の差が含み損益です。
          </p>
        </div>
        <WeeklyTable weekly={weekly} />
      </Panel>
    </>
  );
}

/**
 * The running total from the first day of SBI証券's record to the day it was
 * captured, or null when a row does not state its amount: a total that leaves
 * one out would be a wrong total.
 */
function runningTotal<T extends { date: string }>(
  items: readonly T[],
  amount: (item: T) => string | null,
  capturedAt: string,
): ChartPoint[] | null {
  let total = decimalLiteral("0");
  const byDate = new Map([[INVESTMENT_INCOME_SINCE as string, "0"]]);
  for (const item of items) {
    const value = amount(item);
    if (value === null) return null;
    total = addDecimals(total, decimalLiteral(value));
    byDate.set(item.date, decimalToString(total));
  }
  const until = civilDateOfInstant(capturedAt, "Asia/Tokyo");
  // Never drawn back in time: a payment dated after the capture ends the line itself.
  if (until !== null && until > (items.at(-1)?.date ?? INVESTMENT_INCOME_SINCE))
    byDate.set(until, decimalToString(total));
  return [...byDate].map(([date, value]) => ({ date, value }));
}

function Running({
  label,
  unit,
  tone,
  points,
}: {
  label: string;
  unit: string;
  tone: ChartSeries["tone"];
  points: ChartPoint[] | null;
}): ReactNode {
  return points === null ? (
    <Notice tone="warn" role="note">
      金額の記録がないものがあるため、積み上げた金額は出しません。
    </Notice>
  ) : (
    <LineChart label={label} unit={unit} step series={[{ key: label, label, tone, points }]} />
  );
}

function StockHead({ item }: { item: DividendPayment | StockSale }): ReactNode {
  return (
    <td>
      <Link to={`/observations/valuation/${item.ref.slice(item.ref.indexOf(":") + 1)}`}>
        {item.code} {item.name}
      </Link>
      <span className="holdings-change-capture dim">
        {accountLabel(item.accountType)} · {formatDecimalText(item.quantity)} 株
      </span>
    </td>
  );
}

const NONE_LISTED = "という意味ではありません。取得した記録に載っていないだけです。";

function Sales({ list }: { list: IncomeList<StockSale> }): ReactNode {
  if (list.capturedAt === null)
    return <EmptyState>売却の記録はありません。売っていない{NONE_LISTED}</EmptyState>;
  return (
    <>
      <div className="panel-body">
        <Running
          label="売って確定した損益の積み上げ"
          unit="円"
          tone="domestic"
          points={runningTotal(list.items, (item) => item.gainBeforeTax, list.capturedAt)}
        />
      </div>
      <div className="table-scroll" role="region" aria-label="売却の一覧" tabIndex={0}>
        <table>
          <caption>新しい約定日が上です。</caption>
          <thead>
            <tr>
              <th scope="col">約定日</th>
              <th scope="col">銘柄</th>
              <th scope="col" className="num">
                売った金額
              </th>
              <th scope="col" className="num">
                1株の売値
              </th>
              <th scope="col" className="num">
                1株の平均取得単価
              </th>
              <th scope="col" className="num">
                損益（税引前）
              </th>
            </tr>
          </thead>
          <tbody>
            {[...list.items].reverse().map((item) => (
              <tr key={item.ref}>
                <th scope="row">{item.date}</th>
                <StockHead item={item} />
                <td className="num">
                  <Money value={item.proceeds} unit={UNITS[item.currency]} />
                </td>
                <td className="num">
                  <Money value={item.unitPrice} unit={UNITS[item.currency]} />
                </td>
                <td className="num">
                  <Money value={item.averageAcquisitionUnitCost} unit={UNITS[item.currency]} />
                </td>
                <td className="num">
                  <Money value={item.gainBeforeTax} unit={UNITS[item.currency]} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function Dividends({ list }: { list: IncomeList<DividendPayment> }): ReactNode {
  if (list.capturedAt === null)
    return <EmptyState>配当の記録はありません。受け取っていない{NONE_LISTED}</EmptyState>;
  const { capturedAt, items } = list;
  return (
    <>
      <div className="panel-body">
        {(["JPY", "USD"] as const).map((currency) => {
          const paid = items.filter((item) => item.currency === currency);
          return paid.length === 0 ? null : (
            <section key={currency} className="profit-loss-currency">
              <h3>{currency === "JPY" ? "円で受け取った配当" : "ドルで受け取った配当"}</h3>
              <Running
                label={`${currency === "JPY" ? "円" : "ドル"}の配当の積み上げ（税引後）`}
                unit={UNITS[currency]}
                tone={currency === "JPY" ? "domestic" : "us"}
                points={runningTotal(paid, (item) => item.net, capturedAt)}
              />
            </section>
          );
        })}
      </div>
      <div className="table-scroll" role="region" aria-label="配当の一覧" tabIndex={0}>
        <table>
          <caption>新しい受取日が上です。</caption>
          <thead>
            <tr>
              <th scope="col">受取日</th>
              <th scope="col">銘柄</th>
              <th scope="col" className="num">
                税引前
              </th>
              <th scope="col" className="num">
                税
              </th>
              <th scope="col" className="num">
                税引後
              </th>
            </tr>
          </thead>
          <tbody>
            {[...items].reverse().map((item) => (
              <tr key={item.ref}>
                <th scope="row">{item.date}</th>
                <StockHead item={item} />
                {([item.gross, item.tax, item.net] as const).map((value, index) => (
                  <td key={index} className="num">
                    <Money value={value} unit={UNITS[item.currency]} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function ProfitLossPage(): ReactNode {
  const features = useFeatures();
  const weekly = useWeeklyStocks();
  const sales = useSales();
  const dividends = useDividends();
  if (!features.known) return <Loading label="損益の推移" />;
  return (
    <>
      <div className="page-head">
        <h1>損益の推移</h1>
        <p className="lede">
          SBI証券の株について、含み損益、売って確定した損益、受け取った配当の推移を示します。
        </p>
        <p className="footnote">
          3つは別々の金額です。1つの数字にはまとめません。BTC、投資信託、外貨の損益はまだ含みません。
        </p>
      </div>
      {!features.reportedStateOnDate ? (
        <EmptyState>この接続先は損益の推移を提供していません。</EmptyState>
      ) : (
        <>
          <QueryBoundary query={weekly} label="週ごとの含み損益">
            {(data) => <Weekly weekly={data} />}
          </QueryBoundary>
          <Panel
            id="profit-loss-sales"
            title="売って確定した損益"
            note="国内株の売却を約定日ごとに積み上げた、税引前の金額です。米国株の売却はまだ読み取れません。"
          >
            <QueryBoundary query={sales} label="売って確定した損益">
              {(data) => <Sales list={data} />}
            </QueryBoundary>
          </Panel>
          <Panel
            id="profit-loss-dividends"
            title="受け取った配当"
            note="受取日ごとに積み上げた、税引後の金額です。円とドルは足しません。"
          >
            <QueryBoundary query={dividends} label="受け取った配当">
              {(data) => <Dividends list={data} />}
            </QueryBoundary>
          </Panel>
        </>
      )}
    </>
  );
}
