// The common audit record on this Worker's paths (ADR 0064, plan S1).
//
// Every operator route (`ui`), every agent route (`agent-http`) and every MCP
// tool call (`mcp`) leaves exactly one record: the writer's own effect record
// in its batch, or this Worker's answer record — a read, a replay, a refusal
// (its own or the Processor's), a failure — written once, after the answer,
// under the request id as correlation id. Past a principal's daily caps the
// answer is unchanged and only a counter moves. The operator reads the log at
// `GET /api/v2/audit`. Nothing a caller sent and nothing a provider wrote
// reaches a record. Every value here is synthetic.
import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import { publishParse, seedRegistry, seedRun } from "./fixtures";
import {
  AUDIT_DAILY_CAPS,
  d1CommandStore,
  parseAuditEnvelope,
  processorCall,
  toolOperation,
} from "../../../packages/application/src/index";
import {
  AGENT_TOOL_NAMES,
  PURCHASES_TOOL_NAME,
  RECONSTRUCTED_STATE_TOOL_NAME,
} from "../src/agent-service";
import { MCP_CLIENT_HEADERS } from "./mcp-headers";
import { maskRandomTokens } from "../../../packages/application/test/random-tokens";
import { validAuditPage } from "../../../packages/observation-shared/src/audit-contract";
import { OPS_MCP_TOOLS } from "../src/ops-tools";

/** A provider line with a token-shaped value and an amount in it. */
const PROVIDER_TEXT = "架空商店 eyJhbGciOiJIUzI1NiJ9.c3ludGhldGlj.dG9rZW4 ¥123,456";
const NEEDLES = ["架空", "eyJ", "c3ludGhldGlj", "123,456", "98765"];
const OPERATOR = "operator@synthetic.test";
const AGENT = "agent@synthetic.test";
const sourceAccounts: string[] = [];
let artifactId = 0;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: unknown[] };
let issuer: string;
let sequence = 0;

