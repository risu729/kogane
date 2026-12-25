// The tools of the agent API, bound to this Worker's read model: the six
// that are always served, `kogane.purchases.explain` while the deployment
// serves card purchase recognition, and `kogane.reconstructed-state.read`
// while it serves the reconstructed state.
//
// There is exactly one implementation of each: the HTTP route, the MCP
// adapter and the human UI's shared-query route all call `callTool`, so no
// transport can hold semantics of its own and the UI cannot compute a figure
// the agent API would compute differently (AT72). The purchase explanation is
// the operator page's own query (`queryCardPurchases`), called through the
// application service that grades it for an agent.
//
// Everything below is composed from the application service and the explicit
// read repository. No route in this file names a table, an ordering, a column
// or a URL, and nothing it returns carries a credential or provider prose
// outside the `data` field of a result.
import {
  capabilitiesFor,
  commandProposalStore,
  type ContextInputs,
  d1CommandStore,
  ERROR_STATUS,
  executeQuery,
  type HoldingsProjection,
  answerPurchasesExplain,
  explain,
  financialError,
  type Grant,
  grantAllowsSource,
  openContext,
  organizedExplainReader,
  parseExplainRequest,
  parseProposalRequest,
  parsePurchasesExplainRequest,
  parseQueryRequest,
  proposeReconciliation,
  type QueryRequest,
  readReconstructedState,
  RECONSTRUCTED_STATE_REFUSALS,
  reconstructedStateError,
  unknownKeyRefs,
} from "../../../packages/application/src/index";
import {
  parseInstrumentCandidatesRequest,
  reviewInstrumentCandidates,
} from "../../../packages/application/src/query/instrument-candidates-review.ts";
import { financialQueryPaging } from "../../../packages/application/src/query/query-paging.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import {
  type BalanceProjectionReader,
  interpretationContext,
  LATEST_IDENTITY_RELEASE,
} from "../../../packages/read-model/src/index";
import { balanceProjectionReader, balanceReadConfigured, servableSnapshot } from "./balances-v2";
import { centralStoreCapabilities } from "./capabilities";
import { evidenceReader, type ContextRecords, type ObservationReader } from "./observations";
import type { OperationCall } from "../../../packages/application/src/audit/call.ts";

import { callReadTool, isReadToolName, type ReadToolName } from "./read-tools";
import { callPageReadTool, isPageReadToolName, type PageReadToolName } from "./page-read-tools";
import { catalogueTool } from "./read";

/** The tools every configured deployment serves. */
export const AGENT_TOOL_NAMES = [
  "kogane.capabilities",
  "kogane.context.open",
  "kogane.financial.query",
  "kogane.explain",
  "kogane.reconcile.propose",
  "kogane.instruments.candidates",
] as const;
/**
 * Served only while the deployment serves card purchase recognition (the
 * `cardPurchaseRecognition` capability): otherwise its path is 404 and its
 * MCP name is `unknown_tool`, as the operator route is absent.
 */
export const PURCHASES_TOOL_NAME = "kogane.purchases.explain";
/**
 * Served only while the deployment serves the reconstructed state (the
 * `reconstructedStateOnDate` capability), like its GET route: otherwise its
 * path is 404 and its MCP name is `unknown_tool`.
 */
export const RECONSTRUCTED_STATE_TOOL_NAME = "kogane.reconstructed-state.read";
export type AgentToolName =
  | (typeof AGENT_TOOL_NAMES)[number]
  | typeof PURCHASES_TOOL_NAME
  | typeof RECONSTRUCTED_STATE_TOOL_NAME
  | ReadToolName
  | PageReadToolName;

/** Largest request body any agent route reads, in bytes. */
export const MAX_REQUEST_BYTES = 65_536;

export function isAgentToolName(value: string): value is AgentToolName {
  return (
    isReadToolName(value) ||
    isPageReadToolName(value) ||
    value === PURCHASES_TOOL_NAME ||
    value === RECONSTRUCTED_STATE_TOOL_NAME ||
    (AGENT_TOOL_NAMES as readonly string[]).includes(value)
  );
}

export interface ToolResult {
  status: number;
  body: unknown;
  /** Internal classifier facts; transports expose only status and body. */
  auditOutcome?: import("../../../packages/application/src/index").AnswerOutcome;
}

