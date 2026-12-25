import { schedulesApi, scheduleBootstrapApi } from "./schedules-api";
import { authenticate, browserCaller, mcpCaller } from "./auth";
import {
  auditedAgentApi,
  classifyAgentPath,
  isAgentPath,
  MCP_PATH,
  sharedQueryApi,
} from "./agent-api";
import { auditLogCode, beginAudit } from "./audit";
import { AUDIT_PATH, auditApi } from "./audit-api";
import { commandApi, isCommandPath } from "./command-api";
import { classifyOpsPath, opsApi } from "./ops-api";
import { healthApi } from "./health";
import { observationApi } from "./observation-api";
import { rewardsApi } from "./rewards-api";
import { eventsApi } from "./events-api";
import {
  cardSettlementsApi,
  CARD_SETTLEMENT_PATH,
  CARD_OWNERSHIP_PATH,
  CARD_SETTLEMENT_STATEMENTS_PATH,
} from "./card-settlements-api";
import { cardPurchasesApi, CARD_PURCHASES_PATH } from "./card-purchases-api";
import { reportedStateApi, REPORTED_STATE_PATH } from "./reported-state-api";
import {
  reportedHoldingsChangeApi,
  REPORTED_HOLDINGS_CHANGE_PATH,
} from "./reported-holdings-change-api";
import { portfolioValuationsApi } from "./portfolio-valuations-api";
import { bitcoinGainsApi } from "./bitcoin-gains-api";
import { holdingGainsApi } from "./holding-gains-api";
import { investmentIncomeApi } from "./investment-income-api";
import { ASSET_VALUE_PATH, assetValueApi } from "./asset-value-api";
import { reconstructedStateApi, RECONSTRUCTED_STATE_PATH } from "./reconstructed-state-api";
import { economicReadinessApi, ECONOMIC_READINESS_PATH } from "./economic-readiness-api";
import { collectionQualityApi } from "./collection-quality-api";
import { identityApi } from "./identity-api";
import { mcpLogFields } from "./mcp";
import { accountCandidatesApi } from "./account-candidates-api";
import {
  CARD_STATEMENTS_UNMATCHED_PATH,
  cardStatementsUnmatchedApi,
} from "./card-statements-unmatched-api";
import { CARD_DEBIT_ACCOUNTS_PATH, cardDebitAccountsApi } from "./card-debit-accounts-api";
import { PENDING_DECISIONS_PATH, pendingDecisionsApi } from "./pending-decisions-api";
import { CHANGES_SINCE_PATH, changesSinceApi } from "./changes-since-api";
import { instrumentCandidatesApi } from "./instrument-candidates-api";
import { instrumentHistoryApi } from "./instrument-history-api";
import { accountHistoryApi } from "./account-history-api";
import { instrumentCoverageApi } from "./instrument-coverage-api";
import { reportsApi } from "./reports-api";
import { assertMethod, errorResponse, HttpError, json, READ_METHODS, secureResponse } from "./http";
import { catalogue, raw } from "./read";
import { EVIDENCE_PREFIX, readEvidenceRoute } from "./evidence-browser-api";

function classify(path: string): string {
  const agent = classifyAgentPath(path);
  if (agent !== null) return agent;
  const ops = classifyOpsPath(path);
  if (ops !== null) return ops;
  if (isCommandPath(path)) return "command";
  if (path === AUDIT_PATH) return "audit";
  if (
    path === CARD_SETTLEMENT_PATH ||
    path === CARD_OWNERSHIP_PATH ||
    path === CARD_SETTLEMENT_STATEMENTS_PATH ||
    path === CARD_STATEMENTS_UNMATCHED_PATH ||
    path === CARD_DEBIT_ACCOUNTS_PATH
  )
    return "card_settlement_review";
  if (path === CARD_PURCHASES_PATH) return "card_purchase_explanation";
  if (path === PENDING_DECISIONS_PATH) return "pending_decisions";
  if (path === CHANGES_SINCE_PATH) return "changes_since";
  if (path === REPORTED_STATE_PATH) return "reported_state";
  if (path === REPORTED_HOLDINGS_CHANGE_PATH) return "reported_holdings_change";
  if (path === ASSET_VALUE_PATH) return "asset_value";
  if (path === RECONSTRUCTED_STATE_PATH) return "reconstructed_state";
  if (path === ECONOMIC_READINESS_PATH) return "economic_readiness";
  if (path === "/api/collection-quality" || path.startsWith("/api/collection-quality/"))
    return "collection_quality";
  if (path === `${EVIDENCE_PREFIX}/meta`) return "meta";
  if (/^\/api\/evidence\/v1\/sources\/[^/]+\/runs$/.test(path)) return "source_runs";
  if (/^\/api\/evidence\/v1\/runs\/[^/]+\/artifacts$/.test(path)) return "run_artifacts";
  if (/^\/api\/evidence\/v1\/runs\/[^/]+\/artifacts\/[^/]+\/raw$/.test(path)) return "artifact_raw";
  if (/^\/api\/evidence\/v1\/runs\/[^/]+\/artifacts\/[^/]+$/.test(path)) return "artifact_detail";
  if (path === "/api/v2/activity" || path === "/api/v2/obligations") return "events_v2";
  if (path === "/api/v2/reports") return "report";
  if (/^\/api\/v2\/reports\/[^/]+(?:\/(?:explanation|export))?$/.test(path)) return "report";
  if (path === "/api/v2/rewards" || path.startsWith("/api/v2/rewards/")) return "rewards";
  // The same boundary `route` answers 404 for: `/api` itself is an API path.
  return path === "/api" || path.startsWith("/api/") ? "unknown_api" : "assets";
}