beforeAll(async () => {
  await seedRegistry();
  keys = await generateKeyPair("RS256", { extractable: true });
  jwks = {
    keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture", alg: "RS256", use: "sig" }],
  };
  // Provider text and an amount in the store, where the agent tools read them.
  const run = await seedRun({ count: 1, source: "sony-bank" });
  artifactId = run.artifacts[0]!.id;
  const parse = await env.DB.prepare(`INSERT INTO parse_runs
    (fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json)
    VALUES (?,'audit-fixture','1','2026-09-07','ok','[]') RETURNING id`)
    .bind(run.artifacts[0]!.id)
    .first<{ id: number }>();
  await publishParse(parse!.id);
  await env.DB.prepare(`INSERT INTO transaction_observations
    (parse_run_id,source_account,external_id,as_of,amount_minor,currency,raw_locator,extra_json,description)
    VALUES (?,'audit-account','1','2026-09-07',98765,'JPY','$','{}',?)`)
    .bind(parse!.id, PROVIDER_TEXT)
    .run();
  for (const account of ["audit-account", "audit-account-two"]) {
    const id = `sa_audit_${account}`;
    await env.DB.prepare(
      "INSERT INTO source_accounts (id,source_id,producer_id,reference_json) VALUES (?,'sony-bank','evidence-test',?)",
    )
      .bind(id, JSON.stringify([account]))
      .run();
    sourceAccounts.push(id);
  }
});
beforeEach(() => {
  issuer = `https://audit-test-${++sequence}.cloudflareaccess.com`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (String(input) !== `${issuer}/cdn-cgi/access/certs`)
      throw new Error("Unexpected external request in synthetic test");
    return Response.json(jwks);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** The browser application's audience, and the MCP application's (ADR 0047). */
const APP_AUD = "fixture-audience";
const MCP_AUD = "fixture-mcp-audience";
/** What the MCP boundary makes of the agent's subject. */
const MCP_AGENT = `mcp-client:${AGENT}`;
/** The headers an MCP client of the 2025-11-25 transport sends. */
const MCP_HEADERS = { ...MCP_CLIENT_HEADERS, "mcp-protocol-version": "2025-11-25" };

async function token(subject: string, audience = APP_AUD) {
  return new SignJWT({ type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
}

interface Call {
  method?: string;
  body?: unknown;
  /** A body sent as it is, not serialized. */
  rawBody?: string;
  subject?: string;
  /** `mcp`: an assertion for the MCP Access application, as `/mcp` requires. */
  via?: "app" | "mcp";
  headers?: Record<string, string>;
  environment?: Record<string, unknown>;
}

async function call(path: string, options: Call = {}) {
  const hasBody = options.body !== undefined || options.rawBody !== undefined;
  const init: RequestInit = {
    method: options.method ?? (hasBody ? "POST" : "GET"),
    headers: {
      "cf-access-jwt-assertion": await token(
        options.subject ?? OPERATOR,
        options.via === "mcp" ? MCP_AUD : APP_AUD,
      ),
      ...(hasBody ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  };
  if (options.rawBody !== undefined) init.body = options.rawBody;
  else if (options.body !== undefined) init.body = JSON.stringify(options.body);
  const response = await worker.fetch(new Request(`https://fixture.test${path}`, init), {
    ...env,
    ACCESS_ISSUER: issuer,
    ACCESS_AUDIENCE: APP_AUD,
    ACCESS_MCP_AUDIENCE: MCP_AUD,
    OPERATOR_SUBJECTS: JSON.stringify([OPERATOR]),
    AGENT_GRANTS: JSON.stringify([AGENT]),
    COMMANDS_ENABLED: "true",
    OPS_API_ENABLED: "true",
    ...options.environment,
  } as Env);
  return { response, requestId: response.headers.get("x-request-id")! };
}

async function recordsOf(correlationId: string) {
  return (
    await env.DB.prepare("SELECT * FROM audit_records WHERE correlation_id=? ORDER BY rowid")
      .bind(correlationId)
      .all<Record<string, unknown>>()
  ).results;
}

const brief = (row: Record<string, unknown>) => ({
  path: row["path"],
  subject: row["subject"],
  principal: row["principal"],
  principalKind: row["principal_kind"],
  operation: row["operation"],
  result: row["result"],
  resultCode: row["result_code"],
});

/** A Processor stand-in that answers `status`/`body` and records what it was sent. */
function pipeline(
  answer: (request: Request) => Promise<Response> | Response,
  seen: Request[] = [],
): { fetch: (request: Request) => Promise<Response> } {
  return {
    fetch: async (request: Request) => {
      seen.push(request.clone());
      return answer(request);
    },
  };
}

describe("the operator's command routes (ui)", () => {
  it("records a refusal made here once, before anything is forwarded", async () => {
    const forwarded: Request[] = [];
    const environment = { PIPELINE: pipeline(() => Response.json({}), forwarded) };
    const stranger = await call("/api/command/v1/plan", {
      subject: "stranger@synthetic.test",
      body: {},
      environment,
    });
    expect(stranger.response.status).toBe(403);
    expect((await recordsOf(stranger.requestId)).map(brief)).toEqual([
      {
        path: "ui",
        subject: "stranger@synthetic.test",
        principal: "stranger@synthetic.test",
        principalKind: "human",
        operation: "command.plan",
        result: "refused",
        resultCode: "subject_not_granted",
      },
    ]);
    const agent = await call("/api/command/v1/commit", { subject: AGENT, body: {}, environment });
    expect(agent.response.status).toBe(403);
    expect((await recordsOf(agent.requestId)).map(brief)).toEqual([
      {
        path: "ui",
        subject: AGENT,
        principal: AGENT,
        principalKind: "agent",
        operation: "command.commit",
        result: "refused",
        resultCode: "approval_required",
      },
    ]);
    const disabled = await call("/api/command/v1/approve", {
      body: {},
      environment: { ...environment, COMMANDS_ENABLED: "false" },
    });
    expect((await recordsOf(disabled.requestId)).map((row) => row["result_code"])).toEqual([
      "commands_disabled",
    ]);
    // A path that is not a command is not an operation, and is not recorded.
    const unknown = await call("/api/command/v1/delete", { body: {}, environment });
    expect(unknown.response.status).toBe(404);
    expect(await recordsOf(unknown.requestId)).toEqual([]);
    expect(forwarded).toEqual([]);
  });

  it("forwards the envelope, and records the Processor's refusal once, by this Worker", async () => {
    const seen: Request[] = [];
    const refused = await call("/api/command/v1/approve", {
      body: { planId: "0".repeat(64), planDigest: "0".repeat(64) },
      environment: {
        PIPELINE: pipeline(() => Response.json({ error: "stale_context" }, { status: 409 }), seen),
      },
    });
    expect(refused.response.status).toBe(409);
    expect(await refused.response.json()).toEqual({ error: "stale_context" });
    // The Processor received this request's id and path, and nothing to name a delegation.
    expect(seen[0]!.headers.get("x-kogane-correlation-id")).toBe(refused.requestId);
    expect(seen[0]!.headers.get("x-kogane-audit-path")).toBe("ui");
    expect(seen[0]!.headers.has("x-kogane-delegation-ref")).toBe(false);
    expect((await recordsOf(refused.requestId)).map(brief)).toEqual([
      {
        path: "ui",
        subject: OPERATOR,
        principal: OPERATOR,
        principalKind: "human",
        operation: "command.approve",
        result: "refused",
        resultCode: "stale_context",
      },
    ]);
  });

  it("records a stale candidate plan's refusal once per command, as the Processor answers it (#629)", async () => {
    // The Processor refuses a candidate plan whose anchor or subject pin moved,
    // or a legacy plan without both pins, before any batch: it writes no record
    // and answers its closed code, which this Worker records once. The plan id
    // the Processor names is not recorded with the refusal.
    const planId = "c".repeat(64);
    const bodies = {
      plan: { kind: "identity.assign", payload: {} },
      simulate: { planId },
      approve: { planId, planDigest: planId },
      commit: { operationId: "op-stale-candidate", planId, approvalId: "x" },
    } as const;
    for (const [command, body] of Object.entries(bodies)) {
      const seen: Request[] = [];
      const refused = await call(`/api/command/v1/${command}`, {
        body,
        environment: {
          PIPELINE: pipeline(
            () => Response.json({ error: "stale_context", refs: [planId] }, { status: 409 }),
            seen,
          ),
        },
      });
      expect(refused.response.status).toBe(409);
      expect(seen).toHaveLength(1);
      const rows = await recordsOf(refused.requestId);
      expect(rows.map(brief)).toEqual([
        {
          path: "ui",
          subject: OPERATOR,
          principal: OPERATOR,
          principalKind: "human",
          operation: `command.${command}`,
          result: "refused",
          resultCode: "stale_context",
        },
      ]);
      expect(rows[0]!["target_ref"]).toBeNull();
      expect(JSON.stringify(rows)).not.toContain(planId);
    }
  });

  it("writes nothing when the Processor recorded the effect; a replay and a read are recorded here", async () => {
    const planId = "a".repeat(64);
    const recorded = await call("/api/command/v1/plan", {
      body: { kind: "identity.assign", payload: {} },
      environment: {
        PIPELINE: pipeline(
          () =>
            new Response(JSON.stringify({ plan: { planId }, created: true }), {
              headers: { "content-type": "application/json", "x-kogane-audit-recorded": "1" },
            }),
        ),
      },
    });
    expect(recorded.response.status).toBe(200);
    // The Processor's header never crosses back to the caller.
    expect(recorded.response.headers.has("x-kogane-audit-recorded")).toBe(false);
    expect(await recordsOf(recorded.requestId)).toEqual([]);
    const replay = await call("/api/command/v1/plan", {
      body: { kind: "identity.assign", payload: {} },
      environment: {
        PIPELINE: pipeline(() => Response.json({ plan: { planId }, created: false })),
      },
    });
    const [replayed] = await recordsOf(replay.requestId);
    expect(brief(replayed!)).toMatchObject({ operation: "command.plan", result: "replayed" });
    expect(replayed!["target_ref"]).toBe(`plan:${planId}`);
    const simulated = await call("/api/command/v1/simulate", {
      body: { planId },
      environment: { PIPELINE: pipeline(() => Response.json({ report: {} })) },
    });
    const [read] = await recordsOf(simulated.requestId);
    expect(brief(read!)).toMatchObject({ operation: "command.simulate", result: "read" });
    expect(read!["diff_json"]).toBe('{"kind":"read","rows":1,"truncated":false}');
  });

  it("a lost Processor answer leaves the Processor's applied record and this Worker's failed one", async () => {
    const lost = await call("/api/command/v1/commit", {
      body: { operationId: "op-lost", planId: "b".repeat(64), approvalId: "x" },
      environment: {
        PIPELINE: pipeline(async (request) => {
          // The Processor applies the commit and writes its own record under
          // the envelope it was sent, then its answer is lost.
          const audit = processorCall(
            parseAuditEnvelope(request.headers)!,
            "command.commit",
            request.headers.get("x-kogane-verified-actor")!,
            "human",
          );
          const write = audit.effect(
            {
              targetRef: `plan:${"b".repeat(64)}`,
              refs: ["operation:op-lost"],
              idempotencyKey: "op-lost",
              diff: { kind: "decision", decisionRevisions: 1, commitSeq: null, counts: {} },
            },
            { sql: "1=1", binds: [] },
            { kind: "target-ref", ref: "operation:op-lost" },
          );
          await d1CommandStore(env.DB).batch([write]);
          throw new Error("synthetic lost answer");
        }),
      },
    });
    // The caller's answer is what a lost executor always gave.
    expect(lost.response.status).toBe(500);
    expect(await lost.response.json()).toMatchObject({ error: "internal_error" });
    expect((await recordsOf(lost.requestId)).map(brief)).toEqual([
      {
        path: "ui",
        subject: OPERATOR,
        principal: OPERATOR,
        principalKind: "human",
        operation: "command.commit",
        result: "applied",
        resultCode: null,
      },
      {
        path: "ui",
        subject: OPERATOR,
        principal: OPERATOR,
        principalKind: "human",
        operation: "command.commit",
        result: "failed",
        resultCode: "upstream_unavailable",
      },
    ]);
  });
});

describe("the operations routes (ui)", () => {
  it("records an acceptance in its batch, a re-send as a replay and a refusal without its value", async () => {
    const body = {
      source: "sony-bank",
      requestedScope: { from: "2026-01-01", to: "2026-01-31" },
      idempotencyKey: "audit-ops-1",
    };
    const first = await call("/api/ops/v1/collections", { body });
    expect(first.response.status).toBe(202);
    const { operationId } = (await first.response.json()) as { operationId: string };
    const [accepted] = await recordsOf(first.requestId);
    expect(brief(accepted!)).toMatchObject({
      operation: "ops.collection.request",
      result: "accepted",
      principalKind: "human",
    });
    expect(accepted).toMatchObject({
      target_ref: operationId,
      scope_namespace: "core-source",
      scope_source: "sony-bank",
      idempotency_key: "audit-ops-1",
      diff_json: '{"kind":"request","status":"accepted"}',
    });
    const again = await call("/api/ops/v1/collections", { body });
    expect(again.response.status).toBe(202);
    expect(
      (await recordsOf(again.requestId)).map((row) => [row["result"], row["target_ref"]]),
    ).toEqual([["replayed", operationId]]);
    // A refused value is never echoed: the record names the field, not the value.
    const bad = await call("/api/ops/v1/collections", {
      body: { ...body, source: `${PROVIDER_TEXT}` },
    });
    expect(bad.response.status).toBe(400);
    const [refused] = await recordsOf(bad.requestId);
    expect(brief(refused!)).toMatchObject({ result: "refused", resultCode: "invalid_request" });
    expect(refused!["refs_json"]).toBe('["field:source"]');
    expect(refused!["target_ref"]).toBeNull();
    expect(refused!["scope_source"]).toBeNull();
    const read = await call(`/api/ops/v1/operations/${operationId}`);
    expect(read.response.status).toBe(200);
    expect(
      (await recordsOf(read.requestId)).map((row) => [row["operation"], row["result"]]),
    ).toEqual([["ops.operation.get", "read"]]);
  });

  it("an agent is refused the operations routes, and the refusal is recorded under its kind", async () => {
    const refused = await call("/api/ops/v1/projections", {
      subject: AGENT,
      body: { reason: PROVIDER_TEXT },
    });
    expect(refused.response.status).toBe(403);
    expect((await recordsOf(refused.requestId)).map(brief)).toEqual([
      {
        path: "ui",
        subject: AGENT,
        principal: AGENT,
        principalKind: "agent",
        operation: "ops.projection.request",
        result: "refused",
        resultCode: "approval_required",
      },
    ]);
  });

  it("a percent-encoded spelling of a route is 404 and stores nothing, so no request goes unrecorded", async () => {
    // The path that names the operation and the path that runs it are one
    // path: a spelling the operation classifier does not know is never served.
    const operations = () =>
      env.DB.prepare("SELECT count(*) AS n FROM ops_requests").first<number>("n");
    const before = await operations();
    const body = {
      source: "sony-bank",
      requestedScope: { from: "2026-01-01", to: "2026-01-31" },
      idempotencyKey: "audit-encoded-path",
    };
    for (const [method, path] of [
      ["POST", "/api/ops/v1/coll%65ctions"],
      ["POST", "/api/ops/v1/%63ollections"],
      ["POST", "/api/ops/v1/project%69ons"],
      ["POST", "/api/ops/v1/sessions/sony-bank/refres%68"],
      ["GET", "/api/ops/v1/operation%73"],
    ] as const) {
      const answer = await call(path, method === "POST" ? { body } : {});
      expect(answer.response.status, path).toBe(404);
      expect(await answer.response.json(), path).toMatchObject({ error: "not_found" });
      expect(await recordsOf(answer.requestId), path).toEqual([]);
    }
    expect(await operations()).toBe(before);
    // The variable segment may be encoded: the route is named, served and recorded.
    const accepted = await call("/api/ops/v1/sessions/sony%2Dbank/refresh", {
      body: { idempotencyKey: "audit-encoded-segment" },
    });
    expect(accepted.response.status).toBe(202);
    const { operationId } = (await accepted.response.json()) as { operationId: string };
    expect((await recordsOf(accepted.requestId)).map(brief)).toMatchObject([
      { operation: "ops.session.refresh", result: "accepted" },
    ]);
    const read = await call(`/api/ops/v1/operations/%6F${operationId.slice(1)}`);
    expect(read.response.status).toBe(200);
    expect((await recordsOf(read.requestId)).map(brief)).toMatchObject([
      { operation: "ops.operation.get", result: "read" },
    ]);
  });
});

describe("another site's Origin on the command and operations routes (ADR 0078)", () => {
  it("is recorded once as a refusal by code, and reaches neither the Processor nor the store", async () => {
    const forwarded: Request[] = [];
    const environment = { PIPELINE: pipeline(() => Response.json({}), forwarded) };
    const headers = { origin: "https://elsewhere.invalid", "content-type": "text/plain" };
    const operations = () =>
      env.DB.prepare("SELECT count(*) AS n FROM ops_requests").first<number>("n");
    const before = await operations();
    for (const [path, operation, body] of [
      ["/api/command/v1/commit", "command.commit", {}],
      [
        "/api/ops/v1/collections",
        "ops.collection.request",
        {
          source: "sony-bank",
          requestedScope: { from: "2026-01-01", to: "2026-01-31" },
          idempotencyKey: "audit-cross-site",
        },
      ],
    ] as const) {
      const refused = await call(path, { body, headers, environment });
      expect(refused.response.status, path).toBe(403);
      expect((await recordsOf(refused.requestId)).map(brief), path).toEqual([
        {
          path: "ui",
          subject: OPERATOR,
          principal: OPERATOR,
          principalKind: "human",
          operation,
          result: "refused",
          resultCode: "origin_not_allowed",
        },
      ]);
    }
    expect(forwarded).toEqual([]);
    expect(await operations()).toBe(before);
  });
});

describe("the schedule settings routes (ui)", () => {
  const settings = (suffix: string, answer: () => Response, extra: Call = {}) =>
    call(`/api/ops/v1/schedules${suffix}`, {
      method: "POST",
      body: { revision: 1 },
      headers: { origin: "https://fixture.test", "x-kogane-settings": "1" },
      ...extra,
      environment: { SCHEDULES_ENABLED: "true", PIPELINE: pipeline(answer), ...extra.environment },
    });

  it("records a write's refusal here or the Processor's, once; the page load is not recorded", async () => {
    const crossSite = await settings("/sony-bank", () => Response.json({ saved: true }), {
      headers: { origin: "https://elsewhere.invalid", "x-kogane-settings": "1" },
    });
    expect(crossSite.response.status).toBe(403);
    expect(
      (await recordsOf(crossSite.requestId)).map((row) => [row["operation"], row["result_code"]]),
    ).toEqual([["schedules.job.update", "same_origin_required"]]);
    const conflict = await settings("/sony-bank", () =>
      Response.json({ error: "revision_conflict" }, { status: 409 }),
    );
    expect(conflict.response.status).toBe(409);
    expect(
      (await recordsOf(conflict.requestId)).map((row) => [row["result"], row["result_code"]]),
    ).toEqual([["refused", "revision_conflict"]]);
    // The answer crosses as its bytes, a leading byte-order mark included; the
    // record reads a decoded copy, which drops the mark as a text read did, so
    // the refusal keeps its closed code.
    const conflictBytes = new TextEncoder().encode('{"error":"revision_conflict"}');
    const marked = await settings(
      "/sony-bank",
      () => new Response(new Uint8Array([0xef, 0xbb, 0xbf, ...conflictBytes]), { status: 409 }),
    );
    expect(marked.response.status).toBe(409);
    expect(
      (await recordsOf(marked.requestId)).map((row) => [row["result"], row["result_code"]]),
    ).toEqual([["refused", "revision_conflict"]]);
    const saved = await settings(
      "/leases/sony-bank",
      () =>
        new Response('{"released":true}', {
          headers: { "content-type": "application/json", "x-kogane-audit-recorded": "1" },
        }),
    );
    expect(saved.response.status).toBe(200);
    expect(saved.response.headers.has("x-kogane-audit-recorded")).toBe(false);
    expect(await recordsOf(saved.requestId)).toEqual([]);
    const page = await call("/api/ops/v1/schedules", {
      environment: {
        SCHEDULES_ENABLED: "true",
        PIPELINE: pipeline(() =>
          Response.json({ schedules: [], maintenance: [], occurrences: [], leases: [] }),
        ),
      },
    });
    expect(page.response.status).toBe(200);
    expect(await recordsOf(page.requestId)).toEqual([]);
    // A rejection changes no rule: its refusal is recorded under R1, an acceptance under R2.
    for (const [decision, risk] of [
      ["reject", "R1"],
      ["accept", "R2"],
    ] as const) {
      const decided = await settings(
        "/proposals/9",
        () => Response.json({ error: "proposal_already_decided" }, { status: 409 }),
        { body: { decision } },
      );
      expect(
        (await recordsOf(decided.requestId)).map((row) => [row["result_code"], row["risk_class"]]),
      ).toEqual([["proposal_already_decided", risk]]);
    }
    const lost = await settings("/proposals/7", () => {
      throw new Error("synthetic");
    });
    expect(lost.response.status).toBe(503);
    expect(
      (await recordsOf(lost.requestId)).map((row) => [
        row["operation"],
        row["result"],
        row["result_code"],
      ]),
    ).toEqual([["schedules.survey.decide", "failed", "upstream_unavailable"]]);
  });
});

describe("the agent routes (agent-http) and MCP (mcp)", () => {
  it("every tool this Worker serves names a catalogued operation, so none goes unrecorded", () => {
    for (const tool of [...AGENT_TOOL_NAMES, PURCHASES_TOOL_NAME, RECONSTRUCTED_STATE_TOOL_NAME]) {
      expect(toolOperation(tool, "agent-http"), tool).not.toBeNull();
      expect(toolOperation(tool, "mcp"), tool).not.toBeNull();
    }
    for (const { name } of OPS_MCP_TOOLS) expect(toolOperation(name, "mcp"), name).not.toBeNull();
  });

  it("records every tool call: reads as row counts, a proposal in its batch, refusals by code", async () => {
    const capabilities = await call("/api/agent/v1/capabilities", { subject: AGENT, body: {} });
    expect(capabilities.response.status).toBe(200);
    expect((await recordsOf(capabilities.requestId)).map(brief)).toEqual([
      {
        path: "agent-http",
        subject: AGENT,
        principal: AGENT,
        principalKind: "agent",
        operation: "capabilities",
        result: "read",
        resultCode: null,
      },
    ]);
    const query = await call("/api/agent/v1/financial.query", {
      subject: AGENT,
      body: { intent: "activity" },
    });
    expect(query.response.status).toBe(200);
    // The answer carries the provider's line; its record carries a count.
    expect(JSON.stringify(await query.response.json())).toContain("eyJ");
    const [read] = await recordsOf(query.requestId);
    expect(brief(read!)).toMatchObject({ operation: "financial.query", result: "read" });
    expect(JSON.parse(read!["diff_json"] as string)).toMatchObject({ kind: "read", rows: 1 });
    const proposed = await call("/api/agent/v1/reconcile.propose", {
      subject: AGENT,
      body: {
        kind: "same_account",
        from: `source_account:${sourceAccounts[0]}`,
        to: `source_account:${sourceAccounts[1]}`,
        evidenceRefs: [`fetch_artifact:${artifactId}`],
        reason: PROVIDER_TEXT,
        method: "ai",
      },
    });
    expect(proposed.response.status).toBe(200);
    const receipt = (await proposed.response.json()) as { decisionRevisionId: string };
    const rows = await recordsOf(proposed.requestId);
    expect(rows.map((row) => [row["operation"], row["result"], row["risk_class"]])).toEqual([
      ["reconcile.propose", "applied", "R1"],
    ]);
    expect(JSON.parse(rows[0]!["refs_json"] as string)).toEqual([
      `decision:${receipt.decisionRevisionId}`,
    ]);
    // The proposal and its record are one batch: the decision row exists.
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM decision_revisions WHERE id=?")
        .bind(receipt.decisionRevisionId)
        .first<number>("n"),
    ).toBe(1);
    // Any proved subject is served, and recorded as itself (ADR 0084).
    const stranger = await call("/api/agent/v1/capabilities", {
      subject: "stranger@synthetic.test",
      body: {},
    });
    expect(stranger.response.status).toBe(200);
    expect(
      (await recordsOf(stranger.requestId)).map((row) => [
        row["principal"],
        row["operation"],
        row["result"],
      ]),
    ).toEqual([["stranger@synthetic.test", "capabilities", "read"]]);
    // A path no tool serves is not an operation.
    const unknown = await call("/api/agent/v1/not-served", { subject: AGENT, body: {} });
    expect(unknown.response.status).toBe(404);
    expect(await recordsOf(unknown.requestId)).toEqual([]);
  });

  it("records each MCP tool call under the MCP client, and nothing for the protocol's own messages", async () => {
    let id = 0;
    const mcp = (message: Record<string, unknown>, options: Call = {}) =>
      call("/mcp", {
        via: "mcp",
        subject: AGENT,
        body: { jsonrpc: "2.0", id: ++id, ...message },
        headers: MCP_HEADERS,
        ...options,
      });
    for (const method of ["tools/list", "ping", "resources/list"]) {
      const quiet = await mcp({ method });
      expect(quiet.response.status).toBe(200);
      expect(await recordsOf(quiet.requestId)).toEqual([]);
    }
    // A notification (no id) is accepted and runs nothing.
    const notification = await call("/mcp", {
      via: "mcp",
      subject: AGENT,
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
      headers: MCP_HEADERS,
    });
    expect(notification.response.status).toBe(202);
    expect(await recordsOf(notification.requestId)).toEqual([]);
    const tool = await mcp({
      method: "tools/call",
      params: { name: "kogane.capabilities", arguments: {} },
    });
    expect((await recordsOf(tool.requestId)).map(brief)).toEqual([
      {
        path: "mcp",
        subject: AGENT,
        principal: MCP_AGENT,
        principalKind: "agent",
        operation: "capabilities",
        result: "read",
        resultCode: null,
      },
    ]);
    // The MCP client's capabilities carry its operation status (#628, ADR
    // 0084); its record is the same read of one row and names nothing of it.
    const answered = (await tool.response.json()) as {
      result: { structuredContent: { delegation?: unknown } };
    };
    expect(answered.result.structuredContent.delegation).toMatchObject({
      available: true,
      reason: "ready",
    });
    const [capabilities] = await recordsOf(tool.requestId);
    expect(capabilities!["diff_json"]).toBe('{"kind":"read","rows":1,"truncated":false}');
    expect(JSON.stringify(capabilities)).not.toContain("ready");
    const unknown = await mcp({
      method: "tools/call",
      params: { name: "kogane.nothing", arguments: {} },
    });
    expect(await recordsOf(unknown.requestId)).toEqual([]);
    // An MCP client is never the operator: an operation it asks for is its
    // own, recorded under its MCP principal as an operation it applied.
    const ops = await mcp({
      method: "tools/call",
      params: {
        name: "kogane.ops.import.request",
        arguments: { source: "sony-bank", runId: "run-audit-mcp", idempotencyKey: "audit-mcp-1" },
      },
    });
    expect(ops.response.status).toBe(200);
    expect((await recordsOf(ops.requestId)).map(brief)).toEqual([
      {
        path: "mcp",
        subject: AGENT,
        principal: MCP_AGENT,
        principalKind: "delegated",
        operation: "ops.import.request",
        result: "accepted",
        resultCode: null,
      },
    ]);
    expect(
      await env.DB.prepare("SELECT count(*) AS n FROM ops_requests WHERE principal=?")
        .bind(MCP_AGENT)
        .first<number>("n"),
    ).toBe(1);
    // Any proved subject reaches the transport; a protocol message records nothing.
    const stranger = await mcp({ method: "tools/list" }, { subject: "stranger@synthetic.test" });
    expect(stranger.response.status).toBe(200);
    expect(await recordsOf(stranger.requestId)).toEqual([]);
  });

  it("records the MCP transport's own HTTP refusals once, as mcp.request", async () => {
    const send = (options: Call) =>
      call("/mcp", { via: "mcp", subject: AGENT, headers: MCP_HEADERS, ...options });
    const message = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const oversized = JSON.stringify({ ...message, params: { pad: "x".repeat(70_000) } });
    for (const [options, status, code] of [
      [{ rawBody: "{" }, 400, "invalid_body"],
      [{ body: { hello: 1 } }, 400, "invalid_body"],
      [
        { body: message, headers: { ...MCP_HEADERS, "mcp-protocol-version": "1900-01-01" } },
        400,
        "invalid_body",
      ],
      [{ rawBody: oversized }, 413, "request_too_large"],
      [
        { body: message, headers: { ...MCP_HEADERS, "content-type": "text/plain" } },
        415,
        "unsupported_media_type",
      ],
      [
        { body: message, headers: { ...MCP_HEADERS, accept: "application/json" } },
        406,
        "not_acceptable",
      ],
      [{ method: "GET", headers: { accept: "text/event-stream" } }, 405, "method_not_allowed"],
      [
        { body: message, headers: { ...MCP_HEADERS, origin: "https://elsewhere.invalid" } },
        403,
        "origin_not_allowed",
      ],
    ] as const) {
      const refused = await send(options as Call);
      expect(refused.response.status, code).toBe(status);
      expect(
        (await recordsOf(refused.requestId)).map((row) => [
          row["path"],
          row["principal"],
          row["operation"],
          row["result"],
          row["result_code"],
        ]),
        code,
      ).toEqual([["mcp", MCP_AGENT, "mcp.request", "refused", code]]);
    }
  });

  it("records nothing for the protocol's own answers in the 2026-07-28 revision either", async () => {
    // The 2026-07-28 revision answers a method the server does not serve
    // (`ping` among them: that revision has no `ping`) with -32601 under
    // HTTP 404, where the initialize-based revisions answer it inside a 200.
    // It is the same JSON-RPC answer, so it is recorded as there: not at all.
    let id = 0;
    const modern = (method: string, params: Record<string, unknown> = {}) =>
      call("/mcp", {
        via: "mcp",
        subject: AGENT,
        body: {
          jsonrpc: "2.0",
          id: ++id,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "synthetic-client", version: "0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        },
        headers: {
          ...MCP_CLIENT_HEADERS,
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params["name"] === "string" ? { "mcp-name": params["name"] } : {}),
        },
      });
    for (const [method, params, status] of [
      ["server/discover", {}, 200],
      ["tools/list", {}, 200],
      ["tools/call", { name: "kogane.nothing", arguments: {} }, 200],
      ["resources/list", {}, 404],
      ["ping", {}, 404],
    ] as const) {
      const answered = await modern(method, params);
      expect(answered.response.status, method).toBe(status);
      const message = (await answered.response.json()) as { error?: { code: number } };
      if (status === 404) expect(message.error?.code, method).toBe(-32601);
      expect(await recordsOf(answered.requestId), method).toEqual([]);
    }
  });

  it("records a tool that throws on /mcp once, as failed, though the transport rethrows it", async () => {
    // Every statement but the audit log's own fails, so the tool throws
    // inside the MCP SDK, which answers its JSON-RPC error and then rethrows.
    const failing = new Proxy(env.DB, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => {
            if (!/audit_records|audit_overflow_counters/u.test(sql))
              throw new Error("synthetic_store_failure");
            return target.prepare(sql);
          };
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    // A proposal writes: its store failure is an exception, not a read's 503.
    const thrown = await call("/mcp", {
      via: "mcp",
      subject: AGENT,
      body: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "kogane.reconcile.propose",
          arguments: {
            kind: "same_account",
            from: `source_account:${sourceAccounts[0]}`,
            to: `source_account:${sourceAccounts[1]}`,
            evidenceRefs: [`fetch_artifact:${artifactId}`],
            reason: "synthetic proposal while the store fails",
            method: "ai",
          },
        },
      },
      headers: MCP_HEADERS,
      environment: { DB: failing },
    });
    expect(thrown.response.status).toBe(500);
    expect((await recordsOf(thrown.requestId)).map(brief)).toEqual([
      {
        path: "mcp",
        subject: AGENT,
        principal: MCP_AGENT,
        principalKind: "agent",
        operation: "reconcile.propose",
        result: "failed",
        resultCode: "internal_error",
      },
    ]);
    // A read tool answers its store failure as its route does, as its result,
    // and is recorded once with that code (ADR 0081, amendment of 2026-11-18).
    const read = await call("/mcp", {
      via: "mcp",
      subject: AGENT,
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "kogane.financial.query", arguments: { intent: "activity" } },
      },
      headers: MCP_HEADERS,
      environment: { DB: failing },
    });
    expect(read.response.status).toBe(200);
    expect(await read.response.json()).toMatchObject({
      result: { isError: true, structuredContent: { error: "catalogue_read_failed" } },
    });
    expect((await recordsOf(read.requestId)).map(brief)).toEqual([
      {
        path: "mcp",
        subject: AGENT,
        principal: MCP_AGENT,
        principalKind: "agent",
        operation: "financial.query",
        result: "failed",
        resultCode: "catalogue_read_failed",
      },
    ]);
  });

  it("records a browser session whose subject claims the agent-only namespace, under that subject", async () => {
    const claimed = await call("/api/agent/v1/capabilities", {
      subject: "mcp-client:someone@synthetic.test",
      body: {},
    });
    expect(claimed.response.status).toBe(403);
    expect((await recordsOf(claimed.requestId)).map(brief)).toEqual([
      {
        path: "agent-http",
        subject: "mcp-client:someone@synthetic.test",
        principal: "mcp-client:someone@synthetic.test",
        principalKind: "agent",
        operation: "capabilities",
        result: "refused",
        resultCode: "actor_not_supported",
      },
    ]);
    // A request without a verified subject is not recorded at all.
    const anonymous = await worker.fetch(
      new Request("https://fixture.test/api/agent/v1/capabilities", { method: "POST", body: "{}" }),
      { ...env, ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: APP_AUD } as Env,
    );
    expect(anonymous.status).toBe(401);
    expect(await recordsOf(anonymous.headers.get("x-request-id")!)).toEqual([]);
  });

  it("a proposal whose audit record cannot be written is not stored either", async () => {
    const rows = async () =>
      (await env.DB.prepare(
        "SELECT (SELECT count(*) FROM decision_revisions) AS decisions,(SELECT count(*) FROM audit_records) AS records",
      ).first<{ decisions: number; records: number }>())!;
    const before = await rows();
    // A synthetic trigger makes every audit insert raise, as a record the
    // table refused would: the proposal's batch must be rolled back with it.
    await env.DB.prepare(
      "CREATE TRIGGER review_audit_write_fails BEFORE INSERT ON audit_records BEGIN SELECT RAISE(ABORT,'synthetic_audit_failure'); END",
    ).run();
    let answer: { status: number; body: unknown };
    try {
      const proposed = await call("/api/agent/v1/reconcile.propose", {
        subject: AGENT,
        body: {
          kind: "same_account",
          from: `source_account:${sourceAccounts[0]}`,
          to: `source_account:${sourceAccounts[1]}`,
          evidenceRefs: [`fetch_artifact:${artifactId}`],
          reason: "synthetic proposal whose record fails",
          method: "ai",
        },
      });
      answer = { status: proposed.response.status, body: await proposed.response.json() };
    } finally {
      await env.DB.prepare("DROP TRIGGER review_audit_write_fails").run();
    }
    // Nothing was recorded, so this is the store's failure, never a duplicate
    // the agent is told not to resend (`idempotency_conflict`).
    expect(answer).toEqual({
      status: 500,
      body: { error: "internal_error", requestId: expect.any(String) },
    });
    expect(await rows()).toEqual(before);
  });

  it("a proposal whose batch fails is internal_error on both transports, recorded once as failed", async () => {
    const count = async () =>
      (await env.DB.prepare(
        "SELECT (SELECT count(*) FROM decision_revisions) AS decisions,(SELECT count(*) FROM entity_relations) AS relations",
      ).first<{ decisions: number; relations: number }>())!;
    const before = await count();
    const body = (reason: string) => ({
      kind: "same_account",
      from: `source_account:${sourceAccounts[0]}`,
      to: `source_account:${sourceAccounts[1]}`,
      evidenceRefs: [`fetch_artifact:${artifactId}`],
      reason,
      method: "ai",
    });
    // The relation insert, the batch's second statement, raises: the
    // decision before it is rolled back, and the audit log itself still works.
    await env.DB.prepare(
      "CREATE TRIGGER review_relation_write_fails BEFORE INSERT ON entity_relations BEGIN SELECT RAISE(ABORT,'synthetic_relation_failure'); END",
    ).run();
    let answers: { path: string; requestId: string; status: number; text: string }[];
    try {
      const http = await call("/api/agent/v1/reconcile.propose", {
        subject: AGENT,
        body: body("synthetic proposal whose batch fails over http"),
      });
      const mcp = await call("/mcp", {
        via: "mcp",
        subject: AGENT,
        headers: MCP_HEADERS,
        body: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "kogane.reconcile.propose",
            arguments: body("synthetic proposal whose batch fails over mcp"),
          },
        },
      });
      answers = [];
      for (const [path, sent] of [
        ["agent-http", http],
        ["mcp", mcp],
      ] as const)
        answers.push({
          path,
          requestId: sent.requestId,
          status: sent.response.status,
          text: await sent.response.text(),
        });
    } finally {
      await env.DB.prepare("DROP TRIGGER review_relation_write_fails").run();
    }
    for (const answer of answers) {
      expect(answer.status, answer.path).toBe(500);
      expect(answer.text, answer.path).not.toContain("synthetic_relation_failure");
      expect(JSON.parse(answer.text), answer.path).toEqual({
        error: "internal_error",
        requestId: answer.requestId,
      });
      expect(
        (await recordsOf(answer.requestId)).map((row) => [
          row["path"],
          row["operation"],
          row["result"],
          row["result_code"],
        ]),
        answer.path,
      ).toEqual([[answer.path, "reconcile.propose", "failed", "internal_error"]]);
    }
    expect(await count()).toEqual(before);
  });
});

