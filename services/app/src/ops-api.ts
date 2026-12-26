// The operations API (`/api/ops/v1`, unified plan 02 §4-5, U06).
//
// One Hono sub-app mounted inside the existing `fetch` handler, after the
// Access check and before the Worker's GET-only boundary, so its five POST
// paths are the third — and last — explicitly enumerated non-GET surface of
// this Worker. Everything outside them still answers 405. Its two GET paths
// read one operation and list them all, whichever principal requested them
// (ADR 0086; reads are whole-store, owner 2026-11-08 04:21 UTC).
//
// What this module is allowed to be: a transport. It parses a bounded JSON
// body with a closed Zod schema, hands the validated request to the
// application service in `@kogane/application`, and turns the result into a
// status and a safe code. It holds no SQL, no idempotency rule, no source
// registry and no policy of its own — the MCP tools of the same names call the
// same services with the same schemas, which is what makes the two transports
// produce one operation record (G3-05).
//
// Three properties this file is responsible for:
//
//   * every schema is a *strict* object (zod v4 `z.object` silently strips
//     unknown keys; `strictObject` refuses them) and no field is coerced, so
//     an unknown key is a refusal rather than a quietly different request;
//   * no field is a URL, a host, a bucket key, a table name, an ordering or
//     SQL. A source is a declared source id, a release is a registered release
//     id, a run is a bounded run identifier (G3-13);
//   * an error carries a code and, at most, the identifiers the caller already
//     sent us back as a ref. A rejected value is never echoed (G3-08).
import { Hono } from "hono";
import { z } from "zod";
import {
  type AcceptedOperation,
  type CollectionRequest,
  type CommandResult,
  d1CommandStore,
  type ImportRequest,
  listOperations,
  OPERATION_KINDS,
  OPERATION_LIST_DEFAULT_LIMIT,
  OPERATION_LIST_MAX_LIMIT,
  OPERATION_STATUSES,
  type OperationContext,
  type OperationListQuery,
  principalCan,
  type ProjectionRequest,
  readOperation,
  type ReplayRequest,
  requestCollection,
  requestImport,
  requestProjectionRebuild,
  requestReplay,
  requestSessionRefresh,
  sessionRefreshPolicy,
  type SessionRefreshRequest,
  statusForCommandError,
  type AnswerOutcome,
  type OperationCall,
  type OperationName,
} from "../../../packages/application/src/index";
import { RUN_ID as TERMINAL_RUN_ID } from "../../../packages/collection/src/keys";
import { d1Executor, type SqlExecutor } from "../../../packages/read-model/src/index";
import { auditContext, auditedRoute } from "./audit";
import { principalFor } from "./grants";
import {
  assertOwnOrigin,
  boundedText,
  HttpError,
  json,
  MethodNotAllowed,
  READ_METHODS,
  WRITE_METHODS,
} from "./http";

export const OPS_PREFIX = "/api/ops/v1";
/** Largest request body any operations route reads, in bytes. */
export const OPS_BODY_LIMIT = 16 * 1024;

/**
 * The deployment flag. Off unless the variable is exactly "true"; absent,
 * empty or anything else is off (D13). Typed on the variable rather than on
 * `Env`, because the generated `Env` narrows a var declared in wrangler.jsonc
 * to its configured literal.
 */
export function opsApiEnabled(env: { OPS_API_ENABLED?: string }): boolean {
  return env.OPS_API_ENABLED === "true";
}

export function isOpsPath(path: string): boolean {
  return path === OPS_PREFIX || path.startsWith(`${OPS_PREFIX}/`);
}

/** The first path segments this prefix serves: the six routes, health and schedules. */
const OPS_ROUTE_HEADS: readonly string[] = [
  "collections",
  "imports",
  "replays",
  "projections",
  "sessions",
  "operations",
  "health",
  "schedules",
];

/**
 * Route label for the request log: a closed code. Neither identifiers nor any
 * other path text the caller sent reach it; an unserved segment is `unknown`.
 */
export function classifyOpsPath(path: string): string | null {
  if (!isOpsPath(path)) return null;
  const rest = path.slice(OPS_PREFIX.length).replace(/^\//u, "");
  const head = rest.split("/")[0] ?? "";
  return `ops_${OPS_ROUTE_HEADS.includes(head) ? head : "unknown"}`;
}

// ── request schemas ─────────────────────────────────────────────────────

/** A declared source id, in the shape the registry itself constrains ids to. */
const SOURCE = z.string().regex(/^[a-z0-9-]{1,100}$/u);
/** A date-only bound. Never coerced to a timestamp: a day is not an instant. */
const DATE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  });
/**
 * The caller's retry key. Absent means "this exact payload, once": the service
 * then keys the operation on the payload digest, so an identical re-send is
 * the same operation rather than a second collection (G3-06, G3-14).
 */
