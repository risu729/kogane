// One line chart without a chart library: amounts of one unit over dates. The
// readout above the plot is the legend and says the exact amounts of the chosen
// date, so nothing is told by colour or by hovering alone, and the page lists
// the same amounts in a table.
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { amountTicks, dayOf, monthTicks, nearest, type ChartPoint } from "./chart-scale.ts";
import { formatDecimal, formatDecimalText } from "./money.ts";
import { decimalToString } from "../../../packages/domain/src/values.ts";

export interface ChartSeries {
  key: string;
  label: string;
  /** The colour's class, one per thing drawn (styles/charts.css). */
  tone: "total" | "domestic" | "us" | "cost";
  /** What the readout says on a date without a point; 記録なし unless given. */
  missing?: string;
  /** Ascending dates. */
  points: ChartPoint[];
}

const HEIGHT = 240;
const TOP = 12;
const BOTTOM = 26;
const RIGHT = 12;
/** The axis text is 11px; a digit is about 6.5px of it. */
const DIGIT = 6.5;

export function LineChart({
  label,
  unit,
  series,
  step = false,
  gapDays = Number.POSITIVE_INFINITY,
}: {
  /** What is drawn, for a reader who does not see it. */
  label: string;
  unit: string;
  series: readonly ChartSeries[];
  /** An amount that holds until the next date, such as a running total. */
  step?: boolean;
  /** Two dates further apart than this are not joined: the time between is not known. */
  gapDays?: number;
}): ReactNode {
  const holder = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [chosen, setChosen] = useState<number | null>(null);
  useEffect(() => {
    const element = holder.current;
    if (element === null) return;
    const observer = new ResizeObserver(() => setWidth(Math.max(element.clientWidth, 240)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const dates = [...new Set(series.flatMap((one) => one.points.map((point) => point.date)))].sort();
  if (dates.length === 0) return null;
  const days = dates.map(dayOf);
  const at = Math.min(chosen ?? dates.length - 1, dates.length - 1);
  const values = series.flatMap((one) => one.points.map((point) => Number(point.value)));
  const ticks = amountTicks(Math.min(...values), Math.max(...values));
  const tickTexts = ticks.map(formatDecimal);
  const tickValues = ticks.map((tick) => Number(decimalToString(tick)));
  const left = Math.ceil(Math.max(...tickTexts.map((text) => text.length)) * DIGIT) + 12;
  const low = tickValues[0]!;
  const high = tickValues.at(-1)!;
  const plotWidth = width - left - RIGHT;
  const spanDays = days.at(-1)! - days[0]! || 1;
  const x = (day: number) => left + ((day - days[0]!) / spanDays) * plotWidth;
  const y = (value: number) => TOP + ((high - value) / (high - low || 1)) * (HEIGHT - TOP - BOTTOM);

  const path = (points: readonly ChartPoint[]) =>
    points
      .map((point, index) => {
        const px = x(dayOf(point.date)).toFixed(1);
        const py = y(Number(point.value)).toFixed(1);
        const joined = (one: ChartPoint | undefined) =>
          one !== undefined && Math.abs(dayOf(point.date) - dayOf(one.date)) <= gapDays;
        // A point joined to nothing is a dot: the round cap of a line without length.
        if (!joined(points[index - 1]))
          return `M${px} ${py}${joined(points[index + 1]) ? "" : "h0"}`;
        return step ? `H${px}V${py}` : `L${px} ${py}`;
      })
      .join("");

  const move = (index: number) => setChosen(Math.max(0, Math.min(dates.length - 1, index)));
  const onKeyDown = (event: KeyboardEvent) => {
    const target = {
      ArrowLeft: at - 1,
      ArrowDown: at - 1,
      ArrowRight: at + 1,
      ArrowUp: at + 1,
      Home: 0,
      End: dates.length - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    move(target);
  };
  const onPointer = (event: PointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * width;
    move(nearest(days, days[0]! + ((px - left) / plotWidth) * spanDays));
  };
  const chosenDate = dates[at]!;
  const amounts = series.map((one) => {
    const value = one.points.find((point) => point.date === chosenDate)?.value;
    return {
      ...one,
      value,
      text:
        value === undefined ? (one.missing ?? "記録なし") : `${formatDecimalText(value)} ${unit}`,
    };
  });

  return (
    <div className="line-chart" ref={holder}>
      <div className="line-chart-readout">
        <span className="line-chart-date">{chosenDate}</span>
        {amounts.map((one) => (
          <span key={one.key} className="line-chart-amount">
            <svg className="line-chart-key" viewBox="0 0 16 8" aria-hidden="true">
              <path className={`chart-line chart-${one.tone}`} d="M1 4H15" />
            </svg>
            {series.length === 1 ? null : <span className="dim">{one.label}</span>}
            <strong>{one.text}</strong>
          </span>
        ))}
      </div>
      <div
        className="line-chart-plot"
        role="slider"
        tabIndex={0}
        aria-label={`${label}（左右の矢印キーで日付を選ぶ）`}
        aria-valuemin={1}
        aria-valuemax={dates.length}
        aria-valuenow={at + 1}
        aria-valuetext={`${chosenDate}: ${amounts.map((one) => `${one.label} ${one.text}`).join("、")}`}
        onKeyDown={onKeyDown}
        onPointerDown={onPointer}
        onPointerMove={onPointer}
        onPointerLeave={(event) => {
          // A touch ends with a leave; what it chose stays readable.
          if (event.pointerType === "mouse") setChosen(null);
        }}
      >
        <svg viewBox={`0 0 ${width} ${HEIGHT}`} width={width} height={HEIGHT} aria-hidden="true">
          {ticks.map((_, index) => (
            <g key={tickTexts[index]}>
              <path
                className={tickValues[index] === 0 ? "chart-zero" : "chart-grid"}
                d={`M${left} ${y(tickValues[index]!).toFixed(1)}H${width - RIGHT}`}
              />
              <text
                className="chart-text"
                x={left - 8}
                y={y(tickValues[index]!) + 4}
                textAnchor="end"
              >
                {tickTexts[index]}
              </text>
            </g>
          ))}
          {monthTicks(dates[0]!, dates.at(-1)!, Math.floor(plotWidth / 64)).map((day) => (
            <text
              key={day}
              className="chart-text"
              x={x(dayOf(day))}
              y={HEIGHT - 6}
              // A month at the right edge would be cut off if it were centred.
              textAnchor={x(dayOf(day)) > width - 24 ? "end" : "middle"}
            >
              {day.slice(0, 7).replace("-", "/")}
            </text>
          ))}
          <path
            className="chart-crosshair"
            d={`M${x(days[at]!).toFixed(1)} ${TOP}V${HEIGHT - BOTTOM}`}
          />
          {series.map((one) => (
            <path key={one.key} className={`chart-line chart-${one.tone}`} d={path(one.points)} />
          ))}
          {amounts.map((one) =>
            one.value === undefined ? null : (
              <circle
                key={one.key}
                className={`chart-dot chart-${one.tone}`}
                cx={x(days[at]!)}
                cy={y(Number(one.value))}
                r={4}
              />
            ),
          )}
        </svg>
      </div>
      <p className="footnote">縦軸の単位は{unit}です。</p>
    </div>
  );
}