interface ToolContext {
  reader: ObservationReader;
  db: D1Database;
  /** Resolves what this server can actually serve; see `src/capabilities.ts`. */
  env: Env;
  grant: Grant;
  now: string;
  /** The tool call's audit record (ADR 0064); a proposal's joins its batch. */
  audit?: OperationCall;
}

function failure(
  code: Parameters<typeof financialError>[0],
  requestId: string,
  refs: string[],
): ToolResult {
  return { status: ERROR_STATUS[code], body: financialError(code, requestId, refs) };
}

/**
 * Everything the context pins, read from the shared read model once per call,
 * **inside the grant's source scope** (SC18). `visibleSources` is the granted
 * sources the store holds; `publicationHighWater` is what "current" means for
 * this answer: the highest visible parse run of those sources, the newest
 * publication event, the number of runs excluded from financial views and a
 * digest of the dataset snapshot and eligibility policies
 * (`publicationMarks`). The last three move with an activation, a rollback,
 * an exclusion or a policy update, which change the rows a page reads without
 * recording a newer parse run (INV09, ADR 0091 amendment). `parserBuildDigest` covers the
 * builds of the newest visible parse runs of those sources, bounded by the
 * read model's page limit. For a grant over every source (`"*"`, which is
 * also the browser reader's) the window and the marks are the whole store's;
 * for a listed grant they are read for the listed sources only, so a source
 * outside the grant can neither be named in a context nor move its
 * publication or parser digests.
 */
async function contextInputs(
  context: ToolContext,
  records: ContextRecords,
): Promise<ContextInputs> {
  const grant = context.grant;
  const visibleSources = records.sources
    .map((source) => source.id)
    .filter((id) => grantAllowsSource(grant, id))
    .sort();
  const parseRuns =
    grant.scopes.sources === "*"
      ? records.parseRuns
      : await context.reader.sourceParseRuns(visibleSources);
  const marks = await context.reader.publicationMarks(
    grant.scopes.sources === "*" ? null : visibleSources,
  );
  const builds = [
    ...new Set(parseRuns.map((run) => `${run.parser_name}@${run.parser_version}`)),
  ].sort();
  return {
    now: context.now,
    publicationHighWater: `published-parse-runs@${String(parseRuns[0]?.id ?? 0)}+publication-events@${String(marks.publicationEvent)}+exclusions@${String(marks.exclusions)}+snapshot-policies@${await canonicalDigest(marks.snapshotPolicies)}`,
    parserBuildDigest: await canonicalDigest(builds),
    visibleSources,
    interpretation: interpretationContext("latest", LATEST_IDENTITY_RELEASE),
  };
}

/** `resultRef`: the hand-off id for one answer. Equal inputs give an equal ref. */
async function resultRef(value: unknown): Promise<string> {
  return `result:${await canonicalDigest(value)}`;
}

/** The tools of this file that only read: each runs as its route does, in `catalogue`. */
type AgentReadToolName = Exclude<
  AgentToolName,
  ReadToolName | PageReadToolName | "kogane.reconcile.propose"
>;

export async function callTool(
  name: AgentToolName,
  body: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  if (isReadToolName(name)) return callReadTool(name, body, context.env, context.grant);
  if (isPageReadToolName(name)) return callPageReadTool(name, body, context.env, context.grant);
  // A proposal writes: a store failure there is not a read's, and stays the
  // Worker's `500 internal_error`.
  if (name === "kogane.reconcile.propose") return proposeTool(body, context);
  // Every other tool here reads, and a store failure inside its read is its
  // route's `503 catalogue_read_failed`, answered as the tool's result.
  return catalogueTool(() => agentRead(name, body, context));
}

async function proposeTool(body: unknown, context: ToolContext): Promise<ToolResult> {
  const parsed = parseProposalRequest(body, context.grant.budget.maxProposalTargets);
  if (!parsed.ok) return failure(parsed.code, "reconcile.propose", parsed.refs);
  const records = await context.reader.contextRecords();
  const opened = await openContext(context.grant, await contextInputs(context, records));
  const outcome = await proposeReconciliation({
    grant: context.grant,
    opened,
    store: commandProposalStore(d1CommandStore(context.db), context.audit),
    request: parsed.value,
    now: context.now,
  });
  if (!outcome.ok) return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
  return { status: 200, body: outcome.receipt };
}

