// `GET /api/v2/holding-gains?view=latest` and `?view=history&code=…`: what
// SBI証券 states for each stock it holds, now or day by day (issue #557;
// docs/calculation-and-reports.md, "Gains over time"). Read-only, GET-only,
// under the reader authority every signed-in subject already has over the other
// GET routes; `kogane.holding-gains.read` answers the same reader (ADR 0081).
//
// Nothing is estimated: the cost is the stated value minus the stated gain, and
// a holding that does not state one of them has no cost. The gain of a US stock
// is split at the rate its own two values imply, never at another source's.
import { isOneOf } from "../../../packages/domain/src/guards.ts";
import {
  decimalFromString,
  decimalToString,
  divideDecimals,
  isZeroDecimal,
  multiplyDecimals,
  subtractDecimals,
  type ExactDecimal,
} from "../../../packages/domain/src/values.ts";
import {
  HOLDING_CODE,
  HOLDING_GAINS_PATH,
  HOLDING_GAINS_VIEWS,
  type HoldingAmounts,
  type HoldingGain,
} from "../../../packages/observation-shared/src/holding-gains-contract.ts";
import { offsetPagedFields } from "../../../packages/observation-shared/src/paging-contract.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import {
  HOLDING_GAINS_PAGE,
  HOLDING_LISTS,
  readHoldingRows,
  type HoldingGainRow,
} from "../../../packages/read-model/src/holding-gains.ts";
import { readerGrant } from "./agent-api";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";

export { HOLDING_GAINS_PATH };

/** The deepest offset a page reaches. */
export const HOLDING_GAINS_MAX_OFFSET = 10_000;

function parse(params: URLSearchParams) {
  for (const [key, value] of params)
    if (!["view", "code", "offset"].includes(key) || params.getAll(key).length !== 1 || !value)
      throw new HttpError(400, "invalid_query");
  const view = params.get("view");
  const code = params.get("code");
  if (
    !isOneOf(HOLDING_GAINS_VIEWS)(view) ||
    (view === "history") !== (code !== null) ||
    (code !== null && !HOLDING_CODE.test(code))
  )
    throw new HttpError(400, "invalid_query");
  const offsetText = params.get("offset") ?? "0";
  const offset = Number(offsetText);
  if (!/^(0|[1-9]\d{0,5})$/u.test(offsetText) || offset > HOLDING_GAINS_MAX_OFFSET)
    throw new HttpError(400, "invalid_offset");
  return { view, code, offset };
}

const decimal = (value: string | null): ExactDecimal | null => {
  const read = value === null ? null : decimalFromString(value);
  return read?.ok ? read.value : null;
};
/** A price the list writes as text beside the amounts, grouped or not. */
const price = (value: string | null): string | null => value?.replaceAll(",", "") ?? null;
const text = (value: ExactDecimal | null): string | null =>
  value === null ? null : decimalToString(value);

function amounts(
  unitCost: string | null,
  value: string | null,
  gain: string | null,
): HoldingAmounts {
  const [stated, gained] = [decimal(value), decimal(gain)];
  return {
    unitCost: text(decimal(unitCost)),
    cost: stated === null || gained === null ? null : text(subtractDecimals(stated, gained)),
    value: text(stated),
    gain: text(gained),
  };
}

/**
 * How much of the yen gain is the stock's price and how much the exchange rate:
 * the gain in the stock's own currency at the rate of the capture (`value` over
 * `own.value`), to the yen, and the rest.
 */
function gainParts(yen: HoldingAmounts, own: HoldingAmounts | null): HoldingGain["gainParts"] {
  const [gain, value] = [decimal(yen.gain), decimal(yen.value)];
  const [ownGain, ownValue] = [decimal(own?.gain ?? null), decimal(own?.value ?? null)];
  if (gain === null || value === null || ownGain === null || ownValue === null) return null;
  // A stock worth nothing implies no rate.
  if (isZeroDecimal(value)) return null;
  const price = divideDecimals(multiplyDecimals(ownGain, value), ownValue, {
    scale: 0,
    mode: "half-up",
  });
  return price.ok
    ? {
        price: decimalToString(price.value),
        exchange: decimalToString(subtractDecimals(gain, price.value)),
      }
    : null;
}

function item(row: HoldingGainRow): HoldingGain {
  const foreign = row.parser_name === HOLDING_LISTS.foreign;
  const yen = amounts(price(row.unit_cost), row.value, row.gain);
  const own =
    foreign && /^[A-Z]{3}$/u.test(row.currency ?? "")
      ? {
          currency: row.currency!,
          ...amounts(price(row.own_unit_cost), row.own_value, row.own_gain),
        }
      : null;
  return {
    date: row.day,
    capturedAt: row.captured_at,
    ref: `position:${row.id}`,
    list: foreign ? "foreign" : "domestic",
    code: row.code,
    name: row.name || null,
    account: typeof row.account === "string" && row.account !== "" ? row.account : null,
    sourceAccount: row.source_account,
    market: row.market || null,
    quantity: text(decimal(row.quantity)),
    ...yen,
    own,
    gainParts: gainParts(yen, own),
  };
}

/** The answer of the route and of `kogane.holding-gains.read`; refusals are `HttpError`s. */
export async function readHoldingGains(
  env: Env,
  params: URLSearchParams,
): Promise<Record<string, unknown>> {
  const { view, code, offset } = parse(params);
  const { captures, rows } = await readHoldingRows(d1Executor(env.DB), code, offset);
  const captured = (parser: string) =>
    captures.find((capture) => capture.parser_name === parser)?.captured_at ?? null;
  const items = rows.slice(0, HOLDING_GAINS_PAGE).map(item);
  return {
    apiVersion: 2,
    source: "sbi-securities",
    view,
    code,
    captures: {
      domestic: captured(HOLDING_LISTS.domestic),
      foreign: captured(HOLDING_LISTS.foreign),
    },
    items,
    ...offsetPagedFields({
      offset,
      limit: HOLDING_GAINS_PAGE,
      returned: items.length,
      hasMore: rows.length > HOLDING_GAINS_PAGE,
    }),
  };
}

export async function holdingGainsApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== HOLDING_GAINS_PATH) return null;
  assertMethod(request, READ_METHODS);
  // The reader authority: every source and account, summaries and records.
  if (!readerGrant(subject).capabilities.includes("records.read"))
    throw new HttpError(403, "forbidden");
  return json(await readHoldingGains(env, url.searchParams));
}
