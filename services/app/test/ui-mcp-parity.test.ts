// UI/MCP parity guards (ADR 0081, point 4).
//
// 1. Every catalogue operation on the `ui` path is also on `mcp`, and its tool
//    is published in the MCP tool list, unless it is R4.
// 2. Every API route the web UI reads has an MCP read, through the explicit
//    route-to-tool map below, and every other published read tool is mapped
//    or listed, so a tool that closes a route gap cannot leave it listed.
// 3. Every change kind the lifecycle plans (the confirmation page's
//    `command.*` operations: card settlement accept, withdraw and reject, the
//    ownership review, identity) is one `kogane_command_plan` accepts and one
//    `kogane_command_approve` and `.commit` decide, so guard 1's `command.*`
//    entries cover every kind a screen can decide. It runs the gates
//    themselves (the App's decision capability, the delegated envelope, the
//    Processor's command route and the writer's family check), never a list
//    beside them, so a family one gate accepts and another refuses fails.
//
// ADR 0081 point 2 (no SQL in MCP adapters) is guarded by
// `tests/mcp-tools-no-sql.test.ts`.
//
// Each guard has an allow-list of the gaps known when it landed
// (2026-11-07). A gap's fix removes its entry: a listed gap that is no longer
// a gap fails here too, so the lists only shrink. Adding an entry is a
// regression of ADR 0081 and needs the owner's agreement in the PR.
//
// "Published" means published to an MCP client, which since ADR 0084 holds
// every agent capability and every operation over the whole store, on a
// deployment with every flag on. A tool missing from that list exists for
// nobody.
import { env } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/worker";
import { CONTINUATION_INPUTS, PAGING_WAITING, PAGING_WALKED } from "./paging-registry";
import { HOLDING_CHANGE_STATUSES } from "../../../packages/domain/src/holdings-change.ts";
import { HOLDINGS_CHANGE_SUMMARY_PAGE_SIZES } from "../../../packages/domain/src/holdings-change-summary.ts";
import { MEASURE_VIEWS } from "../../../packages/observation-shared/src/api-schema.ts";
import { VALUE_STATUSES } from "../../../packages/domain/src/values.ts";
import {
  OPERATION_CATALOGUE,
  type OperationName,
} from "../../../packages/application/src/operation-path/catalogue.ts";
import {
  CHANGE_KINDS,
  delegatedCan,
  delegatedCommandFamilyAllowed,
  ECONOMIC_EVENT_PLANNERS,
  executionFor,
  isCardReviewKind,
  isEconomicEventKind,
  processorCall,
  resolveDelegation,
  REVIEW_PLANNERS,
  REWARD_EXPIRY_SUMMARY_BUCKET_LINES,
  REWARD_EXPIRY_SUMMARY_DISPLAY_LINES,
  REWARD_EXPIRY_WINDOW_ROW_BOUND,
  operationOfTool,
  toolName,
} from "../../../packages/application/src/index";
import { REWARD_EXPIRY_LEFT_OUT_REASONS } from "../../../packages/observation-shared/src/reward-contract.ts";
import {
  delegatedDecisionAllowed,
  delegatedPlanAllowed,
} from "../../processor/src/change-commands";
import { DELEGATED_COMMAND_TOOLS } from "../src/delegated-command-tools";
import {
  decisionCapabilityFor,
  EXECUTABLE_DECISION_CAPABILITIES,
} from "../src/delegated-decision-tools";
import { MCP_CLIENT_HEADERS } from "./mcp-headers";
import { routeServes, uiApiPatterns } from "./ui-routes";
import { READ_MCP_TOOLS } from "../src/read-tools";
import {
  CARD_DEBIT_ACCOUNT_ANSWER_CODES,
  CARD_DEBIT_ACCOUNT_UNKNOWN_REASONS,
  STATED_ABSENT_REASONS,
} from "../../../packages/domain/src/card-debit-account-answer";
import {
  SETTLEMENT_DEBIT_DATE_REASONS,
  STATEMENT_DUE_DATE_REASONS,
} from "../../../packages/domain/src/card-settlement";
import {
  COVERS_UNKNOWN_REASONS,
  NOT_LISTED_REASONS,
  UPCOMING_BILL_NOTES,
} from "../../../packages/domain/src/card-upcoming-bills";