const IDEMPOTENCY_KEY = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u)
  .optional();
/**
 * A run as the terminal contract names it: one path segment, never a key.
 * The grammar is the bucket key's own (`RUN_ID` in `packages/collection`), not
 * a copy of it: an import names the run whose terminal is
 * `runs/<source>/<runId>/terminal.json`, so a run id that key refuses could
 * never register and is refused here, at acceptance, rather than answered 202.
 */
const RUN_ID = z.string().regex(TERMINAL_RUN_ID);
/** A registered parser release id (0028), never a version string a caller invents. */
const PARSER_RELEASE = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/u);

export const collectionSchema = z.strictObject({
  source: SOURCE,
  /** The schedule job of one account; a source with several refuses a request without it. */
  job: SOURCE.optional(),
  requestedScope: z.strictObject({ from: DATE, to: DATE }),
  idempotencyKey: IDEMPOTENCY_KEY,
});
export const importSchema = z.strictObject({
  source: SOURCE,
  runId: RUN_ID,
  idempotencyKey: IDEMPOTENCY_KEY,
});
export const replaySchema = z.strictObject({
  scope: z.strictObject({
    source: SOURCE,
    from: DATE.nullable(),
    to: DATE.nullable(),
  }),
  parserRelease: PARSER_RELEASE,
  idempotencyKey: IDEMPOTENCY_KEY,
});
export const projectionSchema = z.strictObject({
  // Why a rebuild was asked for. Bounded, single-line, no control characters
  // (Unicode category Cc, spelled as ranges: the published JSON Schema
  // `pattern` must not use `\p{…}`, which ChatGPT's validator refuses);
  // it is stored with the request and never interpolated anywhere.
  reason: z
    .string()
    .min(1)
    .max(500)
    .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/u),
  idempotencyKey: IDEMPOTENCY_KEY,
});
export const sessionRefreshSchema = z.strictObject({
  source: SOURCE,
  idempotencyKey: IDEMPOTENCY_KEY,
});
/** The body of the refresh route; its source comes from the path, not the body. */
export const sessionRefreshBodySchema = z.strictObject({ idempotencyKey: IDEMPOTENCY_KEY });
export const operationIdSchema = z.strictObject({
  operationId: z.string().regex(/^op_[0-9a-f]{64}$/u),
});

/**
 * The list's query (ADR 0086), one schema for both transports: the MCP tool
 * `kogane.ops.operation.list` validates its arguments with it, and the list
 * route validates its query string with it after reading each key once.
 */
export const operationListSchema = z.strictObject({
  kind: z.enum(OPERATION_KINDS).optional(),
  status: z.enum(OPERATION_STATUSES).optional(),
  cursor: operationIdSchema.shape.operationId.optional(),
  limit: z.number().int().min(1).max(OPERATION_LIST_MAX_LIMIT).optional(),
});
type OperationListInput = z.infer<typeof operationListSchema>;

/** The service's query for a validated list input; absent keys take their defaults. */
export function operationListQuery(input: OperationListInput): OperationListQuery {
  return {
    kind: input.kind ?? null,
    status: input.status ?? null,
    cursor: input.cursor ?? null,
    limit: input.limit ?? OPERATION_LIST_DEFAULT_LIMIT,
  };
}

/** The keys the list route reads from its query string; each at most once. */
const LIST_QUERY_KEYS = ["kind", "status", "cursor", "limit"] as const;
/** A limit as the query string spells it: no sign, no leading zero, no fraction. */
const LIST_LIMIT = /^[1-9][0-9]?$/u;

/**
 * The list route's query string (ADR 0086). Every key is closed and appears at
 * most once; a value outside its closed list is refused. A refusal is
 * `invalid_query` naming the offending key, never the value — and an unknown
 * key is refused without a ref, because its name is the caller's text.
 */
