import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import { evidenceReader, type FilterOptionsKind, type ObservationKind } from "./observations";
import { decimalRows } from "../../../packages/application/src/query/normalized-decimals.ts";
import { describeActivities } from "../../../packages/application/src/query/activity-presentation.ts";
import { organizedFilterOptions } from "../../../packages/application/src/query/organized-filter-options.ts";
import { presentLatestBalances, describeBalanceRows } from "./balance-presentation";
import { HttpError, json } from "./http";
import { centralStoreCapabilities } from "./capabilities";
import { raw } from "./read";
import {
  organizeRows,
  observationOrganizations,
  organizationContext,
  organizationKey,
} from "../../../packages/application/src/query/observation-organization.ts";
import type { ApiMetadata } from "../../../packages/observation-shared/src/api-contract";
import {
  allowedQueryParameters,
  LIST_PATH_CAPABILITY,
  capabilityGrants,
  isListPath,
  validMeasureView,
  withBalancesV2,
} from "../../../packages/observation-shared/src/api-schema";
import {
  balanceHistoryPage,
  cashPerAccountPage,
  latestBalancePage,
  balanceReadConfigured,
  legacyLatestFromProjection,
  V2_CASH_PATH,
  V2_HISTORY_PATH,
  V2_LATEST_PATH,
} from "./balances-v2";
import { DEFAULT_IDENTITY_READ_MODE } from "../../../packages/read-model/src/index";
import { identityReadMode } from "./identity-read";
import {
  BalanceListSummaryLimitError,
  balanceListSummary,
  readDetail,
} from "../../../packages/application/src/query/read-detail.ts";
import {
  OverviewSummaryLimitError,
  overviewSummary,
} from "../../../packages/application/src/query/overview-detail.ts";
import type {
  BalanceListPage,
  OverviewPage,
} from "../../../packages/observation-shared/src/api-contract";

/** Validated request scope. Each route passes only the keys its reader query accepts. */
interface RequestScope {
  source?: string;
  account?: string;
  offset: number;
  from?: string;
  to?: string;
  q?: string;
  instrument?: string;
  metric?: string;
  measureView?: "balances" | "summaries";
}

export function boundedCollections(value: Record<string, unknown>, offset?: number): Response {
  return json(boundedPage(value, offset));
}

/** The body `boundedCollections` answers: each collection cut to 500 rows, with its coverage. */
function boundedPage(value: Record<string, unknown>, offset?: number): Record<string, unknown> {
  let truncated = false;
  const bounded = Object.fromEntries(
    Object.entries(value).map(([key, rows]) => {
      if (!Array.isArray(rows)) return [key, rows];
      if (rows.length > 500) truncated = true;
      return [key, rows.slice(0, 500)];
    }),
  );
  return {
    ...bounded,
    coverage: {
      limit: 500,
      truncated,
      ...(offset === undefined ? {} : { nextOffset: truncated ? offset + 500 : null }),
    },
  };
}

/**
 * The largest `offset` (and the balances list's `latestOffset`) the observation
 * lists take; above it is `invalid_offset`.
 */
export const OBSERVATION_LIST_MAX_OFFSET = 1_000_000;

const OBSERVATION_PATH =
  /^\/api\/(meta|overview|transactions|balances|positions|artifacts|observations|raw|filter-options|v2\/balances\/(latest|history|cash))(\/|$)/;

/** A route request: its path and query, which is all the observation readers read. */
export interface RouteRequest {
  pathname: string;
  searchParams: URLSearchParams;
}

/** What an observation route answers: a JSON body, or one raw object to stream. */
type ObservationAnswer = { body: unknown } | { raw: RawDownload };
type RawDownload = NonNullable<
  Awaited<ReturnType<ReturnType<typeof evidenceReader>["getRawDownload"]>>
>;

