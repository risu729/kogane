// OPERATION_CATALOGUE: the closed list of operations an audit record may name
// (ADR 0063 item 9, ADR 0064; plan section 6.3).
//
// This is the skeleton for the operations that exist today, on the paths that
// reach them today. Each entry says which risk classes the operation is
// recorded under (the first is its default), what its writer's own record
// says when the effect is applied (`applied`, `accepted`, or null for a read),
// what a successful call that wrote nothing is (`read`, or `replayed` when an
// earlier call already made the effect), which capability grades it today,
// and on which paths it exists. The handler of each operation is the existing
// service the adapter already calls; no operation is implemented twice.
// Delegated execution, prepare and confirm (ADR 0063, plan slice S3) reuse
// these entries through `delegation/execution.ts`.
//
// An agent tool is named after its operation by `toolName`; the operation name
// itself is what an audit record stores.
import type { AuditPath, RiskClass, SubjectPath } from "../audit/vocabulary.ts";
import type { DelegationCapability } from "../delegation/contract.ts";

export interface CatalogueEntry {
  /** The risk classes this operation may be recorded under; the first is the default. */
  risk: readonly [RiskClass, ...RiskClass[]];
  /** The writer's own record of an applied effect; null for an operation that writes nothing. */
  effect: "applied" | "accepted" | null;
  /** A successful call whose writer wrote nothing. */
  quiet: "read" | "replayed";
  /** The capability that grades the operation today (the change lifecycle's or the agent API's). */
  capability: string;
  /**
   * The capability an owner's delegation must hold for this operation on
   * `mcp` (ADR 0063). A call on `mcp` executes only for a resolved delegation
   * holding it and an installed adapter; otherwise it is refused at the
   * delegation gate and recorded.
   */
  delegation?: DelegationCapability;
  /** The paths the operation exists on today. */
  paths: readonly AuditPath[];
}

const UI_MCP: readonly SubjectPath[] = ["ui", "mcp"];
const AGENT: readonly SubjectPath[] = ["agent-http", "mcp"];
// The operations requests of docs/ops-api.md: the operator's HTTP routes, and
// on `/mcp` a delegated caller only (ADR 0063, `services/app/src/ops-tools.ts`),
// both over the same services. A call without a delegation is refused and
// recorded under the tool's operation on `mcp`.
const OPS: readonly SubjectPath[] = ["ui", "mcp"];