function parseListQuery(params: URLSearchParams): OperationListQuery {
  const keys = [...params.keys()];
  if (keys.some((key) => !(LIST_QUERY_KEYS as readonly string[]).includes(key)))
    throw new HttpError(400, "invalid_query");
  const candidate: Record<string, string | number> = {};
  for (const key of LIST_QUERY_KEYS) {
    const values = params.getAll(key);
    if (values.length === 0) continue;
    if (values.length > 1) throw new HttpError(400, "invalid_query", [key]);
    const value = values[0]!;
    if (key === "limit" && !LIST_LIMIT.test(value))
      throw new HttpError(400, "invalid_query", [key]);
    candidate[key] = key === "limit" ? Number(value) : value;
  }
  const outcome = operationListSchema.safeParse(candidate);
  if (outcome.success) return operationListQuery(outcome.data);
  // Every key is known here, so the first failing key is a closed name.
  const key = outcome.error.issues[0]?.path[0];
  throw new HttpError(400, "invalid_query", typeof key === "string" ? [key] : []);
}

/** A window has to be a window: `to` before `from` is not a narrow request. */
function orderedWindow(from: string | null, to: string | null): boolean {
  return from === null || to === null || from <= to;
}

// ── parsing ─────────────────────────────────────────────────────────────

/**
 * Validation failures carry the *paths* of the offending fields and nothing
 * else: a bad value is never reflected back into an error, a log or a queue
 * (G3-08). Zod's own messages are not returned for the same reason.
 */
export function parseRequest<T>(schema: z.ZodType<T>, value: unknown): T {
  const outcome = schema.safeParse(value);
  if (outcome.success) return outcome.data;
  const refs = [
    ...new Set(
      outcome.error.issues.map((issue) =>
        issue.path.length === 0 ? "(body)" : issue.path.join("."),
      ),
    ),
  ].slice(0, 10);
  throw new HttpError(400, "invalid_request", refs);
}

async function boundedBody(request: Request): Promise<unknown> {
  const text = await boundedText(request, OPS_BODY_LIMIT);
  if (text.trim() === "") return {};
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value))
      throw new HttpError(400, "invalid_request");
    return value;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid_request");
  }
}

// ── the services, as one call site per operation ────────────────────────

/** Everything a route or a tool needs; built once per request from the Env. */
export interface OpsContext extends OperationContext {
  nowMs: number;
  policy: ReturnType<typeof sessionRefreshPolicy>;
}

/**
 * Builds the context for a verified subject. The principal is graded by the
 * change lifecycle's own resolver (`src/grants.ts`), so one deployment has one
 * answer to "what is this subject" on every command surface: the operator
 * named in `OPERATOR_SUBJECTS` may accept, an agent named in `AGENT_GRANTS`
 * may propose and simulate — and an operations request (a real provider
 * session, a replay, a rebuild) needs the capability an agent does not have
 * (addendum 10 §5) — and a subject in neither list is refused with
 * `403 subject_not_granted` before a schema is reached. A deployment whose
 * lists cannot be read refuses everyone with `503 grants_misconfigured`.
 */
export function opsContext(env: Env, subject: string, audit?: OperationCall): OpsContext {
  const principal = principalFor(env, subject);
  // The audit record names the graded principal (ADR 0064); an accepted
  // request's record is appended to the acceptance batch through `audit`.
  audit?.grade(principal.id, principal.kind);
  if (!principalCan(principal, "interpretation.accept"))
    throw new HttpError(403, "approval_required");
  return {
    store: d1CommandStore(env.DB),
    readStore: opsReadStore(env),
    principal,
    ...(audit ? { audit } : {}),
    now: new Date().toISOString().replace(/\.\d{3}Z$/u, "Z"),
    nowMs: Date.now(),
    policy: sessionRefreshPolicy(env.SESSION_REFRESH_POLICY),
  };
}

/**
 * The READ database, read only, for the `projected` stage of an operation
 * record; null when this deployment binds none (the record then says
 * `read_model_unavailable`). Both transports build their context here.
 */
export function opsReadStore(env: Env): SqlExecutor | null {
  const read = (env as unknown as { READ?: D1Database }).READ;
  return read ? d1Executor(read) : null;
}

interface OpsResponse {
  status: number;
  body: unknown;
}

/** One place where a service result becomes a status and a body. */
function accepted(outcome: CommandResult<AcceptedOperation>): OpsResponse {
  if (!outcome.ok)
    throw new HttpError(statusForCommandError(outcome.error), outcome.error, outcome.refs ?? []);
  // 202 for a first request and for a re-send alike: the record is the same
  // one, and a caller that retried must not be told it created something new.
  return {
    status: 202,
    body: { operationId: outcome.receipt.operationId, status: outcome.receipt.status },
  };
}