async function agentRead(
  name: AgentReadToolName,
  body: unknown,
  context: ToolContext,
): Promise<ToolResult> {
  switch (name) {
    case "kogane.capabilities": {
      if (body !== undefined && body !== null && Object.keys(body as object).length > 0)
        return failure("unsupported_semantics", "capabilities", ["body"]);
      return {
        status: 200,
        // The same helper /api/meta uses, so an agent and a page read one
        // description of the deployment and neither is told about a route
        // this store cannot serve. `commands` only states that the change
        // lifecycle is served: no grant here reaches approve or commit.
        body: capabilitiesFor(
          context.grant,
          await centralStoreCapabilities(context.env),
          MAX_REQUEST_BYTES,
        ),
      };
    }
    case "kogane.context.open": {
      const parsed = parseOpenBody(body);
      if (!parsed.ok) return failure(parsed.code, "context.open", parsed.refs);
      const records = await context.reader.contextRecords();
      const opened = await openContext(
        context.grant,
        await contextInputs(context, records),
        parsed.value,
      );
      return {
        status: 200,
        body: {
          schemaVersion: "kogane-context-v1",
          contextId: opened.context.contextId,
          context: opened.context,
          interpretation: opened.interpretation,
          resolvedQuery: opened.resolvedQuery,
          unresolvedInputs: opened.unresolvedInputs,
        },
      };
    }
    case "kogane.financial.query": {
      const parsed = parseQueryRequest(body);
      if (!parsed.ok) return failure(parsed.code, "financial.query", parsed.refs);
      return queryResponse(context, parsed.value);
    }
    case "kogane.explain": {
      const parsed = parseExplainRequest(body);
      if (!parsed.ok) return failure(parsed.code, "explain", parsed.refs);
      const records = await context.reader.contextRecords();
      const opened = await openContext(context.grant, await contextInputs(context, records));
      // The organization is the observation detail route's read, under the
      // context's identity mode (always `latest` here), so a served graph has
      // the adopted-claim and identity-decision levels.
      const outcome = await explain({
        grant: context.grant,
        opened,
        reader: organizedExplainReader(context.reader, d1Executor(context.db)),
        request: parsed.value,
      });
      if (!outcome.ok) return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      return { status: 200, body: outcome.graph };
    }
    case "kogane.instruments.candidates": {
      // The candidate review of the identity page, under this caller's grant:
      // the capability, the perimeter, the bounds and the page are the
      // application service's. It reads only; the commands a candidate names
      // are planned through the change lifecycle like any other plan.
      const parsed = parseInstrumentCandidatesRequest(body);
      if (!parsed.ok) return failure(parsed.code, "instruments.candidates", parsed.refs);
      const outcome = await reviewInstrumentCandidates({
        grant: context.grant,
        sql: d1Executor(context.db),
        request: parsed.value,
      });
      if (!outcome.ok) return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      return { status: 200, body: outcome.review };
    }
    case "kogane.purchases.explain": {
      // Whether the deployment serves it is the transport's question (it
      // needs the store's schema); everything else — the capability, the
      // perimeter, the bounds, the view and what a candidate may carry — is
      // the application service's.
      const parsed = parsePurchasesExplainRequest(body);
      if (!parsed.ok) return failure(parsed.code, "purchases.explain", parsed.refs);
      const outcome = await answerPurchasesExplain({
        grant: context.grant,
        sql: d1Executor(context.db),
        request: parsed.value,
      });
      if (!outcome.ok) return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      return { status: 200, body: outcome.explanation };
    }
    case "kogane.reconstructed-state.read": {
      // The GET route's own service: the request rules, the grant, the bounds
      // and the refusal codes are decided there, once for both transports.
      // The refusal keeps the route's status; its code is the first ref.
      const outcome = await readReconstructedState({
        grant: context.grant,
        sql: d1Executor(context.db),
        body: body ?? {},
        now: new Date().toISOString(),
      });
      if (!outcome.ok)
        return {
          status: RECONSTRUCTED_STATE_REFUSALS[outcome.refusal].status,
          body: reconstructedStateError(outcome.refusal, "reconstructed-state.read", outcome.refs),
        };
      return { status: 200, body: outcome.body };
    }
  }
}