export const OPERATION_CATALOGUE = {
  // ── the change lifecycle (W7–W13, H1) ───────────────────────────────────
  "command.plan": {
    risk: ["R1"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.propose",
    paths: UI_MCP,
  },
  "command.simulate": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "interpretation.propose",
    paths: UI_MCP,
  },
  "command.approve": {
    risk: ["R2"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: UI_MCP,
  },
  "command.commit": {
    risk: ["R2"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: UI_MCP,
  },
  "command.operation.get": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "interpretation.propose",
    paths: UI_MCP,
  },
  // ── operations requests (H2–H7) ────────────────────────────────────────
  "ops.collection.request": {
    risk: ["R2"],
    effect: "accepted",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: OPS,
  },
  "ops.import.request": {
    risk: ["R1"],
    effect: "accepted",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: OPS,
  },
  "ops.replay.request": {
    risk: ["R1"],
    effect: "accepted",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: OPS,
  },
  "ops.projection.request": {
    risk: ["R1"],
    effect: "accepted",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: OPS,
  },
  "ops.session.refresh": {
    risk: ["R2"],
    effect: "accepted",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: OPS,
  },
  "ops.operation.get": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "interpretation.accept",
    paths: OPS,
  },
  // The whole-store list of requests (ADR 0086): the list route and
  // `kogane_ops_operation_list`, over one service.
  "ops.operation.list": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "interpretation.accept",
    paths: OPS,
  },
  // ── schedule settings (W1–W6) ──────────────────────────────────────────
  "schedules.job.update": {
    risk: ["R2"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: UI_MCP,
  },
  // Maintenance: delegated R1 within seven days; R2 prepare/confirm within
  // 31 days. The wider option is private to the confirmed Processor adapter.
  // R3 remains reserved for the operator beyond the delegated envelope.
  "schedules.maintenance.update": {
    risk: ["R1", "R2", "R3"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.accept",
    delegation: "schedules.maintenance.update",
    paths: ["ui", "mcp"],
  },
  // Stopped-execution lease release: the operator in the UI (R3). Its MCP
  // tool exists and refuses every call, recorded here (ADR 0081 point 3).
  "schedules.lease.release": {
    risk: ["R3"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.accept",
    paths: UI_MCP,
  },
  // ── agent API tools (docs/agent-api.md) ─────────────────────────────────
  capabilities: { risk: ["R0"], effect: null, quiet: "read", capability: "", paths: AGENT },
  "context.open": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "summary.read",
    paths: AGENT,
  },
  "financial.query": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "summary.read",
    paths: AGENT,
  },
  explain: {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "instruments.candidates": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // The reconstructed state of one account or a scope of several (#610,
  // ADR 0116), served while its GET route is; an unserved tool is not an
  // operation and is not recorded.
  "reconstructed-state.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // The dated reported state (plan D5), served while `GET /api/v2/reported-state`
  // is; whole-store only (ADR 0063 decision 10).
  "reported-state.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "purchases.explain": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // The maintenance settings of the granted schedule sources (ADR 0046, plan
  // D15), served while the settings routes are.
  "schedules.maintenance.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "schedules.read",
    paths: AGENT,
  },
  "instruments.history": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // Per-source instrument identifier counts by candidate state (ADR 0073).
  "instruments.coverage": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "summary.read",
    paths: AGENT,
  },
  // Account correspondence candidates (ADR 0077): read-only, the page's service.
  "accounts.candidates": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // One source account's mapping, mapping-decision and relation history
  // (ADR 0077, amendment 2026-11-08): the 口座の対応候補 page's service.
  "accounts.history": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // The カード照合 pages' reads (ADR 0081): the review list, one statement's
  // candidates, one review or the candidates it competes with, the list
  // grouped by statement, and one candidate's ownership review, through the
  // pages' own services.
  "card-settlements.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "card-settlements.statements": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // Card statements without a settlement candidate, with the ADR 0074
  // planner's read-only answer (ADR 0074, 2026-11-07 amendment): the
  // カード照合 page's service.
  "card-settlements.unmatched": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // Which bank account each card is debited from (ADR 0114): the
  // カード照合 page's service.
  "card-settlements.debit-accounts": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // What waits for the owner's decision (ADR 0126): the ホーム page's
  // service, one line per kind of open proposal.
  "decisions.pending": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // What was recorded since a time, per source (ADR 0127): runs, captures,
  // parse runs, observation rows and event revisions, counted.
  "changes.since": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "card-settlements.ownership": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  // The UI's read pages over MCP (ADR 0081): each the route's own reader,
  // whole-store only (services/app/src/page-read-tools.ts).
  "identity.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "store.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "observations.list": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "observations.get": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "balances.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "rewards.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "reported-holdings-change.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "asset-value.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "portfolio-valuations.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "holding-gains.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "bitcoin-gains.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "investment-income.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "events.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "reports.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: AGENT,
  },
  "collection-quality.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "evidence.read",
    paths: AGENT,
  },
  "evidence.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "evidence.read",
    paths: AGENT,
  },
  "evidence.raw.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "evidence.read",
    paths: AGENT,
  },
  "schedules.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "schedules.read",
    paths: AGENT,
  },
  "economic-readiness.read": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "records.read",
    paths: ["ui", ...AGENT],
  },
  "audit.search": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "audit.read",
    paths: AGENT,
  },
  "audit.get": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "audit.read",
    paths: AGENT,
  },
  // An inert proposal (H8); acceptance is the operator's.
  "reconcile.propose": {
    risk: ["R1"],
    effect: "applied",
    quiet: "replayed",
    capability: "interpretation.propose",
    paths: AGENT,
  },
  // A refusal on `/mcp` before any tool is named: the App's own (a method
  // other than POST, a query string, a cross-origin request, no grant) and
  // the MCP SDK's HTTP refusals (a body that is not JSON, too large, of the
  // wrong media type, a client that does not accept JSON, an unsupported
  // protocol header). Recorded so such a refusal after authentication is
  // never silent. JSON-RPC errors inside a 200 (an unknown method or tool) and
  // accepted notifications are the protocol's own and not recorded.
  "mcp.request": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "",
    paths: ["mcp"],
  },
  // The Processor's daily aggregate of capped records (ADR 0064, "Daily caps").
  "audit.overflow": {
    risk: ["R0"],
    effect: null,
    quiet: "read",
    capability: "",
    paths: ["ui", "agent-http", "mcp"],
  },
  // ── the Processor's own paths (plan slice S7) ───────────────────────────
  // `ScheduleAlarm` claims an occurrence of a `collection`-kind job: accepted
  // for dispatch to a collector, which contacts the provider (R2, the class of
  // `ops.collection.request`). The outcome stays in the occurrence row. The
  // `processor` tick and `keepalive` occurrences record nothing.
  "alarm.occurrence.claim": {
    risk: ["R2"],
    effect: "accepted",
    quiet: "replayed",
    capability: "",
    paths: ["alarm"],
  },
  // The `processor-tick` alarm frees a collection lease whose holder went
  // silent (ADR 0085): applied, and R2 because the next execution may then
  // contact the provider. A tick that frees nothing records nothing.
  "alarm.lease.expire": {
    risk: ["R2"],
    effect: "applied",
    quiet: "replayed",
    capability: "",
    paths: ["alarm"],
  },
  // One tick of a lane that wrote rule decisions, economic commits or
  // proposals: R2 when it wrote a decision or a commit (adopted state, the
  // class of `command.commit`), R1 when it wrote proposals only (the class of
  // `reconcile.propose`). A tick that wrote none records nothing; a tick that
  // threw after writing is `failed`, with the rows it wrote.
  "lane.tick": {
    risk: ["R2", "R1"],
    effect: "applied",
    quiet: "read",
    capability: "",
    paths: ["lane"],
  },
} as const satisfies Record<string, CatalogueEntry>;

