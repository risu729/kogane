// `GET /api/v2/asset-value?date=YYYY-MM-DD[&detail=summary|full]`: the yen value
// of what the direct sources listed on a date (`queryPortfolioValue`, ADR 0056
// amendment "Asset value on a date"; docs/calculation-and-reports.md §2).
// Read-only, GET-only, under the reader authority every signed-in subject
// already has over the other GET routes, and absent where the store lacks the
// views the dated state joins. `kogane.asset-value.read` answers the same
// reader (ADR 0081). The total is partial by definition and every item without
// a value says why.
import { summarizeAssetValue } from "../../../packages/application/src/query/asset-value-summary.ts";
import {
  PortfolioValueError,
  queryPortfolioValue,
  type PortfolioValueRefusal,
} from "../../../packages/application/src/query/portfolio-value.ts";
import {
  ASSET_VALUE_PATH,
  assetValueQueryRefusal,
} from "../../../packages/observation-shared/src/asset-value-contract.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import { readerGrant } from "./agent-api";
import { assertMethod, HttpError, json, READ_METHODS } from "./http";
import { reportedStateAvailable } from "./reported-state-api";

export { ASSET_VALUE_PATH };

const REFUSALS: Record<PortfolioValueRefusal, { status: number; code: string }> = {
  invalid_request: { status: 400, code: "invalid_query" },
  date_in_future: { status: 400, code: "date_in_future" },
  // More items than the bound are refused, never cut into a smaller total.
  result_limit_exceeded: { status: 413, code: "result_limit_exceeded" },
};

/** Today's civil date in Asia/Tokyo: a later date has no reported state yet. */
function tokyoToday(now: number): string {
  return new Date(now + 9 * 3_600_000).toISOString().slice(0, 10);
}

export async function assetValueApi(
  request: Request,
  env: Env,
  url: URL,
  subject: string,
): Promise<Response | null> {
  if (url.pathname !== ASSET_VALUE_PATH) return null;
  assertMethod(request, READ_METHODS);
  if (!(await reportedStateAvailable(env))) throw new HttpError(404, "not_found");
  // The reader authority: every source and account, summaries and records.
  if (!readerGrant(subject).capabilities.includes("summary.read"))
    throw new HttpError(403, "forbidden");
  return json(await readAssetValue(env, url.searchParams));
}

/** The answer of the route and of `kogane.asset-value.read`; refusals are `HttpError`s. */
export async function readAssetValue(
  env: Env,
  params: URLSearchParams,
): Promise<Record<string, unknown>> {
  const refusal = assetValueQueryRefusal(params);
  if (refusal !== null) throw new HttpError(400, refusal);
  let answer;
  try {
    answer = await queryPortfolioValue(d1Executor(env.DB), {
      date: params.get("date")!,
      today: tokyoToday(Date.now()),
    });
  } catch (error) {
    if (error instanceof PortfolioValueError) {
      const { status, code } = REFUSALS[error.code];
      throw new HttpError(status, code);
    }
    throw error;
  }
  return params.get("detail") === "full"
    ? { apiVersion: 2, ...answer }
    : { apiVersion: 2, ...summarizeAssetValue(answer) };
}
