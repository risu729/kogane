// 損益の推移: how SBI証券's stocks and, in bitcoin-gains.tsx, the BTC at SBI
// VCトレード have gained or lost over time (#557). For stocks three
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
import { BitcoinGainsPanels } from "./bitcoin-gains.tsx";
import { HoldingGainsPanel } from "./holding-gains.tsx";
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
import { tokyoTime } from "../tokyo-time.ts";
import { EmptyState, Loading, Notice, Nullable, Panel, QueryBoundary } from "../ui.tsx";

const UNITS: Record<InvestmentIncomeCurrency, string> = { JPY: "円", USD: "USD" };
const CURRENCY_LABELS: Record<InvestmentIncomeCurrency, string> = { JPY: "円", USD: "ドル" };
const CURRENCIES = ["JPY", "USD"] as const;
/** The record starts here, so a total says so: it is not a lifetime total. */
const SINCE_LABEL = INVESTMENT_INCOME_SINCE.replace(/^(\d+)-0?(\d+)-0?(\d+)$/u, "$1年$2月$3日");
type IncomeItem = DividendPayment | StockSale;
const STOCKS: Record<StockCategory, { label: string; tone: ChartSeries["tone"] }> = {
  ALL: { label: "合計", tone: "total" },
  DOMESTIC_STOCK_SPOT: { label: "国内株", tone: "domestic" },
  FOREIGN_STOCK_US: { label: "米国株", tone: "us" },
};
const CATEGORIES = Object.keys(STOCKS) as StockCategory[];
/** The record is weekly: two points further apart have a week between them that is not known. */
const WEEK_DAYS = 7;

function Money({
  value,
  unit,
  missing = "記録なし",
}: {
  value: string | null;
  unit: string;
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
            SBI証券が毎週土曜日の時点で示す金額です。米国株も円の金額です。売った株の損益と配当は含みません。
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
            国内株と米国株の合計です。買い足すと両方の線が上がります。SBI証券が示す金額なので、2本の差は含み損益と少しずれる週があります。
          </p>
        </div>
        <WeeklyTable weekly={weekly} />
      </Panel>
    </>
  );
}

/**
 * The running total behind each item, in one currency from the first day of
 * SBI証券's record, or null when an item does not state its amount: a total
 * that leaves one out would be a wrong total.
 */
function runningTotals(
  items: readonly IncomeItem[],
  amount: (item: IncomeItem) => string | null,
): Map<string, string> | null {
  let total = decimalLiteral("0");
  const totals = new Map<string, string>();
  for (const item of items) {
    const value = amount(item);
    if (value === null) return null;
    total = addDecimals(total, decimalLiteral(value));
    totals.set(item.ref, decimalToString(total));
  }
  return totals;
}

/** The line of those totals, from the record's first day to the day it was captured. */
function totalPoints(
  items: readonly IncomeItem[],
  totals: ReadonlyMap<string, string>,
  capturedAt: string,
): ChartPoint[] {
  const byDate = new Map([[INVESTMENT_INCOME_SINCE as string, "0"]]);
  for (const item of items) byDate.set(item.date, totals.get(item.ref)!);
  const last = items.at(-1)!;
  const until = civilDateOfInstant(capturedAt, "Asia/Tokyo");
  // Never drawn back in time: a payment dated after the capture ends the line itself.
  if (until !== null && until > last.date) byDate.set(until, totals.get(last.ref)!);
  return [...byDate].map(([date, value]) => ({ date, value }));
}

interface Column<T> {
  label: string;
  value: (item: T) => string | null;
}

/**
 * One list of SBI証券's record: a running total per currency, never one across
 * currencies, and the table of the same rows with the total behind each.
 */