export type OperationName = keyof typeof OPERATION_CATALOGUE;

export function isOperationName(value: string): value is OperationName {
  return Object.hasOwn(OPERATION_CATALOGUE, value);
}

export function catalogueEntry(operation: OperationName): CatalogueEntry {
  return OPERATION_CATALOGUE[operation];
}

/**
 * Catalogue entries that are not tools: the transport refusal, the daily
 * aggregate and the Processor's own alarm and lane records.
 */
const NOT_TOOLS: readonly OperationName[] = [
  "mcp.request",
  "audit.overflow",
  "alarm.occurrence.claim",
  "alarm.lease.expire",
  "lane.tick",
];

/**
 * The name of the agent tool that serves `operation`: `kogane_` and the
 * operation with `_` for each `.` (`financial.query` is
 * `kogane_financial_query`). The MCP naming guidance allows a dot, but some
 * clients refuse a tool whose name has one (ADR 0047, amendment 2026-12-27).
 */
export function toolName(operation: string): string {
  return `kogane_${operation.replaceAll(".", "_")}`;
}

/** Each tool's operation. `_` stands for a dot only: no operation name has one. */
const TOOL_OPERATIONS: ReadonlyMap<string, OperationName> = new Map(
  (Object.keys(OPERATION_CATALOGUE) as OperationName[])
    .filter((operation) => !NOT_TOOLS.includes(operation))
    .map((operation) => [toolName(operation), operation]),
);

/** The operation the agent tool `tool` serves, or null for a name no tool has. */
export function operationOfTool(tool: string): OperationName | null {
  return TOOL_OPERATIONS.get(tool) ?? null;
}

/**
 * The operation an agent tool name records under on `path`, or null for a
 * name the catalogue does not serve there.
 */
export function toolOperation(tool: string, path: "agent-http" | "mcp"): OperationName | null {
  const operation = operationOfTool(tool);
  return operation !== null && (catalogueEntry(operation).paths as readonly string[]).includes(path)
    ? operation
    : null;
}
