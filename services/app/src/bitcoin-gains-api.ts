// `GET /api/v2/bitcoin-gains?view=summary|days|trades`: what the BTC at SBI VC
// Trade cost and gained (`packages/domain/src/bitcoin-gains.ts`, ADR 0051
// amendment of 2026-12-25), from every stored spot trade and the last balance
// of each Tokyo day. Read-only, GET-only, under the reader authority every
// signed-in subject already has over the other GET routes;
// `kogane.bitcoin-gains.read` answers the same reader (ADR 0081).
import {
  coinHistory,
  type CoinDay,
  type SpotTrade,
  type TradeResult,
} from "../../../packages/domain/src/bitcoin-gains.ts";
import { isOneOf } from "../../../packages/domain/src/guards.ts";
import { providerYen } from "../../../packages/domain/src/portfolio-value.ts";
import {
  compareDecimals,
  decimalFromString,
  decimalToString,
  integerDecimal,
  type ExactDecimal,
} from "../../../packages/domain/src/values.ts";
import {
  BITCOIN_GAINS_PATH,
  BITCOIN_GAINS_VIEWS,
  type BitcoinDay,
  type BitcoinTrade,
} from "../../../packages/observation-shared/src/bitcoin-gains-contract.ts";
import { offsetPagedFields } from "../../../packages/observation-shared/src/paging-contract.ts";
import {
  BITCOIN_DAYS_SQL,
  BITCOIN_ROWS_MAX,
  BITCOIN_TRADES_SQL,
  type BitcoinBalanceRow,
  type SpotTradeRow,
} from "../../../packages/read-model/src/bitcoin-gains.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import { readerGrant } from "./agent-api";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";

export { BITCOIN_GAINS_PATH };

/** Days or trades on one page. */
export const BITCOIN_GAINS_PAGE = 100;
/** The deepest offset a page reaches: every row an answer may be computed from. */
export const BITCOIN_GAINS_MAX_OFFSET = BITCOIN_ROWS_MAX;

const text = (value: ExactDecimal | null): string | null =>
  value === null ? null : decimalToString(value);

function parse(params: URLSearchParams) {
  for (const [key, value] of params)
    if (!["view", "offset"].includes(key) || params.getAll(key).length !== 1 || value === "")
      throw new HttpError(400, "invalid_query");
  const view = params.get("view");
  const offsetText = params.get("offset");
  // The summary is unpaged: a position on it is a request for something else.
  if (!isOneOf(BITCOIN_GAINS_VIEWS)(view) || (view === "summary" && offsetText !== null))
    throw new HttpError(400, "invalid_query");
  const offset = Number(offsetText ?? "0");
  if (!/^(0|[1-9]\d{0,4})$/u.test(offsetText ?? "0") || offset > BITCOIN_GAINS_MAX_OFFSET)
    throw new HttpError(400, "invalid_offset");
  return { view, offset };
}

const decimal = (value: string | null): ExactDecimal | null => {
  const read = value === null ? null : decimalFromString(value);
  return read?.ok ? read.value : null;
};

/**
 * A price or commission the row lacks (an older parser kept such rows), or a
 * trade the exchange corrected, leaves its yen unknown. Without a direction or
 * a quantity no trade behind it has a cost either, so the read is refused.
 */
function trade(row: SpotTradeRow): SpotTrade {
  const quantity = decimal(row.quantity);
  if (
    !isOneOf(["buy", "sell"] as const)(row.direction) ||
    quantity === null ||
    compareDecimals(quantity, integerDecimal(0)) <= 0
  )
    throw new HttpError(409, "bitcoin_record_unreadable");
  return {
    observationId: row.id,
    parseRunId: row.parse_run_id,
    executedAt: row.executed_at,
    direction: row.direction,
    quantity,
    price: decimal(row.price),
    commission: row.corrected === 0 ? decimal(row.commission) : null,
  };
}

function balance(row: BitcoinBalanceRow) {
  const quantity = decimal(row.quantity);
  if (quantity === null) throw new HttpError(409, "bitcoin_record_unreadable");
  const yen = providerYen(row.yen_text);
  return {
    statedAt: row.stated_at,
    quantity,
    value: yen?.value.status === "exact" ? yen.value.value : null,
  };
}