export const opsServices = {
  async collection(context: OpsContext, request: CollectionRequest) {
    if (!orderedWindow(request.requestedScope.from, request.requestedScope.to))
      throw new HttpError(400, "invalid_request", ["requestedScope"]);
    return accepted(await requestCollection({ ...context, request }));
  },
  async import(context: OpsContext, request: ImportRequest) {
    return accepted(await requestImport({ ...context, request }));
  },
  async replay(context: OpsContext, request: ReplayRequest) {
    if (!orderedWindow(request.scope.from, request.scope.to))
      throw new HttpError(400, "invalid_request", ["scope"]);
    return accepted(await requestReplay({ ...context, request }));
  },
  async projection(context: OpsContext, request: ProjectionRequest) {
    return accepted(await requestProjectionRebuild({ ...context, request }));
  },
  async sessionRefresh(context: OpsContext, request: SessionRefreshRequest) {
    return accepted(await requestSessionRefresh({ ...context, request, policy: context.policy }));
  },
  async operation(context: OpsContext, operationId: string) {
    const outcome = await readOperation({ ...context, operationId });
    // Whole-store (ADR 0086): any principal's operation is read; only an id
    // that does not exist is `receipt_not_found`.
    if (!outcome.ok)
      throw new HttpError(statusForCommandError(outcome.error), outcome.error, outcome.refs ?? []);
    return { status: 200, body: outcome.receipt };
  },
  async list(context: OpsContext, query: OperationListQuery) {
    const outcome = await listOperations({ ...context, query });
    // A cursor naming no operation is `invalid_cursor` (ADR 0128).
    if (!outcome.ok)
      throw new HttpError(statusForCommandError(outcome.error), outcome.error, outcome.refs ?? []);
    return { status: 200, body: outcome.page };
  },
};

// ── the Hono sub-app ────────────────────────────────────────────────────

/**
 * The verified subject travels in the bindings object this module builds, not
 * in a header or a body: nothing a caller sends can name the actor.
 */
type OpsBindings = Env & { VERIFIED_SUBJECT: string; AUDIT?: OpsAudit };

/** The audit call of this request, and what its handler answered when it wrote no record. */
interface OpsAudit {
  call: OperationCall;
  quiet: AnswerOutcome;
}

/** Records what a successful operations answer was when its writer recorded nothing. */
function answered(
  audit: OpsAudit | undefined,
  outcome: OpsResponse,
  read: false | { rows: number; truncated: boolean },
): Response {
  const operationId = (outcome.body as { operationId?: unknown }).operationId;
  if (audit)
    audit.quiet = read
      ? { result: "read", ...read }
      : // A re-sent request: the same operation, named by the id the service derived.
        {
          result: "replayed",
          targetRef: typeof operationId === "string" ? operationId : null,
        };
  return json(outcome.body, outcome.status);
}

const app = new Hono<{ Bindings: OpsBindings }>().basePath(OPS_PREFIX);

// Hono's own error and not-found answers are not used: rethrowing puts every
// failure through the Worker's single response formatter, so an operations
// error looks exactly like every other error of this Worker (code + requestId).
app.onError((error) => {
  throw error;
});
app.notFound(() => {
  throw new HttpError(404, "not_found");
});

app.post("/collections", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const request = parseRequest(collectionSchema, await boundedBody(context.req.raw));
  const outcome = await opsServices.collection(ops, request);
  return answered(context.env.AUDIT, outcome, false);
});

app.post("/imports", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const request = parseRequest(importSchema, await boundedBody(context.req.raw));
  const outcome = await opsServices.import(ops, request);
  return answered(context.env.AUDIT, outcome, false);
});

app.post("/replays", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const request = parseRequest(replaySchema, await boundedBody(context.req.raw));
  const outcome = await opsServices.replay(ops, request);
  return answered(context.env.AUDIT, outcome, false);
});

app.post("/projections", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const request = parseRequest(projectionSchema, await boundedBody(context.req.raw));
  const outcome = await opsServices.projection(ops, request);
  return answered(context.env.AUDIT, outcome, false);
});

app.post("/sessions/:source/refresh", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const body = parseRequest(sessionRefreshBodySchema, await boundedBody(context.req.raw));
  // The path segment is validated by the same schema the MCP tool uses, so a
  // source that is not a source id is refused identically on both transports.
  const request = parseRequest(sessionRefreshSchema, {
    ...body,
    source: context.req.param("source"),
  });
  const outcome = await opsServices.sessionRefresh(ops, request);
  return answered(context.env.AUDIT, outcome, false);
});

app.get("/operations/:id", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const { operationId } = parseRequest(operationIdSchema, { operationId: context.req.param("id") });
  const outcome = await opsServices.operation(ops, operationId);
  return answered(context.env.AUDIT, outcome, { rows: 1, truncated: false });
});