// ── 1. catalogue operations on `ui` ──────────────────────────────────────

/** Catalogue operations on `ui` with no published MCP tool yet, and why. */
const OPERATION_GAPS: Readonly<Partial<Record<OperationName, string>>> = {};

/** Catalogue entries on `ui` that are records, not operations anyone calls. */
const NOT_OPERATIONS: Readonly<Partial<Record<OperationName, string>>> = {
  "audit.overflow": "the Processor's daily aggregate of capped audit records; no tool by design",
};

// ── 2. UI read routes ────────────────────────────────────────────────────

/**
 * UI read routes and the MCP tools that read the same service. A route's
 * `:name` segments are parameters.
 */
const READ_ROUTE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  "/api/v2/economic-readiness": ["kogane_economic-readiness_read"],
  "/api/v2/query": ["kogane_financial_query", "kogane_context_open"],
  "/api/identity/instrument-candidates": ["kogane_instruments_candidates"],
  "/api/identity/account-candidates": ["kogane_accounts_candidates"],
  "/api/identity/account-history": ["kogane_accounts_history"],
  "/api/identity/instrument-history": ["kogane_instruments_history"],
  "/api/identity/instrument-coverage": ["kogane_instruments_coverage"],
  "/api/v2/card-purchases": ["kogane_purchases_explain"],
  "/api/v2/reported-state": ["kogane_reported-state_read"],
  "/api/v2/reconstructed-state": ["kogane_reconstructed-state_read"],
  // The 振替・売買の記録 page: one kind of recorded event at a time (ADR 0081,
  // amendment of 2026-12-24).
  "/api/v2/activity": ["kogane_events_read"],
  "/api/v2/audit": ["kogane_audit_search"],
  // The ホーム page's 最近の変化 panel: what was recorded since an instant,
  // per source, from `readChangesSince` (ADR 0127 and its 2026-11-20 amendment).
  "/api/v2/changes": ["kogane_changes_since"],
  "/api/v2/reconciliation/card-statements-unmatched": ["kogane_card-settlements_unmatched"],
  "/api/v2/reconciliation/card-debit-accounts": ["kogane_card-settlements_debit-accounts"],
  "/api/v2/decisions/pending": ["kogane_decisions_pending"],
  "/api/v2/reconciliation/card-settlements": ["kogane_card-settlements_read"],
  "/api/v2/reconciliation/card-settlements/ownership": ["kogane_card-settlements_ownership"],
  "/api/v2/reconciliation/card-settlements/statements": ["kogane_card-settlements_statements"],
  // UI read pages (src/page-read-tools.ts): each the route's own reader.
  "/api/identity/connections": ["kogane_identity_read"],
  "/api/identity/accounts": ["kogane_identity_read"],
  "/api/identity/account-list": ["kogane_identity_read"],
  "/api/identity/instruments": ["kogane_identity_read"],
  "/api/identity/coverage": ["kogane_identity_read"],
  "/api/meta": ["kogane_store_read"],
  "/api/overview": ["kogane_store_read"],
  "/api/filter-options": ["kogane_store_read"],
  "/api/transactions": ["kogane_observations_list"],
  "/api/balances": ["kogane_observations_list"],
  "/api/positions": ["kogane_observations_list"],
  "/api/artifacts": ["kogane_observations_list"],
  "/api/artifacts/:id": ["kogane_observations_get"],
  "/api/observations/:kind/:id": ["kogane_observations_get"],
  "/api/v2/balances/latest": ["kogane_balances_read"],
  "/api/v2/balances/history": ["kogane_balances_read"],
  "/api/v2/rewards/holdings": ["kogane_rewards_read"],
  "/api/v2/rewards/expiry": ["kogane_rewards_read"],
  "/api/v2/reported-holdings-change": ["kogane_reported-holdings-change_read"],
  "/api/v2/asset-value": ["kogane_asset-value_read"],
  // The 損益の推移 page: the weekly points, and the dividends and sales.
  "/api/v2/portfolio-valuations": ["kogane_portfolio-valuations_read"],
  "/api/v2/bitcoin-gains": ["kogane_bitcoin-gains_read"],
  "/api/v2/holding-gains": ["kogane_holding-gains_read"],
  "/api/v2/investment-income": ["kogane_investment-income_read"],
  "/api/v2/reports": ["kogane_reports_read"],
  "/api/v2/reports/:id": ["kogane_reports_read"],
  "/api/v2/reports/:id/explanation": ["kogane_reports_read"],
  "/api/collection-quality": ["kogane_collection-quality_read"],
  "/api/collection-quality/:source": ["kogane_collection-quality_read"],
  "/api/collection-quality/:source/accounts": ["kogane_collection-quality_read"],
  "/api/evidence/v1/meta": ["kogane_evidence_read"],
  "/api/evidence/v1/sources/:source/runs": ["kogane_evidence_read"],
  "/api/evidence/v1/runs/:run/artifacts": ["kogane_evidence_read"],
  "/api/evidence/v1/runs/:run/artifacts/:artifact": ["kogane_evidence_read"],
  // The jobs and leases, and the maintenance windows.
  "/api/ops/v1/schedules": ["kogane_schedules_read", "kogane_schedules_maintenance_read"],
  "/api/raw/:sha256": ["kogane_evidence_raw_read"],
  "/api/evidence/v1/runs/:run/artifacts/:artifact/raw": ["kogane_evidence_raw_read"],
  // The 依頼の一覧 page: one page of every principal's requests, from
  // `listOperations` (ADR 0086 and its 2026-11-18 amendment).
  "/api/ops/v1/operations": ["kogane_ops_operation_list"],
  // The 依頼の経過 page: one operation's receipt, `execution` block included,
  // from `readOperation`, whichever principal requested it (ADR 0086).
  "/api/ops/v1/operations/:id": ["kogane_ops_operation_get"],
};