/** One query, one response envelope: the result plus its hand-off references. */
export async function queryResponse(
  context: ToolContext,
  request: QueryRequest,
): Promise<ToolResult> {
  const records = await context.reader.contextRecords();
  const opened = await openContext(context.grant, await contextInputs(context, records), {
    query: request,
  });
  const outcome = await executeQuery({
    grant: context.grant,
    opened,
    request,
    reader: context.reader,
    // `holdings` reads the adopted balance projection when READ is bound, and
    // answers `unavailable` when no snapshot is sealed, rather than summing
    // the observation rows behind it. Its snapshot is the one the v2 balance
    // routes would serve: a snapshot they refuse (another READ contract, a
    // restored CORE, a changed use restriction) is `unavailable` with their
    // code, never summed.
    projection: balanceReadConfigured(context.env)
      ? holdingsProjection(balanceProjectionReader(context.env))
      : undefined,
    overview: records,
  });
  if (!outcome.ok) return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
  return {
    status: 200,
    body: {
      schemaVersion: "kogane-query-response-v1",
      contextId: outcome.result.contextId,
      resultRef: await resultRef({
        contextId: outcome.result.contextId,
        resolvedQuery: outcome.result.resolvedQuery,
        data: outcome.result.data,
      }),
      unresolvedInputs: opened.unresolvedInputs,
      result: outcome.result,
      // `next` and `paging` (ADR 0128) of a row page, beside `result` and
      // saying what its `nextCursor` says; `coverage` and `holdings` do not page.
      ...financialQueryPaging(outcome.result),
    },
  };
}

/**
 * The projection `holdings` reads: the subtotal and coverage queries of one
 * reader, and the snapshot only through `servableSnapshot`, which is read
 * when the intent asks for it, not for every query.
 */
function holdingsProjection(reader: BalanceProjectionReader): HoldingsProjection {
  return { reader, servable: async () => await servableSnapshot(reader) };
}

const OPEN_KEYS = ["query", "knowledgeCutoff", "identityRead"] as const;

function parseOpenBody(value: unknown):
  | {
      ok: true;
      value: {
        query?: QueryRequest;
        knowledgeCutoff?: string;
        identityRead?: "latest" | "as-recorded";
      };
    }
  | { ok: false; code: "unsupported_semantics" | "invalid_query"; refs: string[] } {
  if (value === undefined || value === null) return { ok: true, value: {} };
  if (typeof value !== "object" || Array.isArray(value))
    return { ok: false, code: "invalid_query", refs: [] };
  const body = value as Record<string, unknown>;
  const unknown = Object.keys(body).filter(
    (key) => !(OPEN_KEYS as readonly string[]).includes(key),
  );
  if (unknown.length > 0)
    return { ok: false, code: "unsupported_semantics", refs: unknownKeyRefs(unknown) };
  const resolved: {
    query?: QueryRequest;
    knowledgeCutoff?: string;
    identityRead?: "latest" | "as-recorded";
  } = {};
  if (body["query"] !== undefined) {
    const parsed = parseQueryRequest(body["query"]);
    if (!parsed.ok)
      return {
        ok: false,
        code: parsed.code === "unsupported_semantics" ? "unsupported_semantics" : "invalid_query",
        refs: parsed.refs,
      };
    resolved.query = parsed.value;
  }
  const cutoff = body["knowledgeCutoff"];
  if (cutoff !== undefined) {
    if (
      typeof cutoff !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u.test(cutoff)
    )
      return { ok: false, code: "invalid_query", refs: ["knowledgeCutoff"] };
    resolved.knowledgeCutoff = cutoff;
  }
  const mode = body["identityRead"];
  if (mode !== undefined) {
    // `as-recorded` needs the recorded-run join the shared query path does not
    // do yet; asking for it is refused rather than answered as `latest`.
    if (mode !== "latest")
      return { ok: false, code: "unsupported_semantics", refs: ["identityRead"] };
    resolved.identityRead = "latest";
  }
  return { ok: true, value: resolved };
}

export function toolContext(env: Env, grant: Grant, now: string): ToolContext {
  return { reader: evidenceReader(env.DB), db: env.DB, env, grant, now };
}