const dayAnswer = (day: CoinDay, row: BitcoinBalanceRow): BitcoinDay => ({
  date: row.day,
  capturedAt: row.captured_at,
  ref: `balance:${row.id}`,
  quantity: decimalToString(day.quantity),
  value: text(day.value),
  cost: text(day.cost),
  gain: text(day.gain),
  reasonCode: day.reasonCode,
});

const tradeAnswer = (result: TradeResult): BitcoinTrade => ({
  executedAt: result.executedAt,
  direction: result.direction,
  quantity: decimalToString(result.quantity),
  yen: text(result.yen),
  soldCost: text(result.soldCost),
  gain: text(result.gain),
  heldQuantity: text(result.heldQuantity),
  heldCost: text(result.heldCost),
  realisedGain: text(result.realisedGain),
  reasonCode: result.reasonCode,
  fills: result.fills.map((fill) => ({
    ref: `transaction:${fill.observationId}`,
    quantity: decimalToString(fill.quantity),
    price: text(fill.price),
    commission: text(fill.commission),
  })),
});

/** The answer of the route and of `kogane.bitcoin-gains.read`; refusals are `HttpError`s. */
export async function readBitcoinGains(
  env: Env,
  params: URLSearchParams,
): Promise<Record<string, unknown>> {
  const { view, offset } = parse(params);
  const sql = d1Executor(env.DB);
  const [tradeRows, balanceRows] = await Promise.all([
    sql.all<SpotTradeRow>(BITCOIN_TRADES_SQL, []),
    sql.all<BitcoinBalanceRow>(BITCOIN_DAYS_SQL, []),
  ]);
  // A history cut at the bound would give another cost: refused, never cut.
  if (tradeRows.length > BITCOIN_ROWS_MAX || balanceRows.length > BITCOIN_ROWS_MAX)
    throw new HttpError(413, "result_limit_exceeded");
  // Two accounts are two books; one was ever seen, so more is refused, not mixed.
  const rows = [...tradeRows, ...balanceRows];
  if (
    new Set(rows.map((row) => row.source_account)).size > 1 ||
    new Set(rows.flatMap((row) => row.fx_account ?? [])).size > 1
  )
    throw new HttpError(409, "several_accounts");
  const history = coinHistory(tradeRows.map(trade), balanceRows.map(balance));
  const { trades } = history;
  const days = history.days.map((day, index) => dayAnswer(day, balanceRows[index]!));
  const head = {
    apiVersion: 2,
    source: "sbi-vc-trade",
    instrument: "BTC",
    method: "moving-average",
    capturedAt: days.at(-1)?.capturedAt ?? null,
    tradesCapturedAt: tradeRows.reduce<string | null>(
      (newest, row) => (newest === null || row.captured_at > newest ? row.captured_at : newest),
      null,
    ),
    view,
  };
  if (view === "summary") {
    const last = trades.at(-1);
    return {
      ...head,
      trades: {
        count: trades.length,
        fills: tradeRows.length,
        first: trades[0]?.executedAt ?? null,
        last: last?.executedAt ?? null,
      },
      realisedGain: text(last?.realisedGain ?? null),
      days: { count: days.length, withoutGain: days.filter((day) => day.gain === null).length },
      latest: days.at(-1) ?? null,
    };
  }
  // Newest first, as every list of this service.
  const all = view === "days" ? days.toReversed() : trades.map(tradeAnswer).toReversed();
  const items = all.slice(offset, offset + BITCOIN_GAINS_PAGE);
  return {
    ...head,
    items,
    ...offsetPagedFields({
      offset,
      limit: BITCOIN_GAINS_PAGE,
      returned: items.length,
      hasMore: all.length > offset + items.length,
    }),
  };
}

export async function bitcoinGainsApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== BITCOIN_GAINS_PATH) return null;
  assertMethod(request, READ_METHODS);
  // The reader authority: every source and account, summaries and records.
  if (!readerGrant(subject).capabilities.includes("records.read"))
    throw new HttpError(403, "forbidden");
  return json(await readBitcoinGains(env, url.searchParams));
}