/** UI read routes with no MCP read yet, and what the UI reads there. */
const READ_ROUTE_GAPS: Readonly<Record<string, string>> = {
  // Report export.
  "/api/v2/reports/:id/export":
    "a report's export download; not served over MCP (ADR 0072 amendment 2026-11-07: kogane_reports_read returns the report itself)",
};

/**
 * Published tools that are neither a `ui` operation (guard 1) nor mapped from
 * a UI read route above, and why. A new read tool must be mapped or listed
 * here, so a tool that closes a gap above cannot leave the gap listed.
 */
const TOOLS_WITHOUT_UI_ROUTE: Readonly<Record<string, string>> = {
  kogane_capabilities: "the grant and the store capabilities; /api/meta is kogane_store_read",
  kogane_explain: "an evidence graph of one ref; the observation detail is kogane_observations_get",
  kogane_reconcile_propose: "an agent's relation proposal; no screen offers it",
  kogane_audit_get:
    "one audit record by id (readAuditRecordForGrant); the audit page reads pages only (readAuditPage, kogane_audit_search)",
};

/** Paths the UI names that are not read routes. */
const NOT_READ_ROUTES: Readonly<Record<string, string>> = {
  "/api/command/v1": "the change lifecycle's path prefix constant",
  "/api/command/v1/:operation": "POST only: the catalogue's command.* operations (guard 1)",
  "/api/ops/v1/collections":
    "POST only: ops.collection.request (guard 1), the schedules page's 収集を依頼",
  "/api/evidence/v1": "the evidence browser's path prefix constant",
};