app.get("/operations", async (context) => {
  const ops = opsContext(context.env, context.env.VERIFIED_SUBJECT, context.env.AUDIT?.call);
  const query = parseListQuery(new URL(context.req.url).searchParams);
  const outcome = await opsServices.list(ops, query);
  // The record counts the rows shown and whether a next page exists; it never
  // names an operation of the page.
  return answered(context.env.AUDIT, outcome, {
    rows: outcome.body.operations.length,
    truncated: outcome.body.nextCursor !== null,
  });
});

/**
 * The operation a request names, from its method and path alone, or null for
 * one this API does not serve (which is not recorded: it is not an
 * operation). The seven routes above, nothing else.
 */
export function opsOperation(method: string, path: string): OperationName | null {
  const rest = path.slice(OPS_PREFIX.length);
  if (method === "POST") {
    if (rest === "/collections") return "ops.collection.request";
    if (rest === "/imports") return "ops.import.request";
    if (rest === "/replays") return "ops.replay.request";
    if (rest === "/projections") return "ops.projection.request";
    if (/^\/sessions\/[^/]+\/refresh$/u.test(rest)) return "ops.session.refresh";
  }
  // HEAD is the read without its body (Hono answers it with the GET route),
  // and is recorded as that read.
  const read = method === "GET" || method === "HEAD";
  if (read && /^\/operations\/[^/]+$/u.test(rest)) return "ops.operation.get";
  if (read && rest === "/operations") return "ops.operation.list";
  return null;
}

/** Every verb this API routes; on a path that does not take it, it is `404 not_found`. */
const OPS_METHODS = [...READ_METHODS, ...WRITE_METHODS] as const;

/**
 * The methods an operations path serves, for the `Allow` of its 405: the
 * acceptance routes take POST, the two reads GET and HEAD. A path that is
 * none of them names every verb this API routes, each of which answers it
 * `404 not_found`.
 */
export function opsAllow(path: string): readonly string[] {
  const post = opsOperation("POST", path) !== null;
  const get = opsOperation("GET", path) !== null;
  if (post === get) return OPS_METHODS;
  return post ? WRITE_METHODS : READ_METHODS;
}

/**
 * Entry point from `worker.ts`. Returns `null` when this Worker does not serve
 * the path or the flag is off, so a deployment with the flag off answers these
 * paths exactly as it does today — the GET-only boundary rejects a POST with
 * 405 and an unrouted GET is 404 — and nothing downstream is touched.
 */
export async function opsApi(
  request: Request,
  env: Env,
  url: URL,
  /** The subject `authenticate` proved; never a body or header claim. */
  subject: string,
): Promise<Response | null> {
  if (!isOpsPath(url.pathname)) return null;
  if (!opsApiEnabled(env)) return null;
  // Two verbs exist here: POST to accept, GET to read, and HEAD as the GET
  // without its body; a verb a path does not take is that path's 404. Any
  // other verb is the same 405 the Worker gives every other request it does
  // not serve, not a 404 that would suggest a different path might take it,
  // and it names what the path does serve.
  if (!(OPS_METHODS as readonly string[]).includes(request.method))
    throw new MethodNotAllowed(opsAllow(url.pathname));
  const operation = opsOperation(request.method, url.pathname);
  if (operation === null) {
    if (url.search) throw new HttpError(400, "invalid_query");
    if (request.method === "POST") assertOwnOrigin(request, url);
    // A path `opsOperation` does not name never reaches the Hono app. Hono
    // routes on a percent-decoded path, so `/api/ops/v1/coll%65ctions` would
    // run the collections handler while this function, which reads the path
    // as sent, names no operation: an accepted request with no audit record
    // (ADR 0064). The audit classifier is the route table.
    throw new HttpError(404, "not_found");
  }
  // One audit record per operations request (ADR 0064, path `ui`): the
  // acceptance batch writes an accepted request's own, and every other
  // answer — a re-send, a read, a refusal — is recorded after it.
  return auditedRoute(auditContext(request, env, "ui", subject), operation, async (call) => {
    // Only the list reads a query string; every other route takes none.
    if (url.search && operation !== "ops.operation.list") throw new HttpError(400, "invalid_query");
    // A page on another site never reaches the grant, the schema or the
    // store (ADR 0078); the refusal is recorded like any other.
    if (request.method === "POST") assertOwnOrigin(request, url);
    const audit: OpsAudit = { call, quiet: { result: "skip" } };
    const response = await app.fetch(request, { ...env, VERIFIED_SUBJECT: subject, AUDIT: audit });
    return { response, outcome: audit.quiet };
  });
}