describe("daily caps", () => {
  async function seedDay(principal: string, result: "read" | "refused", count: number) {
    const now = new Date().toISOString();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?3)
       INSERT INTO audit_records(audit_id,recorded_at,path,subject,principal,principal_kind,operation,risk_class,step,result,result_code,correlation_id,refs_json,diff_json)
       SELECT 'aud_'||printf('%08x',i)||'-0000-4000-8000-'||printf('%012x',?4),?5,'agent-http',?1,?1,'agent','capabilities','R0','call',?2,
         CASE WHEN ?2='refused' THEN 'evidence_restricted' END,'00000000-0000-4000-8000-000000000000','[]',
         CASE WHEN ?2='read' THEN '{"kind":"read","rows":1,"truncated":false}' ELSE '{"kind":"none"}' END FROM n`,
    )
      .bind(principal, result, count, result === "read" ? 1 : 2, now)
      .run();
  }

  it("past the read and refusal caps the answer is unchanged and only the day's counter moves", async () => {
    const capped = "capped-agent@synthetic.test";
    await seedDay(capped, "read", AUDIT_DAILY_CAPS.read);
    await seedDay(capped, "refused", AUDIT_DAILY_CAPS.refused);
    const environment = {};
    const served = await call("/api/agent/v1/capabilities", {
      subject: capped,
      body: {},
      environment,
    });
    expect(served.response.status).toBe(200);
    expect(await recordsOf(served.requestId)).toEqual([]);
    const refused = await call("/api/agent/v1/explain", {
      subject: capped,
      body: { ref: PROVIDER_TEXT },
      environment,
    });
    expect(refused.response.status).toBe(400);
    expect(await recordsOf(refused.requestId)).toEqual([]);
    expect(
      (
        await env.DB.prepare(
          "SELECT path,result,count FROM audit_overflow_counters WHERE principal=? ORDER BY result",
        )
          .bind(capped)
          .all()
      ).results,
    ).toEqual([
      { path: "agent-http", result: "read", count: 1 },
      { path: "agent-http", result: "refused", count: 1 },
    ]);
  });
});

describe("the operator's read and the never-recorded list", () => {
  it("serves the whole store to the operator only, filtered before its limit", async () => {
    expect((await call("/api/v2/audit", { subject: AGENT })).response.status).toBe(403);
    expect((await call("/api/v2/audit?bogus=1")).response.status).toBe(400);
    expect((await call("/api/v2/audit?result=nope")).response.status).toBe(400);
    const page = await call("/api/v2/audit?result=refused");
    expect(page.response.status).toBe(200);
    const body = (await page.response.json()) as {
      schemaVersion: string;
      records: { result: string }[];
      cursor: string | null;
    };
    expect(body.schemaVersion).toBe("kogane-audit-page-v1");
    // The 監査ログ page's own check accepts what the route serves.
    expect(validAuditPage(body)).toBe(true);
    expect(body.records.length).toBeGreaterThan(0);
    expect(body.records.length).toBeLessThanOrEqual(50);
    expect(body.records.every((record) => record.result === "refused")).toBe(true);
    expect(Object.keys(body).sort()).toEqual([
      "cursor",
      "next",
      "paging",
      "records",
      "schemaVersion",
    ]);
    // Reading the log is a page load: it is not recorded.
    expect(await recordsOf(page.requestId)).toEqual([]);
    if (body.cursor !== null) {
      // A cursor of other filters is the paging family's mismatch (ADR 0128).
      const stale = await call(`/api/v2/audit?result=read&cursor=${body.cursor}`);
      expect(stale.response.status).toBe(400);
      expect(await stale.response.json()).toMatchObject({
        error: "cursor_mismatch",
        mustMatch: ["operation", "path", "principalKind", "result", "from", "to"],
      });
    }
  });

  // The filters are top-level arguments (ADR 0128, amendment of 2026-11-22):
  // the old nested `filters` is refused by name, whatever it holds.
  it("refuses a `__proto__` filter on the route, and the old nested `filters` on the agent route and MCP alike", async () => {
    const route = await call("/api/v2/audit?__proto__=x");
    expect(route.response.status).toBe(400);
    expect(await route.response.json()).toMatchObject({ error: "invalid_query" });
    // JSON.parse keeps `__proto__` as an own key, as a client's body does.
    for (const sent of [
      '{"filters":{"__proto__":"x"}}',
      '{"filters":{"operation":"capabilities"}}',
      '{"filters":{},"operation":"capabilities"}',
    ]) {
      const agent = await call("/api/agent/v1/audit.search", { rawBody: sent });
      expect({ sent, status: agent.response.status }).toEqual({ sent, status: 400 });
      expect(await agent.response.json()).toMatchObject({
        error: "invalid_request",
        refs: ["filters"],
      });
      const tool = await call("/mcp", {
        via: "mcp",
        headers: MCP_HEADERS,
        rawBody: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"kogane.audit.search","arguments":${sent}}}`,
      });
      const message = (await tool.response.json()) as {
        result: { isError?: boolean; structuredContent: unknown };
      };
      expect(message.result.isError).toBe(true);
      expect(message.result.structuredContent).toMatchObject({
        error: "invalid_request",
        refs: ["filters"],
      });
    }
  });

  it("refuses a filter key named after an Object.prototype member, never resolving it", async () => {
    for (const key of ["constructor", "toString", "hasOwnProperty"]) {
      const route = await call(`/api/v2/audit?${key}=x`);
      expect({ key, status: route.response.status }).toEqual({ key, status: 400 });
      expect(await route.response.json()).toMatchObject({ error: "invalid_query" });
      const sent = `{"${key}":"x"}`;
      const agent = await call("/api/agent/v1/audit.search", { rawBody: sent });
      expect({ key, status: agent.response.status }).toEqual({ key, status: 400 });
      const refused = await agent.response.json();
      expect(refused).toMatchObject({ error: "invalid_request" });
      const tool = await call("/mcp", {
        via: "mcp",
        headers: MCP_HEADERS,
        rawBody: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"kogane.audit.search","arguments":${sent}}}`,
      });
      const message = (await tool.response.json()) as {
        result: { isError?: boolean; structuredContent: unknown };
      };
      expect({ key, isError: message.result.isError }).toEqual({ key, isError: true });
      expect(message.result.structuredContent).toEqual(refused);
    }
  });

  it("judges the top-level filters as the route judges its query string", async () => {
    // A value outside the closed vocabulary is the schema's, naming the argument.
    const outside = await call("/api/agent/v1/audit.search", { body: { path: "nope" } });
    expect(outside.response.status).toBe(400);
    expect(await outside.response.json()).toMatchObject({
      error: "invalid_request",
      refs: ["path"],
    });
    // A day outside the calendar, or a range that ends before it starts, is
    // the route's `invalid_query` on both.
    for (const [query, body] of [
      ["from=2026-02-30", { from: "2026-02-30" }],
      ["from=2026-11-23&to=2026-11-22", { from: "2026-11-23", to: "2026-11-22" }],
    ] as const) {
      const route = await call(`/api/v2/audit?${query}`);
      expect({ query, status: route.response.status }).toEqual({ query, status: 400 });
      expect(await route.response.json()).toMatchObject({ error: "invalid_query" });
      const agent = await call("/api/agent/v1/audit.search", { body });
      expect({ query, status: agent.response.status }).toEqual({ query, status: 400 });
      expect(await agent.response.json()).toMatchObject({ error: "invalid_query" });
    }
  });

  // The day filter reads Asia/Tokyo calendar days over the stored UTC
  // instants (ADR 0128, amendment of 2026-11-22).
  it("reads a day filter of 2026-11-22 as 2026-11-21T15:00Z up to 2026-11-22T15:00Z on the route, the agent route and MCP", async () => {
    const operation = "tokyo-day.probe";
    const instants = [
      "2026-11-21T14:59:59.999Z",
      "2026-11-21T15:00:00.000Z",
      "2026-11-22T14:59:59.999Z",
      "2026-11-22T15:00:00.000Z",
    ];
    for (const [index, at] of instants.entries())
      await env.DB.prepare(
        `INSERT INTO audit_records(audit_id,recorded_at,path,subject,principal,principal_kind,operation,risk_class,step,result,correlation_id,refs_json,diff_json)
         VALUES (?1,?2,'ui',?3,?3,'human',?4,'R0','call','read','00000000-0000-4000-8000-000000000000','[]','{"kind":"none"}')`,
      )
        .bind(`aud_0000000${index}-0000-4000-8000-0000000000aa`, at, OPERATOR, operation)
        .run();
    const inside = ["2026-11-22T14:59:59.999Z", "2026-11-21T15:00:00.000Z"];
    const recorded = (body: unknown) =>
      (body as { records: { recordedAt: string }[] }).records.map((record) => record.recordedAt);
    const route = await call(`/api/v2/audit?operation=${operation}&from=2026-11-22&to=2026-11-22`);
    expect(route.response.status).toBe(200);
    expect(recorded(await route.response.json())).toEqual(inside);
    const filters = { operation, from: "2026-11-22", to: "2026-11-22" };
    const agent = await call("/api/agent/v1/audit.search", { body: filters });
    expect(agent.response.status).toBe(200);
    const answer = await agent.response.json();
    expect(recorded(answer)).toEqual(inside);
    const tool = await call("/mcp", {
      via: "mcp",
      headers: MCP_HEADERS,
      rawBody: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "kogane.audit.search", arguments: filters },
      }),
    });
    const message = (await tool.response.json()) as {
      result: { isError?: boolean; structuredContent: unknown };
    };
    expect(message.result.isError).not.toBe(true);
    expect(recorded(message.result.structuredContent)).toEqual(inside);
    // One bound alone: `from` starts at 15:00Z of the day before, `to` ends
    // at 15:00Z of its own day.
    const from = await call(`/api/v2/audit?operation=${operation}&from=2026-11-22`);
    expect(recorded(await from.response.json())).toEqual(["2026-11-22T15:00:00.000Z", ...inside]);
    const to = await call(`/api/v2/audit?operation=${operation}&to=2026-11-21`);
    expect(recorded(await to.response.json())).toEqual(["2026-11-21T14:59:59.999Z"]);
  });

  // The SDK reads `params.arguments` as a record, which drops a top-level
  // `__proto__` key; `handleMcp` hands the tool the arguments as sent.
  it("refuses a top-level `__proto__` argument on /mcp as the agent route and any unknown key", async () => {
    const message = (id: number, args: string) =>
      `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"kogane.audit.search","arguments":${args}}}`;
    const modern = (id: number, args: string) =>
      `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"kogane.audit.search","arguments":${args},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"synthetic-client","version":"0"},"io.modelcontextprotocol/clientCapabilities":{}}}}`;
    const MODERN_HEADERS = {
      ...MCP_CLIENT_HEADERS,
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "kogane.audit.search",
    };
    type Answer = { id: number; result: { isError?: boolean; structuredContent: unknown } };
    const mcpCall = async (rawBody: string, headers: Record<string, string> = MCP_HEADERS) => {
      const tool = await call("/mcp", { via: "mcp", headers, rawBody });
      expect(tool.response.status).toBe(200);
      return {
        answer: (await tool.response.json()) as Answer | Answer[],
        records: (await recordsOf(tool.requestId)).map(brief),
      };
    };
    // Any other unknown key, in each revision: what the tool answers on /mcp,
    // and what it records.
    const eras = [
      [message, MCP_HEADERS],
      [modern, MODERN_HEADERS],
    ] as const;
    const unknown = [];
    for (const [frame, headers] of eras)
      unknown.push(await mcpCall(frame(1, '{"unknown":"x"}'), headers));
    const refused = (unknown[0]!.answer as Answer).result;
    expect(refused.isError).toBe(true);
    expect(unknown[0]!.records.length).toBeGreaterThan(0);
    for (const era of unknown) {
      expect((era.answer as Answer).result.isError).toBe(true);
      expect((era.answer as Answer).result.structuredContent).toEqual(refused.structuredContent);
      expect(era.records).toEqual(unknown[0]!.records);
    }
    for (const args of ['{"__proto__":"x"}', '{"__proto__":{"cursor":"x"}}']) {
      const agent = await call("/api/agent/v1/audit.search", { rawBody: args });
      expect({ args, status: agent.response.status }).toEqual({ args, status: 400 });
      expect(refused.structuredContent).toEqual(await agent.response.json());
      for (const [index, [frame, headers]] of eras.entries()) {
        const proto = await mcpCall(frame(1, args), headers);
        expect({ args, headers, answer: proto.answer }).toEqual({
          args,
          headers,
          answer: unknown[index]!.answer,
        });
        expect(proto.records).toEqual(unknown[index]!.records);
      }
    }
    // In a batch, the guarded call is refused and its neighbour answered as alone.
    const alone = ((await mcpCall(message(2, "{}"))).answer as Answer).result;
    expect(alone.isError).not.toBe(true);
    const batch = (await mcpCall(`[${message(1, '{"__proto__":"x"}')},${message(2, "{}")}]`))
      .answer as Answer[];
    expect(Object.fromEntries(batch.map((answer) => [answer.id, answer.result.isError]))).toEqual({
      1: true,
      2: alone.isError,
    });
    // A batch repeating the guarded call's id and tool runs neither as if the
    // key were absent: both are refused, each recorded as any unknown key is.
    const repeated = await mcpCall(`[${message(3, '{"__proto__":"x"}')},${message(3, "{}")}]`);
    expect(repeated.records).toEqual([...unknown[0]!.records, ...unknown[0]!.records]);
    // A call is never run with another call's arguments: a repeated id and
    // tool whose other arguments differ runs with its own, and a string id
    // is not the number it spells.
    const sorted = (records: unknown[]) => records.map((row) => JSON.stringify(row)).sort();
    const own = await mcpCall(message(5, '{"cursor":null}'));
    expect(((own.answer as Answer).result as { isError?: boolean }).isError).not.toBe(true);
    for (const rawBody of [
      `[${message(5, '{"__proto__":"x"}')},${message(5, '{"cursor":null}')}]`,
      `[${message(5, '{"cursor":null}')},${message(5, '{"__proto__":"x"}')}]`,
      `[${message(5, '{"cursor":null}').replace('"id":5', '"id":"5"')},${message(5, '{"__proto__":"x"}')}]`,
      `[${message(5, '{"__proto__":"x"}').replace('"id":5', '"id":"5"')},${message(5, '{"cursor":null}')}]`,
    ])
      expect({ rawBody, records: sorted((await mcpCall(rawBody)).records) }).toEqual({
        rawBody,
        records: sorted([...unknown[0]!.records, ...own.records]),
      });
    // A prototype member's name was never dropped, and stays refused.
    for (const key of ["constructor", "toString"])
      expect({
        key,
        result: ((await mcpCall(message(1, `{"${key}":"x"}`))).answer as Answer).result,
      }).toEqual({ key, result: refused });
    // The guard compares each call's arguments as JSON text, so a shape that
    // parses or prints unusually still answers as on the agent route, never
    // `internal_error`: a nested `__proto__` (the old `filters`, refused by
    // name), an escaped top-level one, duplicate keys (the last wins in both
    // parses), escapes and a lone surrogate, numbers that print otherwise
    // than sent, an integer-like key (ordered first in both objects), and
    // nesting as deep as the body bound allows.
    const deep = `${"[".repeat(32_400)}${"]".repeat(32_400)}`;
    for (const args of [
      '{"filters":{"__proto__":"x"}}',
      '{"filters":{"a":"b","__proto__":{"c":"d"}}}',
      String.raw`{"\u005f_proto__":"x"}`,
      '{"cursor":null,"cursor":"a"}',
      '{"__proto__":"x","__proto__":{"cursor":"y"}}',
      String.raw`{"cursor":"A\ud800"}`,
      '{"cursor":1.0}',
      '{"cursor":12345678901234567890}',
      '{"cursor":-0}',
      '{"cursor":null,"1":"x"}',
      `{"unknown":${deep}}`,
      `{"__proto__":"x","unknown":${deep}}`,
    ]) {
      const agent = await call("/api/agent/v1/audit.search", { rawBody: args });
      const { result } = (await mcpCall(message(7, args))).answer as Answer;
      expect({
        args: args.slice(0, 48),
        isError: result.isError === true,
        body: result.structuredContent,
      }).toEqual({
        args: args.slice(0, 48),
        isError: agent.response.status >= 400,
        body: await agent.response.json(),
      });
    }
  });

  it("answers a top-level `__proto__` argument as any unknown key on every listed tool", async () => {
    // Every tool this environment lists on /mcp, so a tool added later is
    // covered without naming it here.
    const listing = await call("/mcp", {
      via: "mcp",
      headers: MCP_HEADERS,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    const names = (
      (await listing.response.json()) as { result: { tools: { name: string }[] } }
    ).result.tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "kogane.audit.search",
        "kogane.accounts.history",
        "kogane.card-settlements.statements",
        "kogane.ops.collection.request",
      ]),
    );
    const answer = async (name: string, args: string) => {
      const tool = await call("/mcp", {
        via: "mcp",
        headers: MCP_HEADERS,
        rawBody: `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":${JSON.stringify(name)},"arguments":${args}}}`,
      });
      const message = (await tool.response.json()) as {
        result?: { isError?: boolean; structuredContent: unknown };
        error?: unknown;
      };
      return {
        status: tool.response.status,
        message,
        records: (await recordsOf(tool.requestId)).map(brief),
      };
    };
    for (const name of names) {
      const unknown = await answer(name, '{"zz_unknown":"x"}');
      expect({ name, isError: unknown.message.result?.isError }).toEqual({ name, isError: true });
      // A refusal that names the key names the key sent.
      const expected = JSON.parse(JSON.stringify(unknown).replaceAll("zz_unknown", "__proto__"));
      expect({ name, ...(await answer(name, '{"__proto__":"x"}')) }).toEqual({ name, ...expected });
    }
  });

  it("no record holds provider text, a token-shaped value or an amount", async () => {
    const rows = (await env.DB.prepare("SELECT * FROM audit_records").all()).results;
    expect(rows.length).toBeGreaterThan(10);
    // Audit and correlation ids and digests are random hex: masked, so the
    // amount's digits are found only where a record really carries them.
    const stored = maskRandomTokens(JSON.stringify(rows));
    for (const needle of NEEDLES) expect(stored).not.toContain(needle);
  });
});