// ── the widest published tool list ───────────────────────────────────────

const OWNER = "owner-parity-synthetic";
const APP_AUD = "fixture-browser-audience";
const MCP_AUD = "fixture-mcp-audience";
const ISSUER = "https://parity-test.cloudflareaccess.com";
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: { keys: unknown[] };

beforeAll(async () => {
  keys = await generateKeyPair("RS256", { extractable: true });
  jwks = {
    keys: [{ ...(await exportJWK(keys.publicKey)), kid: "fixture", alg: "RS256", use: "sig" }],
  };
});
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${ISSUER}/cdn-cgi/access/certs`) return new Response(JSON.stringify(jwks));
      throw new Error("unexpected external request");
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function widestConfiguration(): Record<string, unknown> {
  // Since ADR 0084 every MCP client holds every agent capability and every
  // operation over the whole store; nothing configures it.
  return {
    ACCESS_ISSUER: ISSUER,
    ACCESS_AUDIENCE: APP_AUD,
    ACCESS_MCP_AUDIENCE: MCP_AUD,
    OPERATOR_SUBJECTS: JSON.stringify([OWNER]),
    COMMANDS_ENABLED: "true",
    OPS_API_ENABLED: "true",
    SCHEDULES_ENABLED: "true",
    // Listing a tool calls no Processor; a call would fail loudly here.
    PIPELINE: {
      fetch: vi.fn(async () => {
        throw new Error("unexpected Processor call");
      }),
    },
  };
}

async function publishedDefinitions(): Promise<{ name: string; description: string }[]> {
  const assertion = await new SignJWT({ type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(ISSUER)
    .setAudience(MCP_AUD)
    .setSubject(OWNER)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(keys.privateKey);
  const response = await worker.fetch(
    new Request("https://fixture.test/mcp", {
      method: "POST",
      headers: {
        ...MCP_CLIENT_HEADERS,
        "mcp-protocol-version": "2025-11-25",
        "cf-access-jwt-assertion": assertion,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    { ...env, ...widestConfiguration() } as Env,
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { tools: { name: string; description: string }[] };
  };
  return body.result.tools;
}

async function publishedTools(): Promise<Set<string>> {
  return new Set((await publishedDefinitions()).map((tool) => tool.name));
}

// ── the guards ───────────────────────────────────────────────────────────

describe("catalogue operations on ui are published on mcp (ADR 0081, point 4)", () => {
  const onUi = (Object.keys(OPERATION_CATALOGUE) as OperationName[]).filter((name) => {
    const entry = OPERATION_CATALOGUE[name];
    return (
      (entry.paths as readonly string[]).includes("ui") &&
      !(entry.risk as readonly string[]).every((risk) => risk === "R4") &&
      !Object.hasOwn(NOT_OPERATIONS, name)
    );
  });

  it("lists only ui entries as records", () => {
    for (const name of Object.keys(NOT_OPERATIONS) as OperationName[])
      expect(OPERATION_CATALOGUE[name].paths).toContain("ui");
  });

  it("the widest tool list is the one the guards compare against", async () => {
    // A sanity floor: a misconfigured fixture that publishes only the six
    // base tools would make every guard below vacuous or wrong.
    const tools = await publishedTools();
    for (const name of [
      "kogane_command_plan",
      "kogane_command_approve",
      "kogane_ops_collection_request",
      "kogane_schedules_job_update",
      "kogane_schedules_maintenance_update",
      "kogane_purchases_explain",
      "kogane_reconstructed-state_read",
      "kogane_audit_search",
    ])
      expect(tools).toContain(name);
  });

  it("every published name is its operation's, in characters every client takes", async () => {
    const names = (await publishedDefinitions()).map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      // No dot: some clients refuse a tool whose name has one (ADR 0047,
      // amendment 2026-12-27). The Portal puts `kogane_` in front.
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,57}$/u);
      expect(toolName(operationOfTool(name) ?? ""), name).toBe(name);
    }
  });

  it("every ui operation lists mcp and has a published tool, except the known gaps", async () => {
    const tools = await publishedTools();
    const missing = onUi.filter(
      (name) =>
        !(OPERATION_CATALOGUE[name].paths as readonly string[]).includes("mcp") ||
        !tools.has(toolName(name)),
    );
    expect(missing.filter((name) => !Object.hasOwn(OPERATION_GAPS, name))).toEqual([]);
    // A fixed gap leaves the list in the same PR.
    expect(Object.keys(OPERATION_GAPS).sort()).toEqual([...missing].sort());
  });
});

describe("UI read routes have an MCP read (ADR 0081, point 4)", () => {
  it("serves the カード照合 page's 次回の引落 view as the debit-accounts tool's one view", async () => {
    // The page reads `?view=upcoming` of the mapped route (ADR 0114's
    // 2026-11-19 amendment); the tool takes the same view, and nothing else.
    const route = "/api/v2/reconciliation/card-debit-accounts";
    const tool = "kogane_card-settlements_debit-accounts";
    expect(READ_ROUTE_TOOLS[route]).toEqual([tool]);
    expect([...uiApiPatterns().keys()].some((pattern) => routeServes(route, pattern))).toBe(true);
    const schema = READ_MCP_TOOLS.find((entry) => entry.name === tool)!.inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties)).toEqual(["view"]);
    expect(JSON.stringify(schema.properties["view"])).toContain('"upcoming"');
    const published = (await publishedDefinitions()).find((entry) => entry.name === tool)!;
    for (const term of [
      "次回の引落",
      "?view=upcoming",
      "covers",
      "institutionTotal",
      "atLeastBills",
      "other_debits_not_modelled",
    ])
      expect(published.description).toContain(term);
    // The condensed description still names every closed code of both views.
    for (const code of [
      ...STATED_ABSENT_REASONS,
      ...CARD_DEBIT_ACCOUNT_ANSWER_CODES,
      ...CARD_DEBIT_ACCOUNT_UNKNOWN_REASONS,
      ...COVERS_UNKNOWN_REASONS,
      ...NOT_LISTED_REASONS,
      ...UPCOMING_BILL_NOTES,
      // A null date's reason, and the field that carries it (INV05).
      ...STATEMENT_DUE_DATE_REASONS,
      ...SETTLEMENT_DEBIT_DATE_REASONS,
      "paymentDateReason",
      "debitDateReason",
    ])
      expect(published.description, code).toContain(code);
  });

  it("publishes the self-contained account catalogue and named-capture freshness contract", async () => {
    expect(READ_ROUTE_TOOLS["/api/collection-quality/:source/accounts"]).toEqual([
      "kogane_collection-quality_read",
    ]);
    const tool = (await publishedDefinitions()).find(
      (entry) => entry.name === "kogane_collection-quality_read",
    )!;
    for (const term of [
      "freshnessAsOf",
      "named capture",
      "providerLinkErrors",
      "providerLinksCapturedAt",
      "providerLinkUpdates",
      "uncollectedUse",
      "directJob",
      "lastFetchedAt",
      "independent of standing",
      "dataTypesVersion",
      "providerTypes",
      "provider-data-types-v1",
    ])
      expect(tool.description).toContain(term);
  });
  it("names the overview summary's byte budget, what it trims, and its refusal", async () => {
    const tool = (await publishedDefinitions()).find(
      (entry) => entry.name === "kogane_store_read",
    )!;
    expect(tool.description.length).toBeLessThanOrEqual(2048);
    for (const term of [
      "8,192 bytes",
      "`sourcesOmitted`",
      "`moreFailureCodes`",
      "`budget.trimmed`",
      "every status keeps every code",
      "413 result_limit_exceeded",
      "`retryWith",
    ])
      expect(tool.description).toContain(term);
  });

  it("publishes the holdings change's details, closed statuses and cursor codes (ADR 0075, 2026-11-19)", async () => {
    expect(READ_ROUTE_TOOLS["/api/v2/reported-holdings-change"]).toEqual([
      "kogane_reported-holdings-change_read",
    ]);
    const tool = (await publishedDefinitions()).find(
      (entry) => entry.name === "kogane_reported-holdings-change_read",
    )!;
    expect(tool.description.length).toBeLessThanOrEqual(2048);
    for (const term of [
      "`detail`",
      "`summary` (default)",
      "`full`",
      ...HOLDING_CHANGE_STATUSES.map((status) => `\`${status}\``),
      "`unchanged`",
      "`quantityStatus`",
      ...VALUE_STATUSES.filter((status) => status !== "exact").map((status) => `\`${status}\``),
      "`reasonCounts`",
      "`containers`",
      "`nextCursor`",
      "`cursor_mismatch`",
      "`context_expired`",
      "`invalid_cursor`",
      "`contextId`",
      "kogane_observations_get",
      ...HOLDINGS_CHANGE_SUMMARY_PAGE_SIZES.map(String),
      "not-computed",
    ])
      expect(tool.description, term).toContain(term);
  });

  it("names the reward expiry window, its summary and every closed code they answer", async () => {
    const tool = (await publishedDefinitions()).find(
      (entry) => entry.name === "kogane_rewards_read",
    )!;
    expect(tool.description.length).toBeLessThanOrEqual(2048);
    for (const term of [
      "`from`",
      "`before`",
      "Asia/Tokyo",
      "`detail: summary`",
      // Without `from` or `before` nothing is windowed: `from` is not today then.
      "with neither there is no window",
      `earliest ${String(REWARD_EXPIRY_SUMMARY_BUCKET_LINES)} bucket lines`,
      `up to ${String(REWARD_EXPIRY_SUMMARY_DISPLAY_LINES)} provider-displayed portions`,
      `${REWARD_EXPIRY_WINDOW_ROW_BOUND.toLocaleString("en-US")} rows`,
      "cursor_mismatch",
      "invalid_date",
      "invalid_date_range",
      "result_limit_exceeded",
      "not-exact",
      ...REWARD_EXPIRY_LEFT_OUT_REASONS,
    ])
      expect(tool.description).toContain(term);
  });
  const routes = [
    ...Object.keys(READ_ROUTE_TOOLS),
    ...Object.keys(READ_ROUTE_GAPS),
    ...Object.keys(NOT_READ_ROUTES),
  ];

  it("lists each route once", () => {
    expect(new Set(routes).size).toBe(routes.length);
  });

  it("every API path the UI names is a listed route", () => {
    const unlisted = [...uiApiPatterns()]
      .filter(([pattern]) => !routes.some((route) => routeServes(route, pattern)))
      .map(([pattern, files]) => `${pattern} (${files.join(", ")})`);
    expect(unlisted).toEqual([]);
  });

  it("every listed route is one the UI names", () => {
    const patterns = [...uiApiPatterns().keys()];
    expect(routes.filter((route) => !patterns.some((p) => routeServes(route, p)))).toEqual([]);
  });

  it("every other published tool is mapped from a UI route or listed", async () => {
    const tools = await publishedTools();
    const mapped = new Set(Object.values(READ_ROUTE_TOOLS).flat());
    const uiOperation = (tool: string) => {
      const name = operationOfTool(tool);
      return name !== null && (OPERATION_CATALOGUE[name].paths as readonly string[]).includes("ui");
    };
    expect([...tools].filter((tool) => !mapped.has(tool) && !uiOperation(tool)).sort()).toEqual(
      Object.keys(TOOLS_WITHOUT_UI_ROUTE).sort(),
    );
  });

  it("every mapped tool is published", async () => {
    const tools = await publishedTools();
    const unpublished = Object.entries(READ_ROUTE_TOOLS).flatMap(([route, names]) =>
      names.filter((name) => !tools.has(name)).map((name) => `${route} -> ${name}`),
    );
    expect(unpublished).toEqual([]);
  });
});