// Called only after the existing Access JWT gate and read-only method check.
export async function observationApi(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response | null> {
  if (!OBSERVATION_PATH.test(url.pathname)) return null;
  const answer = await readObservationRoute(env, url);
  return "raw" in answer
    ? raw(env.EVIDENCE, answer.raw, request.method === "HEAD")
    : json(answer.body);
}

/**
 * One observation route's answer for this path and query: the reader both
 * `GET /api/<route>` and the MCP page reads call (ADR 0081), so the page and
 * an agent get one answer and one set of refusal codes (`HttpError`s).
 */
export async function readObservationRoute(
  env: Env,
  url: RouteRequest,
): Promise<ObservationAnswer> {
  const path = url.pathname;
  if (!OBSERVATION_PATH.test(path)) throw new HttpError(404, "not_found");
  // Accepted parameters come from the shared schema, so a server and a client
  // cannot drift apart. The v2 balance routes are the one place where a
  // deployment-resolved capability also decides whether a path exists and
  // which parameters it accepts, so the capabilities are resolved once here
  // and the same object answers the path check, the parameter check and
  // /api/meta.
  const capabilities = await centralStoreCapabilities(env);
  // U11: with the READ database as the store, the v2 balance paths exist as
  // soon as this deployment reads one, so "the read model is being rebuilt"
  // answers 503 with a code instead of a 404 that reads like "this deployment
  // has no such route" (05 §7, G3-01). `/api/meta` still reports the capability
  // as false until a snapshot is actually published: the route existing and
  // the route being able to answer are different statements.
  const routing = balanceReadConfigured(env)
    ? withBalancesV2(capabilities, true, "read-d1")
    : capabilities;
  if (
    isListPath(path) &&
    LIST_PATH_CAPABILITY[path] &&
    !capabilityGrants(LIST_PATH_CAPABILITY[path], routing)
  )
    throw new HttpError(404, "not_found");
  const allowed = allowedQueryParameters(path, routing);
  for (const key of url.searchParams.keys()) {
    const value = url.searchParams.get(key)!;
    if (
      !allowed.includes(key) ||
      url.searchParams.getAll(key).length !== 1 ||
      !value ||
      value.length > 512 ||
      /[\u0000-\u001f]/.test(value)
    )
      throw new HttpError(400, "invalid_query");
  }
  const offsetText = url.searchParams.get("offset") ?? "0";
  const measureView = url.searchParams.get("view");
  if (measureView !== null && !validMeasureView(measureView, capabilities))
    throw new HttpError(400, "invalid_query");
  const identityRead = identityReadMode(url);
  const offset = Number(offsetText);
  if (
    !/^(0|[1-9]\d*)$/.test(offsetText) ||
    !Number.isSafeInteger(offset) ||
    offset > OBSERVATION_LIST_MAX_OFFSET
  )
    throw new HttpError(400, "invalid_offset");
  const filter: RequestScope = {
    source: url.searchParams.get("source") ?? undefined,
    account: url.searchParams.get("account") ?? undefined,
    offset,
    from: url.searchParams.get("from") ?? undefined,
    to: url.searchParams.get("to") ?? undefined,
    q: url.searchParams.get("q")?.trim() || undefined,
    instrument: url.searchParams.get("instrument") ?? undefined,
    metric: url.searchParams.get("metric") ?? undefined,
    measureView: measureView ?? undefined,
  };
  for (const date of [filter.from, filter.to]) {
    if (
      date &&
      (!/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date)
    )
      throw new HttpError(400, "invalid_date");
  }
  if (filter.from && filter.to && filter.from > filter.to)
    throw new HttpError(400, "invalid_date_range");
  const reader = evidenceReader(env.DB);
  if (path === "/api/filter-options") {
    const kind = url.searchParams.get("kind");
    if (!kind || !["transactions", "balances", "positions", "artifacts"].includes(kind))
      throw new HttpError(400, "invalid_query");
    if (measureView && kind !== "balances") throw new HttpError(400, "invalid_query");
    return {
      body: await organizedFilterOptions(
        d1Executor(env.DB),
        kind,
        await reader.filterOptions({
          kind: kind as FilterOptionsKind,
          measureView: filter.measureView,
        }),
      ),
    };
  }
  if (path === "/api/meta") {
    return {
      body: {
        apiVersion: 1,
        parsingHealth: await reader.parsingHealth(),
        globalPassEmptyMonths: await reader.globalPassEmptyMonths(),
        source: { kind: "central-store", classification: "financial" },
        // What this server can actually serve, not what the contract defaults
        // to: the object resolved above, which the agent API reads through the
        // same helper (src/capabilities.ts).
        capabilities,
      } satisfies ApiMetadata,
    };
  }
  if (path === V2_LATEST_PATH) return { body: await latestBalancePage(env, url, identityRead) };
  if (path === V2_HISTORY_PATH) return { body: await balanceHistoryPage(env, url, identityRead) };
  if (path === V2_CASH_PATH) return { body: await cashPerAccountPage(env, url, identityRead) };
  if (path === "/api/overview") {
    // `summary` (the default) or `full` (ADR 0123, amendment 2026-11-19): the
    // summary is the full page, shaped by the one function the tool shares.
    const detail = readDetail(url.searchParams.get("detail"));
    if (detail === null) throw new HttpError(400, "invalid_detail");
    const page = boundedPage({ ...(await reader.overview()) }) as unknown as OverviewPage;
    if (detail === "full") return { body: page };
    try {
      return { body: overviewSummary(page) };
    } catch (error) {
      // Its status lines alone pass the byte budget (amendment 2026-11-20):
      // refused, never answered past it or with a status line cut.
      if (error instanceof OverviewSummaryLimitError)
        throw new HttpError(413, "result_limit_exceeded", [], { retryWith: { detail: "full" } });
      throw error;
    }
  }
  if (path === "/api/transactions") {
    const transactions = await organizeRows(
      d1Executor(env.DB),
      "transaction",
      await decimalRows(
        d1Executor(env.DB),
        "transaction",
        await describeActivities(
          d1Executor(env.DB),
          await reader.listTransactions({
            source: filter.source,
            account: filter.account,
            from: filter.from,
            to: filter.to,
            q: filter.q,
            offset,
          }),
        ),
      ),
      identityRead,
    );
    return {
      body: boundedPage(
        {
          transactions,
          interpretationContext: organizationContext(
            identityRead,
            transactions.slice(0, 500).map((row) => row.organization),
          ),
        },
        offset,
      ),
    };
  }
  if (path === "/api/balances") {
    // `summary` (the default) or `full` (ADR 0123, amendment 2026-11-20): the
    // summary is the full answer, shaped by the one function the tool shares.
    const detail = readDetail(url.searchParams.get("detail"));
    if (detail === null) throw new HttpError(400, "invalid_detail");
    const value = url.searchParams.get("latestOffset") ?? "0";
    const latestOffset = Number(value);
    if (
      !/^(0|[1-9]\d*)$/.test(value) ||
      !Number.isSafeInteger(latestOffset) ||
      latestOffset > OBSERVATION_LIST_MAX_OFFSET
    )
      throw new HttpError(400, "invalid_offset");
    // When READ is bound, the same list comes from the sealed snapshot:
    // identical rows, order and interpretation, but grouped once at build
    // time instead of on every request. Without a snapshot the compat
    // adapter declines and this route stays on the path it has today.
    const compat = balanceReadConfigured(env)
      ? await legacyLatestFromProjection(
          env,
          {
            ...(filter.source === undefined ? {} : { source: filter.source }),
            ...(filter.account === undefined ? {} : { account: filter.account }),
            ...(filter.instrument === undefined ? {} : { instrument: filter.instrument }),
            ...(filter.metric === undefined ? {} : { metric: filter.metric }),
            ...(filter.measureView === undefined ? {} : { measureView: filter.measureView }),
          },
          latestOffset,
          identityRead,
        )
      : null;
    // Grouping needs the complete bounded candidate set before paging; the
    // reader refuses more than 5,000 candidates rather than grouping a page.
    const candidates = compat
      ? []
      : await reader.listLatestBalances({
          source: filter.source,
          account: filter.account,
          instrument: filter.instrument,
          measureView: filter.measureView,
          offset: 0,
          limit: 5001,
        });
    // Source/account/unit boundaries can be applied before grouping because
    // duplicates must agree on all three. A metric can describe either witness.
    const projected =
      compat ??
      presentLatestBalances(
        await organizeRows(d1Executor(env.DB), "balance", candidates, identityRead),
        filter.metric,
      );
    const latest = compat ?? projected.slice(latestOffset, latestOffset + 501);
    const history = await reader.listBalanceHistory({
      source: filter.source,
      account: filter.account,
      instrument: filter.instrument,
      metric: filter.metric,
      measureView: filter.measureView,
      offset,
    });
    const organizedHistory = await organizeRows(
      d1Executor(env.DB),
      "balance",
      history.slice(0, 500),
      identityRead,
    );
    const full: BalanceListPage = {
      latest: await decimalRows(d1Executor(env.DB), "balance", latest.slice(0, 500)),
      history: await decimalRows(
        d1Executor(env.DB),
        "balance",
        describeBalanceRows(organizedHistory),
      ),
      interpretationContext: organizationContext(identityRead, [
        ...latest.slice(0, 500).map((row) => row.organization),
        ...organizedHistory.map((row) => row.organization),
      ]),
      coverage: {
        limit: 500,
        truncated: latest.length > 500 || history.length > 500,
        nextOffset: history.length > 500 ? offset + 500 : null,
        latestNextOffset: latest.length > 500 ? latestOffset + 500 : null,
      },
    };
    if (detail === "full") return { body: full };
    try {
      return { body: balanceListSummary(full, { offset, latestOffset }) };
    } catch (error) {
      // Its first line alone passes the byte budget: refused, never answered
      // past it or with the line cut; `full` answers the same window.
      if (error instanceof BalanceListSummaryLimitError)
        throw new HttpError(413, "result_limit_exceeded", [], { retryWith: { detail: "full" } });
      throw error;
    }
  }
  if (path === "/api/positions") {
    const entries = await reader.listPositions({
      source: filter.source,
      account: filter.account,
      offset,
    });
    const normalizedPositions = await decimalRows(
      d1Executor(env.DB),
      "position",
      entries.map((entry) => entry.position),
    );
    const normalizedValuations = new Map(
      (
        await decimalRows(
          d1Executor(env.DB),
          "valuation",
          entries.flatMap((entry) => entry.valuations),
        )
      ).map((row) => [row.id, row.normalized]),
    );
    const organizations = await observationOrganizations(
      d1Executor(env.DB),
      entries.flatMap((entry) => [
        { kind: "position" as const, id: entry.position.id },
        ...entry.valuations.map(({ id }) => ({ kind: "valuation" as const, id })),
      ]),
      identityRead,
    );
    return {
      body: boundedPage(
        {
          positions: entries.map((entry, index) => ({
            position: {
              ...entry.position,
              normalized: normalizedPositions[index]!.normalized,
              organization: organizations.get(
                organizationKey({ kind: "position", id: entry.position.id }),
              )!,
            },
            valuations: entry.valuations.map((row) => ({
              ...row,
              normalized: normalizedValuations.get(row.id)!,
              organization: organizations.get(organizationKey({ kind: "valuation", id: row.id }))!,
            })),
          })),
          // The rows the page returns, as on the transaction and balance
          // lists: the reader's row past the page (its truncation probe) is
          // cut by `boundedPage` and names no release here.
          interpretationContext: organizationContext(
            identityRead,
            entries
              .slice(0, 500)
              .flatMap((entry) => [
                organizations.get(organizationKey({ kind: "position", id: entry.position.id })),
                ...entry.valuations.map(({ id }) =>
                  organizations.get(organizationKey({ kind: "valuation", id })),
                ),
              ]),
          ),
        },
        offset,
      ),
    };
  }
  if (path === "/api/artifacts") {
    const cursor = url.searchParams.get("cursor");
    const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
    if ((cursor !== null && !/^[1-9]\d*$/.test(cursor)) || !Number.isSafeInteger(before))
      throw new HttpError(400, "invalid_cursor");
    const rows = await reader.listArtifacts({ before, source: filter.source });
    return {
      body: {
        artifacts: rows.slice(0, 500),
        coverage: {
          limit: 500,
          truncated: rows.length > 500 || cursor !== null,
          nextCursor: rows.length > 500 ? String(rows[499].id) : null,
        },
      },
    };
  }
  const artifact = /^\/api\/artifacts\/([1-9]\d*)$/.exec(path);
  const observation =
    /^\/api\/observations\/(transaction|balance|position|valuation)\/([1-9]\d*)$/.exec(path);
  if (artifact || observation) {
    const id = Number(artifact ? artifact[1] : observation![2]);
    if (!Number.isSafeInteger(id)) throw new HttpError(400, "invalid_identifier");
    const result = artifact
      ? await reader.getArtifact(id)
      : await reader.getObservation({ kind: observation![1] as ObservationKind, id });
    if (!result) throw new HttpError(404, "not_found");
    if (observation) {
      // Detail routes accept no parameters, so they always read `latest`.
      const ref = { kind: observation[1] as ObservationKind, id };
      const organizations = await observationOrganizations(d1Executor(env.DB), [ref]);
      const [decimal] = await decimalRows(d1Executor(env.DB), ref.kind, [{ id }]);
      return {
        body: {
          ...result,
          normalized: decimal!.normalized,
          organization: organizations.get(organizationKey(ref))!,
          interpretationContext: organizationContext(
            DEFAULT_IDENTITY_READ_MODE,
            organizations.values(),
          ),
        },
      };
    }
    return { body: result };
  }
  const hash = /^\/api\/raw\/([a-f0-9]{64})$/.exec(path);
  if (hash) {
    // A hash is downloadable only when reachable through the sealed read view.
    // The reader re-checks that for this one hash, independent of list limits.
    const row = await reader.getRawDownload({ sha256: hash[1] });
    if (!row) throw new HttpError(404, "not_found");
    return { raw: row };
  }
  throw new HttpError(404, "not_found");
}