async function route(request: Request, env: Env, url: URL): Promise<Response> {
  // The release postcheck's route (unified plan 11 §6, docs/ci-cd.md), before
  // every subject-based path because health and future alarm bootstrap are the only routes an Access *service
  // token* may reach — a service token has no subject, so `authenticate`
  // refuses it. Read-only, and outside `OPS_API_ENABLED`: a postcheck that
  // needs an unrelated flag on is not a postcheck.
  const healthResponse = await healthApi(request, env, url);
  if (healthResponse) return healthResponse;
  const bootstrapResponse = await scheduleBootstrapApi(request, env, url);
  if (bootstrapResponse) return bootstrapResponse;
  // The agent API (docs/agent-api.md). `/mcp` accepts only an assertion for
  // the MCP Access application and makes it the agent-only caller
  // `mcp-client:<sub>`; `/api/agent/v1/*` takes the browser session's subject
  // (ADR 0047). Every path below accepts only this Worker's own Access
  // application and refuses a token minted for the MCP one, as `/mcp` refuses
  // the browser's.
  // Every agent call is recorded in the audit log (ADR 0064) under the caller
  // resolved here: `mcp` for an MCP client, `agent-http` for a browser session.
  const agentResponse = isAgentPath(url.pathname)
    ? await auditedAgentApi(request, env, url, () =>
        url.pathname === MCP_PATH ? mcpCaller(request, env) : browserCaller(request, env),
      )
    : null;
  if (agentResponse) return agentResponse;
  const subject = await authenticate(request, env);
  const schedulesResponse = await schedulesApi(request, env, url, subject);
  if (schedulesResponse) return schedulesResponse;
  // The only non-GET boundary of this Worker: three explicit allow-lists of
  // authenticated POST paths, each checking its own grant — the agent API
  // (above, docs/agent-api.md), the change lifecycle (A09) and the operations
  // API (docs/ops-api.md). They own disjoint paths, all keep the closed
  // 401/403 answers, and everything outside them stays GET-only.
  const commandResponse = await commandApi(request, env, url, subject);
  if (commandResponse) return commandResponse;
  // Off by default: with `OPS_API_ENABLED` unset this returns null and the
  // paths fall through to exactly the answers they give today.
  const opsResponse = await opsApi(request, env, url, subject);
  if (opsResponse) return opsResponse;
  // Every path below is a read (or the shell's assets, or a 404): GET, and
  // HEAD as the same answer without its body.
  assertMethod(request, READ_METHODS);
  const sharedQueryResponse = await catalogue(() => sharedQueryApi(request, env, url, subject));
  if (sharedQueryResponse) return sharedQueryResponse;
  // The operator's read of the audit record (ADR 0064); a page load, not recorded.
  const auditResponse = await catalogue(() => auditApi(env, url, subject));
  if (auditResponse) return auditResponse;
  const settlementResponse = await catalogue(() => cardSettlementsApi(request, env, url, subject));
  if (settlementResponse) return settlementResponse;
  const unmatchedResponse = await catalogue(() =>
    cardStatementsUnmatchedApi(request, env, url, subject),
  );
  if (unmatchedResponse) return unmatchedResponse;
  const debitAccountsResponse = await catalogue(() =>
    cardDebitAccountsApi(request, env, url, subject),
  );
  if (debitAccountsResponse) return debitAccountsResponse;
  // Operator-only and read-only: what waits for a decision (ADR 0126).
  const pendingResponse = await catalogue(() => pendingDecisionsApi(request, env, url, subject));
  if (pendingResponse) return pendingResponse;
  // Reader authority and read-only: what was recorded since a time (ADR 0127).
  const changesResponse = await catalogue(() => changesSinceApi(request, env, url, subject));
  if (changesResponse) return changesResponse;
  // Operator-only and read-only; 404 unless CORE 0047 exists
  // (docs/economic-events.md, HTTP).
  const purchaseResponse = await catalogue(() => cardPurchasesApi(request, env, url, subject));
  if (purchaseResponse) return purchaseResponse;
  // Reader authority and read-only; 404 unless the store has the views it
  // joins (docs/reported-state.md).
  const reportedStateResponse = await catalogue(() => reportedStateApi(request, env, url, subject));
  if (reportedStateResponse) return reportedStateResponse;
  // Two dates of the same reported state, side by side; served where it is (ADR 0075).
  const holdingsChangeResponse = await catalogue(() =>
    reportedHoldingsChangeApi(request, env, url, subject),
  );
  if (holdingsChangeResponse) return holdingsChangeResponse;
  // The yen value of a date's assets; served where the reported state is (ADR 0056).
  const assetValueResponse = await catalogue(() => assetValueApi(request, env, url, subject));
  if (assetValueResponse) return assetValueResponse;
  // Reader authority and read-only: the portfolio valuations two providers state (ADR 0098).
  const valuationsResponse = await catalogue(() =>
    portfolioValuationsApi(request, env, url, subject),
  );
  if (valuationsResponse) return valuationsResponse;
  // Reader authority and read-only: SBI証券's reported dividends and sales (ADR 0106).
  const incomeResponse = await catalogue(() => investmentIncomeApi(request, env, url, subject));
  if (incomeResponse) return incomeResponse;
  // The same authority: the cost and gain of the BTC at SBI VC Trade (ADR 0051).
  const bitcoinResponse = await catalogue(() => bitcoinGainsApi(request, env, url, subject));
  if (bitcoinResponse) return bitcoinResponse;
  // The same authority: SBI証券's own cost and gain of each stock it holds.
  const holdingResponse = await catalogue(() => holdingGainsApi(request, env, url, subject));
  if (holdingResponse) return holdingResponse;
  const reconstructedResponse = await catalogue(() =>
    reconstructedStateApi(request, env, url, subject),
  );
  if (reconstructedResponse) return reconstructedResponse;
  const readinessResponse = await catalogue(() => economicReadinessApi(request, env, url, subject));
  if (readinessResponse) return readinessResponse;
  const collectionQualityResponse = await catalogue(() =>
    collectionQualityApi(request, env, url, subject),
  );
  if (collectionQualityResponse) return collectionQualityResponse;
  const candidatesResponse = await catalogue(() =>
    instrumentCandidatesApi(request, env, url, subject),
  );
  if (candidatesResponse) return candidatesResponse;
  const accountCandidatesResponse = await catalogue(() =>
    accountCandidatesApi(request, env, url, subject),
  );
  if (accountCandidatesResponse) return accountCandidatesResponse;
  const historyResponse = await catalogue(() => instrumentHistoryApi(request, env, url, subject));
  if (historyResponse) return historyResponse;
  const accountHistoryResponse = await catalogue(() =>
    accountHistoryApi(request, env, url, subject),
  );
  if (accountHistoryResponse) return accountHistoryResponse;
  const instrumentCoverageResponse = await catalogue(() =>
    instrumentCoverageApi(request, env, url, subject),
  );
  if (instrumentCoverageResponse) return instrumentCoverageResponse;
  const identityResponse = await catalogue(() => identityApi(request, env, url));
  if (identityResponse) return identityResponse;
  // Fixed report artifacts (A12). Re-display only; recomputing and sharing a
  // correction are commands, not reads (docs/calculation-and-reports.md).
  const reportResponse = await catalogue(() => reportsApi(env, url));
  if (reportResponse) return reportResponse;
  // Reward reads. Expiry and stored simulations refuse a missing or stale
  // READ snapshot (docs/rewards.md).
  const rewardsResponse = await catalogue(() => rewardsApi(request, env, url));
  if (rewardsResponse) return rewardsResponse;
  const observationResponse = await catalogue(() => observationApi(request, env, url));
  if (observationResponse) return observationResponse;
  // A10 read side: 404 unless the projection table exists.
  const eventsResponse = await catalogue(() => eventsApi(env, url));
  if (eventsResponse) return eventsResponse;
  // The evidence browser (`/api/evidence/v1/*`), whose reader also answers
  // `kogane.evidence.read`; the raw bytes are streamed here only.
  const evidence = await readEvidenceRoute(env, url);
  if (evidence)
    return "raw" in evidence
      ? raw(env.EVIDENCE, evidence.raw, request.method === "HEAD")
      : json(evidence.body);
  const path = url.pathname;
  if (path === "/api" || path.startsWith("/api/")) throw new HttpError(404, "not_found");
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env): Promise<Response> {
    const started = Date.now();
    const requestId = crypto.randomUUID();
    const url = new URL(request.url);
    let response: Response;
    let errorCode: string | null = null;
    // Every audit record of this request carries its request id as the
    // correlation id (ADR 0064).
    beginAudit(request, requestId);
    try {
      response = await route(request, env, url);
    } catch (error) {
      errorCode = error instanceof HttpError ? error.code : "internal_error";
      response = errorResponse(error, requestId);
    }
    try {
      console.log(
        JSON.stringify({
          event: "evidence_request",
          route: classify(url.pathname),
          status: response.status,
          requestId,
          durationMs: Date.now() - started,
          errorCode,
          // Which MCP revision a client still needs (#2142).
          ...mcpLogFields(request),
          // A record of this request could not be written; the answer stands.
          ...(auditLogCode(request) ? { auditError: auditLogCode(request) } : {}),
        }),
      );
    } catch {
      /* Observability never changes the response. */
    }
    return secureResponse(response, request, requestId);
  },
} satisfies ExportedHandler<Env>;