describe("one paging contract across the published tools (ADR 0128)", () => {
  it("keeps every published description within what a client shows, 2,048 characters", async () => {
    const long = (await publishedDefinitions())
      .filter((tool) => tool.description.length > 2048)
      .map((tool) => `${tool.name}: ${tool.description.length}`);
    expect(long).toEqual([]);
  });

  it("says where an identity release is planned and decided that it does not apply the rule (#1599)", async () => {
    const tools = new Map(
      (await publishedDefinitions()).map((tool) => [tool.name, tool.description]),
    );
    for (const name of [
      "kogane_command_plan",
      "kogane_command_simulate",
      "kogane_command_operation_get",
      "kogane_command_approve",
      "kogane_command_commit",
    ]) {
      const description = tools.get(name) ?? "";
      expect(description).toContain("policy:rule-at-next-identity-run");
      expect(description).toContain("A published receipt does not mean the rule was applied.");
      expect(description).not.toMatch(/re-?appl(y|ies|ied)/iu);
    }
  });

  it("classes every tool that takes a continuation argument as walked or waiting for its slice", async () => {
    const tools = (await publishedDefinitions()) as unknown as {
      name: string;
      description: string;
      inputSchema: { properties?: Record<string, unknown> };
    }[];
    const paged = tools
      .filter((tool) =>
        CONTINUATION_INPUTS.some((name) => Object.hasOwn(tool.inputSchema.properties ?? {}, name)),
      )
      .map((tool) => tool.name)
      .sort();
    const walked = Object.keys(PAGING_WALKED);
    const waiting = Object.keys(PAGING_WAITING);
    expect(walked.filter((name) => waiting.includes(name))).toEqual([]);
    expect(paged).toEqual([...walked, ...waiting].sort());
  });

  it("tells each converted tool's caller to continue by next.arguments", async () => {
    const tools = await publishedDefinitions();
    for (const name of Object.keys(PAGING_WALKED)) {
      const tool = tools.find((entry) => entry.name === name)!;
      expect(tool.description, name).toContain("`next.arguments`");
      expect(tool.description, name).toContain("`paging`");
    }
  });
});