function Income<T extends IncomeItem>({
  list,
  what,
  heading,
  total,
  dateLabel,
  columns,
}: {
  list: IncomeList<T>;
  /** What one row is, such as 配当. */
  what: string;
  heading: string;
  /** The column that is added up. */
  total: Column<T>;
  dateLabel: string;
  columns: readonly Column<T>[];
}): ReactNode {
  const { capturedAt, items } = list;
  if (capturedAt === null)
    return (
      <EmptyState>
        {what}の記録はありません。{what}
        がなかったという意味ではありません。まだ取得していないか、取得した記録に載っていません。
      </EmptyState>
    );
  const groups = CURRENCIES.map((currency) => {
    const own = items.filter((item) => item.currency === currency);
    return { currency, own, totals: runningTotals(own, (item) => total.value(item as T)) };
  }).filter(({ own }) => own.length > 0);
  const totalBehind = (item: T) =>
    groups.find(({ currency }) => currency === item.currency)?.totals?.get(item.ref) ?? null;
  return (
    <>
      <div className="panel-body">
        {groups.map(({ currency, own, totals }) => {
          const label = `${heading}（${CURRENCY_LABELS[currency]}、${SINCE_LABEL}以降）`;
          return (
            <section key={currency} className="profit-loss-currency">
              <h3>{label}</h3>
              {totals === null ? (
                <Notice tone="warn" role="note">
                  金額の記録がないものがあるため、積み上げた金額は出しません。
                </Notice>
              ) : (
                <LineChart
                  label={label}
                  unit={UNITS[currency]}
                  step
                  series={[
                    {
                      key: currency,
                      label: heading,
                      tone: currency === "JPY" ? "domestic" : "us",
                      points: totalPoints(own, totals, capturedAt),
                    },
                  ]}
                />
              )}
            </section>
          );
        })}
        <p className="footnote">
          SBI証券から {tokyoTime(capturedAt)} に取得した記録です。これより後の{what}は含みません。
        </p>
      </div>
      <div className="table-scroll" role="region" aria-label={`${what}の一覧`} tabIndex={0}>
        <table className="profit-loss-table">
          <caption>新しい日付が上です。</caption>
          <thead>
            <tr>
              <th scope="col">{dateLabel}</th>
              <th scope="col">銘柄</th>
              {columns.map((column) => (
                <th key={column.label} scope="col" className="num">
                  {column.label}
                </th>
              ))}
              <th scope="col" className="num">
                {total.label}の積み上げ
              </th>
            </tr>
          </thead>
          <tbody>
            {[...items].reverse().map((item) => (
              <tr key={item.ref}>
                <th scope="row">{item.date}</th>
                <StockHead item={item} />
                {columns.map((column) => (
                  <td key={column.label} className="num">
                    <Money value={column.value(item)} unit={UNITS[item.currency]} />
                  </td>
                ))}
                <td className="num">
                  <Money
                    value={totalBehind(item)}
                    unit={UNITS[item.currency]}
                    missing="計算できません"
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function StockHead({ item }: { item: IncomeItem }): ReactNode {
  return (
    <td>
      <Link to={`/observations/valuation/${item.ref.slice(item.ref.indexOf(":") + 1)}`}>
        {item.code} {item.name}
      </Link>
      <span className="holdings-change-capture dim">
        口座区分 {item.accountType} · {formatDecimalText(item.quantity)} 株
      </span>
    </td>
  );
}

const SALE_GAIN: Column<StockSale> = {
  label: "損益（税引前）",
  value: (item) => item.gainBeforeTax,
};
const SALE_COLUMNS: readonly Column<StockSale>[] = [
  { label: "売った金額", value: (item) => item.proceeds },
  { label: "1株の売値", value: (item) => item.unitPrice },
  { label: "1株の平均取得単価", value: (item) => item.averageAcquisitionUnitCost },
  SALE_GAIN,
];
const DIVIDEND_NET: Column<DividendPayment> = { label: "税引後", value: (item) => item.net };
const DIVIDEND_COLUMNS: readonly Column<DividendPayment>[] = [
  { label: "税引前", value: (item) => item.gross },
  { label: "税", value: (item) => item.tax },
  DIVIDEND_NET,
];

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
          SBI証券の株と、SBI VCトレードの BTC
          について、含み損益と売って確定した損益の推移を示します。株は受け取った配当の推移も示します。
        </p>
        <p className="footnote">
          それぞれ別々の金額です。1つの数字にはまとめません。投資信託と外貨の損益はまだ含みません。税金の計算結果ではありません。
        </p>
      </div>
      {!features.reportedStateOnDate ? (
        <EmptyState>この接続先は損益の推移を提供していません。</EmptyState>
      ) : (
        <>
          <QueryBoundary query={weekly} label="週ごとの含み損益">
            {(data) => <Weekly weekly={data} />}
          </QueryBoundary>
          <HoldingGainsPanel />
          <Panel
            id="profit-loss-sales"
            title="売って確定した損益"
            note="国内株の売却を約定日ごとに積み上げた、税引前の金額です。米国株、投資信託、債券の売却はまだ読み取れません。1件でもあると、国内株の新しい売却もここに増えなくなります。"
          >
            <QueryBoundary query={sales} label="売って確定した損益">
              {(data) => (
                <Income
                  list={data}
                  what="売却"
                  heading="売って確定した損益の積み上げ"
                  total={SALE_GAIN}
                  dateLabel="約定日"
                  columns={SALE_COLUMNS}
                />
              )}
            </QueryBoundary>
          </Panel>
          <Panel
            id="profit-loss-dividends"
            title="受け取った配当"
            note="国内株と米国株の配当を日付ごとに積み上げた、税引後の金額です。円とドルは足しません。投資信託や債券の分配金はまだ読み取れません。1件でもあると、新しい配当もここに増えなくなります。"
          >
            <QueryBoundary query={dividends} label="受け取った配当">
              {(data) => (
                <Income
                  list={data}
                  what="配当"
                  heading="配当の積み上げ（税引後）"
                  total={DIVIDEND_NET}
                  dateLabel="日付"
                  columns={DIVIDEND_COLUMNS}
                />
              )}
            </QueryBoundary>
          </Panel>
          <BitcoinGainsPanels />
        </>
      )}
    </>
  );
}