describe("one name per selector across the published tools (ADR 0128, amendment 2026-11-22)", () => {
  /** Every named property of an input schema, at any depth, with its own schema. */
  function namedInputs(schema: unknown): [string, Record<string, unknown>][] {
    if (Array.isArray(schema)) return schema.flatMap(namedInputs);
    if (schema === null || typeof schema !== "object") return [];
    return Object.entries(schema).flatMap(([keyword, value]) =>
      keyword === "properties"
        ? [
            ...(Object.entries(value as object) as [string, Record<string, unknown>][]),
            ...Object.values(value as object).flatMap(namedInputs),
          ]
        : namedInputs(value),
    );
  }

  it("picks what a tool answers with `view` and the measure with `measure`, never another name", async () => {
    const tools = (await publishedDefinitions()) as unknown as {
      name: string;
      inputSchema: unknown;
    }[];
    const measured: string[] = [];
    for (const tool of tools)
      for (const [name, schema] of namedInputs(tool.inputSchema)) {
        expect(["collection", "page"], tool.name).not.toContain(name);
        const isMeasure = MEASURE_VIEWS.some((value) =>
          ((schema["enum"] ?? []) as readonly unknown[]).includes(value),
        );
        if (name === "view") expect(isMeasure, tool.name).toBe(false);
        if (name === "measure") {
          expect(schema["enum"], tool.name).toEqual([...MEASURE_VIEWS]);
          measured.push(tool.name);
        }
      }
    // Every tool whose rows have a measure, so the loop above saw them.
    expect(measured.sort()).toEqual([
      "kogane_balances_read",
      "kogane_context_open",
      "kogane_financial_query",
      "kogane_observations_list",
      "kogane_store_read",
    ]);
  });
});

describe("change kinds the lifecycle plans are decided over MCP (ADR 0081, point 1)", () => {
  // A kind is plannable once its planner exists; the card purchase review and
  // the economic-event kinds but the withdrawal (ADR 0154) are refused
  // `unsupported_semantics` to every caller until theirs is registered, so
  // they are not screen operations yet.
  const plannable = CHANGE_KINDS.filter((kind) =>
    isCardReviewKind(kind)
      ? REVIEW_PLANNERS[kind] !== undefined
      : isEconomicEventKind(kind)
        ? ECONOMIC_EVENT_PLANNERS[kind] !== undefined
        : true,
  );

  it("includes the card settlement decisions", () => {
    expect(plannable).toEqual(
      expect.arrayContaining([
        "card-settlement.accept",
        "card-settlement.withdraw",
        "card-settlement.reject",
        "relation.accept",
        "relation.reject",
      ]),
    );
  });

  it("kogane_command_plan publishes every plannable kind and the Processor plans it", () => {
    const plan = DELEGATED_COMMAND_TOOLS.find((tool) => tool.name === "kogane_command_plan")!;
    const kind = (plan.inputSchema as { properties: { kind: { enum: string[] } } }).properties.kind;
    expect(kind.enum).toEqual(expect.arrayContaining([...plannable]));
    // The command route refuses a delegated plan of a kind outside the
    // decidable families `unsupported_semantics`.
    expect(plannable.filter((k) => !delegatedPlanAllowed(k))).toEqual([]);
  });

  it("kogane_command_approve and .commit decide every plannable kind, at every gate", async () => {
    const resolution = await resolveDelegation({
      caller: { kind: "mcp-client", principal: "mcp-client:parity-guard" },
      now: new Date().toISOString(),
    });
    if (!resolution.ok) throw new Error(resolution.code);
    const principal = resolution.principal;
    const execution = executionFor(principal);
    const refused: string[] = [];
    for (const kind of plannable)
      for (const tool of ["approve", "commit"] as const) {
        const at = (gate: string) => refused.push(`${tool} ${kind}: ${gate}`);
        // App: the tool requires this capability of the plan's kind
        // (`operation_not_delegable` otherwise), the MCP authority must
        // hold it, and the tools are listed only to a holder of one of
        // EXECUTABLE_DECISION_CAPABILITIES.
        let capability: string | null = null;
        try {
          const required = decisionCapabilityFor(kind);
          delegatedCan(principal, required);
          capability = required;
        } catch {
          at("app capability");
        }
        if (
          capability !== null &&
          !(EXECUTABLE_DECISION_CAPABILITIES as readonly string[]).includes(capability)
        )
          at("app tool listing");
        // Processor: the command route's family check on the envelope the App sends.
        if (!delegatedDecisionAllowed(kind, execution.commandFamilies)) at("processor route");
        // Writer: approve()/commit()'s family attenuation on the confirmed call.
        const call = processorCall(
          {
            path: "mcp",
            correlationId: crypto.randomUUID(),
            delegatedExecution: {
              ...execution,
              idempotencyKey: "parity-guard",
              payloadDigest: "0".repeat(64),
              confirmsAuditId: `aud_${crypto.randomUUID()}`,
              confirmationDigest: `cfm_${"0".repeat(64)}`,
            },
          },
          `command.${tool}`,
          principal.id,
          "delegated",
        );
        if (!delegatedCommandFamilyAllowed(call, kind)) at("writer family");
      }
    expect(refused).toEqual([]);
  });
});
