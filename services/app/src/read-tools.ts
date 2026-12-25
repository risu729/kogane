// Additional read adapters over the existing history, instrument coverage
// (ADR 0073), dated reported state, account correspondence candidates and
// one source account's correction history (ADR 0077), card statements
// without a settlement candidate (ADR 0074's 2026-11-07 amendment), each
// card's debit account (ADR 0114), what waits for the owner's decision
// (ADR 0126), what was recorded since a time (ADR 0127) and common audit
// readers.
import { z } from "zod";
import {
  type Grant,
  grantAllows,
  d1CommandStore,
  ERROR_STATUS,
  auditPageFilters,
  wholeStoreReadRefusal,
  readEconomicRowReadinessForGrant,
  readCardSettlementsForGrant,
  readCardSettlementStatementsForGrant,
  readCardOwnershipForGrant,
  CARD_SETTLEMENT_PROPOSAL_ID,
  CARD_SETTLEMENTS_MAX_OFFSET,
  CARD_SETTLEMENT_STATEMENT_KEY_MAX,
} from "../../../packages/application/src/index";
import {
  readAuditForGrant,
  readAuditRecordForGrant,
} from "../../../packages/application/src/audit/read.ts";
import {
  AUDIT_OPERATION,
  AUDIT_PATHS,
  AUDIT_PRINCIPAL_KINDS,
  AUDIT_RESULTS,
} from "../../../packages/application/src/audit/vocabulary.ts";
import {
  ACCOUNT_CANDIDATE_VIEWS,
  ACCOUNT_CANDIDATES_MAX_OFFSET,
  ACCOUNT_SOURCE_ACCOUNT_ID,
  reviewAccountCandidates,
} from "../../../packages/application/src/query/account-candidates.ts";
import {
  reviewUnmatchedCardStatements,
  UNMATCHED_MAX_OFFSET,
} from "../../../packages/application/src/query/card-statements-unmatched.ts";
import { reviewCardDebitAccounts } from "../../../packages/application/src/query/card-debit-accounts.ts";
import { reviewCardSettingAutomation } from "../../../packages/application/src/query/card-setting-automation.ts";
import { pendingDecisionsFor } from "./pending-decisions-api";
import {
  reviewUpcomingCardBills,
  tokyoDate,
} from "../../../packages/application/src/query/card-upcoming-bills.ts";
import { changesSinceGrantRefusal } from "../../../packages/application/src/query/changes-since.ts";
import { changesSinceFor } from "./changes-since-api";
import { readInstrumentCoverage } from "../../../packages/application/src/query/instrument-coverage.ts";
import { readInstrumentHistoryForGrant } from "../../../packages/application/src/query/instrument-history-read.ts";
import { readAccountHistoryForGrant } from "../../../packages/application/src/query/account-history-read.ts";
import { ECONOMIC_ROW_READINESS_SCHEMA } from "../../../packages/domain/src/economic-row-readiness.ts";
import { INSTRUMENT_IDENTIFIER_ID } from "../../../packages/application/src/query/instrument-candidates-review.ts";
import { d1Executor } from "../../../packages/read-model/src/d1.ts";
import type { ToolResult } from "./agent-service";
import { HttpError } from "./http";
import { parseRequest } from "./ops-api";
import { pagingRefusal } from "./paging-refusal";
import {
  cursorMismatch,
  invalidCursor,
} from "../../../packages/observation-shared/src/paging-contract.ts";
import {
  REPORTED_STATE_ACCOUNT,
  REPORTED_STATE_DATE,
  REPORTED_STATE_SOURCE,
} from "../../../packages/application/src/query/reported-state-read.ts";
import { readReportedState } from "./reported-state-api";
import { mcpInputSchema } from "./mcp-input-schema";
import { catalogueTool } from "./read";

/**
 * `kogane.reported-state.read` (plan D5): `GET /api/v2/reported-state` for an
 * agent. Served exactly while that route is (its views exist); otherwise the
 * path is 404 and the MCP name `unknown_tool`.
 */
export const REPORTED_STATE_TOOL_NAME = "kogane.reported-state.read";
/**
 * The カード照合 reads: served exactly while
 * `GET /api/v2/reconciliation/card-settlements` and
 * `GET /api/v2/reconciliation/card-statements-unmatched` and
 * `GET /api/v2/reconciliation/card-debit-accounts` are (all need the
 * settlement views, `cardSettlementsAvailable`); otherwise the path is 404 and
 * the MCP name `unknown_tool`.
 */
export const CARD_SETTLEMENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "kogane.card-settlements.read",
  "kogane.card-settlements.statements",
  "kogane.card-settlements.ownership",
  "kogane.card-settlements.unmatched",
  "kogane.card-settlements.debit-accounts",
]);

/** A day of the audit filter's form; `auditPageFilters` judges the calendar. */
const AUDIT_DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;
/** The audit filter arguments a cursor is bound to, as `GET /api/v2/audit` names them. */
const AUDIT_FILTER_ARGUMENTS = ["operation", "path", "principalKind", "result", "from", "to"];

const schemas = {
  "kogane.instruments.history": z.strictObject({
    identifierId: z.string().regex(INSTRUMENT_IDENTIFIER_ID),
  }),
  // The route's query parameters, as a body: the published shape of the
  // service's request rules (`readReportedStateRequest`), which decide.
  "kogane.reported-state.read": z.strictObject({
    date: z.string().regex(REPORTED_STATE_DATE),
    source: z.string().regex(REPORTED_STATE_SOURCE).optional(),
    account: z.string().regex(REPORTED_STATE_ACCOUNT).optional(),
  }),
  // The route's one parameter, with the identity catalogue's limits.
  "kogane.instruments.coverage": z.strictObject({
    source: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[^\u0000-\u001f]+$/u)
      .optional(),
  }),
  // The route's parameters, with the service's own limits.
  "kogane.accounts.candidates": z.strictObject({
    view: z.enum(ACCOUNT_CANDIDATE_VIEWS).optional(),
    offset: z.number().int().min(0).max(ACCOUNT_CANDIDATES_MAX_OFFSET).optional(),
    sourceAccountId: z.string().regex(ACCOUNT_SOURCE_ACCOUNT_ID).optional(),
  }),
  // The route's one parameter, with the service's own pattern.
  "kogane.accounts.history": z.strictObject({
    sourceAccountId: z.string().regex(ACCOUNT_SOURCE_ACCOUNT_ID),
  }),
  // The route's one parameter, with the service's own limit.
  "kogane.card-settlements.unmatched": z.strictObject({
    offset: z.number().int().min(0).max(UNMATCHED_MAX_OFFSET).optional(),
  }),
  // The route's one optional parameter (`?view=upcoming` or `?view=automation`).
  "kogane.card-settlements.debit-accounts": z.strictObject({
    view: z.enum(["upcoming", "automation"]).optional(),
  }),
  // The route takes no parameter.
  "kogane.decisions.pending": z.strictObject({}),
  // The route's two parameters; the service checks their form and bounds.
  "kogane.changes.since": z.strictObject({
    since: z.string().min(1).max(64),
    after: z.string().min(1).max(100).optional(),
  }),
  "kogane.economic-readiness.read": z.strictObject({
    schema: z.literal(ECONOMIC_ROW_READINESS_SCHEMA),
    family: z.enum(["bank-movement", "securities-execution"]),
    rows: z
      .array(
        z.strictObject({
          observationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
          parseRunId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        }),
      )
      .min(1)
      .max(64),
    knowledge: z.literal("current"),
  }),
  // The page route's query parameters, as a body: the published shape of the
  // service's request rules (`readCardSettlementsForGrant`), which decide.
  "kogane.card-settlements.read": z.strictObject({
    offset: z.number().int().min(0).max(CARD_SETTLEMENTS_MAX_OFFSET).optional(),
    proposalId: z.string().regex(CARD_SETTLEMENT_PROPOSAL_ID).optional(),
    statementKey: z.string().min(1).max(CARD_SETTLEMENT_STATEMENT_KEY_MAX).optional(),
    relatedTo: z.string().regex(CARD_SETTLEMENT_PROPOSAL_ID).optional(),
  }),
  // The grouped route's one parameter: the published shape of the service's
  // request rules (`readCardSettlementStatementsForGrant`), which decide.
  "kogane.card-settlements.statements": z.strictObject({
    offset: z.number().int().min(0).max(CARD_SETTLEMENTS_MAX_OFFSET).optional(),
  }),
  "kogane.card-settlements.ownership": z.strictObject({
    proposalId: z.string().regex(CARD_SETTLEMENT_PROPOSAL_ID),
  }),
  // The filters of `GET /api/v2/audit`, as top-level arguments (ADR 0128,
  // amendment of 2026-11-22), with the closed vocabulary `auditPageFilters`
  // checks; `from` and `to` are Asia/Tokyo calendar days.
  "kogane.audit.search": z.strictObject({
    operation: z.string().regex(AUDIT_OPERATION).optional(),
    path: z.enum(AUDIT_PATHS).optional(),
    principalKind: z.enum(AUDIT_PRINCIPAL_KINDS).optional(),
    result: z.enum(AUDIT_RESULTS).optional(),
    from: z.string().regex(AUDIT_DAY).optional(),
    to: z.string().regex(AUDIT_DAY).optional(),
    cursor: z.string().min(1).max(400).nullable().optional(),
  }),
  "kogane.audit.get": z.strictObject({
    auditId: z
      .string()
      .regex(/^aud_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u),
  }),
};
export type ReadToolName = keyof typeof schemas;
export function isReadToolName(name: string): name is ReadToolName {
  return Object.hasOwn(schemas, name);
}
const DESCRIPTIONS: Record<ReadToolName, string> = {
  "kogane.instruments.history":
    "Read the same append-only instrument history as the owner UI, under records.read and a whole-store read grant.",
  "kogane.reported-state.read":
    "What each provider last reported on a date (YYYY-MM-DD, Asia/Tokyo, not after today), per account, from the latest complete capture before the end of that date, beside the card statements due around it and the payments the card company's newest skip-payment page before that date still scheduled (`scheduledPayments`, per capture, never matched with a statement or counted as a liability; not listed under an account filter); optionally one source or one account. The same answer as GET /api/v2/reported-state, under records.read and a whole-store read grant. `knownNet` is the yen deposits that can be added without counting money twice minus the card bills still to be debited, with what it leaves out by reason in `notCounted`: it is not a net worth, so state those reasons with it. Everything else is a provider figure: nothing else is added and nothing is converted, and a container without a capture is named in the coverage, never shown as zero.",
  "kogane.instruments.coverage":
    "Count each source's instrument identifiers by candidate state, the same counts as the owner UI, under summary.read and a whole-store read grant.",
  "kogane.accounts.candidates":
    'One page of the ADR 0077 account correspondence candidates: which direct provider source accounts a reviewed aggregator connection contains, on which evidence, with closed status, hold and same-account reasons, under records.read and a whole-store read grant. Read-only; never proposes same_account. A candidate names the relation.accept or relation.reject payload that would decide it; deciding is a plan through the change lifecycle, graded there. Paging (ADR 0128): merge `next.arguments` into the same call until `next` is null; `paging` says how the page ended, `stoppedBy: "budget"` when the grant\'s maxRows withholds the next page; `nextOffset` is deprecated.',
  "kogane.accounts.history":
    "The append-only correction history of one source account, the same answer as GET /api/identity/account-history on the 口座の対応候補 page: every revision of its account mapping, every assignment or override release decided about it, and every relation row naming it on either side (connection_contains acceptances and withdrawals, same_account decisions), each with its decision kind, reason and closed origin, oldest first. Under records.read and a whole-store read grant; refused past the grant's maxRows, never truncated. Read-only; correcting it is a plan through the change lifecycle.",
  "kogane.card-settlements.unmatched":
    "One page of the card statement totals no settlement candidate cites, the same answer as the operator's カード照合 page: each statement's closed reason (statement_total_refund_or_zero, statement_not_comparable, no_debit_in_window, no_equal_amount_debit, equal_amount_debit_awaiting_sweep), a null paymentDate's paymentDateReason (payment_date_absent or payment_date_invalid) and, for no_equal_amount_debit, the ADR 0074 planner's read-only answer (window three days either side of the due date, at most three debits) with closed codes, listing at most the first 50 exact allocations per statement with allocationCount and allocationsTruncated. Under records.read and a whole-store read grant. Read-only; no allocation listed is acceptable, since the acceptance writer claims one debit. Paging (ADR 0128): merge `next.arguments` into the same call until `next` is null; `paging` says how the page ended; `nextOffset` and `nextPage` are deprecated.",
  "kogane.card-settlements.debit-accounts":
    "Each card's debit account (カード照合). Default: per card (≤100; cardsTruncated) label, newest statement (null paymentDate: paymentDateReason payment_date_absent or payment_date_invalid), stated (MyJCB 「カード情報」: named, conflicting, not_named or absent with source_has_no_debit_account_statement or evidence_not_recorded), accepted and undecided (never answering) candidates per bank (null debitDate: debitDateReason debit_date_invalid), settings (owner's, due dates validFrom..validTo, live/withdrawn), answer: owner-setting (live on newest due date), else provider-stated, else accepted-settlement, else unknown with stated_reading_conflicting, only_unreviewed_candidates or no_debit_account_evidence; codes settled_account_differs, newer_reading_unresolved, settled_accounts_differ, stated_reading_conflicting, setting_differs_from_provider, setting_differs_from_settled leave it unconfirmed. otherSettings: unlisted cards'; settingsTruncated: unused. bankAccounts: those a setting can name (bankAccountsTruncated: none). view upcoming (次回の引落, ?view=upcoming): bills due today or later (amount exact, or status, reason; debitAccount); byDebitAccount: per account and debit date, bills due by then summed, newest balance, capturedAt, covers yes/no on exact figures, else unknown: debit_account_unknown, unit_mismatch, bill_not_exact, balance_not_exact, balance_before_previous_debit, cards_with_unknown_account or cards_with_unknown_due_date; institutionTotal (balance in doubt): Money Forward's total of all accounts at that bank, at providerFetchedAt; atLeastBills false: could not cover the bills, true: may, null: not compared; never decides covers; note other_debits_not_modelled; notListed: no_statement, payment_date_not_published, no_statement_due, statement_settled or statement_total_refund_or_zero. view automation (shadow, accepts nothing): per set card: statements, settled, notCovered, assessed, wouldAccept (wouldAcceptProposalIds), blocked (manifest.blockers); candidateSetComplete. records.read, whole-store grant. Read-only.",
  "kogane.decisions.pending":
    "What waits for the owner's decision, in one answer under 8 KB, the same as the operator's ホーム page (GET /api/v2/decisions/pending): one line per kind of open proposal (card-settlement.statement: card months with a statement that has an undecided candidate, no live acceptance and no current accepted twin of the same month; card-ownership.account: accounts those candidates name with no current accepted ownership claim; account-candidate.open/held and instrument-candidate.open/held: the candidate reviews' views; pending-posted.link: purchases with an undecided pending-to-posted proposal; maintenance-survey.proposal: undecided re-survey proposals of the grant's schedule sources; change-plan.open: planned or approved plans not yet expired), each with its count (complete false: the read reached countBound rows and the count is a lower bound), the first ids (at most 5), the oldest proposal time where one is recorded (timeBasis), and its handler: the page, the read tool, the argument an id goes in and the tool that decides it. A line its deployment does not serve, its grant cannot read, whose own read refuses past its bounds or whose read the store refused as overloaded is unavailable with not_served, unauthorized, budget_exceeded or store_overloaded (read again later); the other lines still answer. notCovered names the queues it does not count and why. Under records.read and a whole-store read grant. Read-only: it decides, proposes and changes nothing.",
  "kogane.changes.since":
    "What was recorded in the store since an instant, per source, in one answer under 8 KB, the same as GET /api/v2/changes. `since`: an ISO 8601 instant with a zone, at most 31 days back and not in the future; `after`: a source id, to continue an answer the byte bound cut (`next.after` names it). Per source with something new, in source order: `runs` (new fetch runs by their state now, positional in `order.runs`: success, partial, failed, human_required, cancelled, unknown, open = not sealed yet), `captures` (artifacts of those runs), `parses` (new parse runs by state: published, superseded, unadopted, failed, pending), `observations` (rows of the new parse runs a reader may see: transaction, balance, position, valuation), `newestRunAt`, `newestSealedRunId`, `newestParsedAt`, `newestParsedArtifactId`, and `cut`, naming each count that reached its bound and is a lower bound. `unchanged` lists the sources with nothing new. `events` counts the event revisions created since, per kind, first (`new`) or later (`revised`), or is unavailable with not_served. New means recorded at or after `since`, read newest first in recording order within fixed bounds (`bounds`). `handlers` name the existing read tool and argument that list each count's items (kogane.evidence.read, kogane.observations.get, kogane.observations.list, kogane.events.read, and kogane.collection-quality.read for why a source is unchanged; kogane.evidence.read serves only the configured evidence source, so the runs and captures handlers are 404 for any other). `runs` and `captures` need evidence.read and are null without it (`sections`). Counts, closed codes, times and ids only: no amount, label or provider text; nothing is compared by value. `notCovered` names what it does not count. Under records.read and a whole-store read grant. Read-only.",
  "kogane.economic-readiness.read":
    "Read current economic-row readiness as closed reasons, counts and digests. Requires records.read and whole-store source/account scope; at most 64 rows within the grant budget. No proposal, writer, financial value or historical coverage is enabled.",
  "kogane.card-settlements.read":
    "The card statement to bank debit reviews of the カード照合 pages: one page (offset), one statement's candidates (statementKey, with offset), one review (proposalId, alone), or the candidates a review competes with (relatedTo, with offset: those sharing its statement key, its bank debit key, or its statement's source, resolved account and period, every status, never the review itself; not_found when it names no candidate), with the source facts, evidence references, acceptance blockers, debit-account evidence and decision history, the same answer as GET /api/v2/reconciliation/card-settlements, under records.read and a whole-store read grant. Read-only; deciding a review, or correcting a wrong acceptance by withdrawing it and accepting a competitor, is a card-settlement.accept, card-settlement.reject or card-settlement.withdraw plan through the change lifecycle, graded there. Paging (ADR 0128): merge `next.arguments` into the same call until `next` is null; `paging` says how the page ended; `nextOffset` and `nextPage` are deprecated.",
  "kogane.card-settlements.statements":
    "One page of the カード照合 page's review list grouped by statement (offset, counted in statements, 10 per page): each statement key with how many candidates it has and its newest five candidates and any accepted one, plus its newest older ready candidate when none of those is accepted or ready (searching at most coverage.olderCandidatesSearched older ones; leadSearch says not_searched, found, none_ready or truncated, and truncated means older ones were not judged, not that none is ready), the one the page leads with first, each with the source facts, evidence references, acceptance blockers, debit-account evidence and decision history; the statement's other candidates are kogane.card-settlements.read with statementKey. The same answer as GET /api/v2/reconciliation/card-settlements/statements, under records.read and a whole-store read grant. Read-only; deciding a review is a card-settlement.accept, card-settlement.reject or card-settlement.withdraw plan through the change lifecycle, graded there. Paging (ADR 0128): merge `next.arguments` into the same call until `next` is null; `paging` says how the page ended; `nextOffset` and `nextPage` are deprecated.",
  "kogane.card-settlements.ownership":
    "The ownership review of one card settlement candidate: both accounts' current mappings, recorded ownership claims, self-declaration and owner-default blockers, the same answer as GET /api/v2/reconciliation/card-settlements/ownership, under records.read and a whole-store read grant. Read-only; recording ownership is a relation plan through the change lifecycle, graded there.",
  "kogane.audit.search":
    "Read permitted audit records, newest first, scoped before paging, with other subjects pseudonymized. Filters, each optional: `operation`, `path`, `principalKind`, `result`, and `from` and `to`, Asia/Tokyo calendar days (YYYY-MM-DD, both included; `2026-11-22` covers 2026-11-21T15:00Z up to 2026-11-22T15:00Z), while each record's `recordedAt` stays a UTC instant. A day outside the calendar, or a `from` after `to`, is 400 invalid_query. A cursor issued under other filters is 400 cursor_mismatch (`mustMatch`: the filters that must repeat); one this read did not issue is 400 invalid_cursor. Paging (ADR 0128): merge `next.arguments` into the same call until `next` is null; `paging` says how the page ended; the result's `cursor` is deprecated.",
  "kogane.audit.get":
    "Read permitted audit records, scoped before paging, with other subjects pseudonymized.",
};
export const READ_MCP_TOOLS = Object.entries(schemas).map(([name, schema]) => {
  const inputSchema = mcpInputSchema(schema);
  return {
    name,
    title: name.slice(7),
    description: DESCRIPTIONS[name as ReadToolName],
    inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  };
});
/** Whether the grant reaches the whole store on both axes. */
const wholeStore = (grant: Grant) => grant.scopes.sources === "*" && grant.scopes.accounts === "*";
/**
 * The read tools listed to this grant: each only to a grant its service would
 * answer. A call by any other grant is refused by the service itself, with the
 * same closed code on both transports. `reportedState`: whether this deployment
 * serves `GET /api/v2/reported-state`; `cardSettlements`: whether it serves
 * `GET /api/v2/reconciliation/card-settlements` (`cardSettlementsAvailable`).
 */
export function readMcpTools(
  grant: Grant,
  served: { reportedState: boolean; cardSettlements: boolean },
) {
  return READ_MCP_TOOLS.filter((tool) => {
    switch (tool.name as ReadToolName) {
      case "kogane.instruments.history":
        return grantAllows(grant, "records.read") && wholeStore(grant);
      case "kogane.reported-state.read":
        return served.reportedState && grantAllows(grant, "records.read") && wholeStore(grant);
      case "kogane.instruments.coverage":
        return grantAllows(grant, "summary.read") && wholeStore(grant);
      case "kogane.accounts.candidates":
      case "kogane.accounts.history":
      case "kogane.economic-readiness.read":
      case "kogane.decisions.pending":
      case "kogane.changes.since":
        return grantAllows(grant, "records.read") && wholeStore(grant);
      case "kogane.card-settlements.read":
      case "kogane.card-settlements.statements":
      case "kogane.card-settlements.ownership":
      case "kogane.card-settlements.unmatched":
      case "kogane.card-settlements.debit-accounts":
        return served.cardSettlements && grantAllows(grant, "records.read") && wholeStore(grant);
      case "kogane.audit.search":
      case "kogane.audit.get":
        return grantAllows(grant, "audit.read") && grant.scopes.accounts === "*";
    }
  });
}
/**
 * Call one read tool for `grant`. A store failure inside its read is its
 * route's `503 catalogue_read_failed`, answered as the tool's result.
 */
export function callReadTool(
  name: ReadToolName,
  body: unknown,
  env: Env,
  grant: Grant,
): Promise<ToolResult> {
  return catalogueTool(() => readTool(name, body, env, grant));
}

async function readTool(
  name: ReadToolName,
  body: unknown,
  env: Env,
  grant: Grant,
): Promise<ToolResult> {
  try {
    switch (name) {
      case "kogane.instruments.history": {
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await readInstrumentHistoryForGrant({
          grant,
          sql: d1Executor(env.DB),
          identifierId: input.identifierId,
        });
        return outcome.ok
          ? { status: 200, body: outcome.history }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.reported-state.read": {
        // The grant first, before the body is validated: records.read over the
        // whole store (plan D5, ADR 0063 decision 10).
        const refused = wholeStoreReadRefusal(grant, "records.read", "reported-state.read");
        if (refused) return { status: ERROR_STATUS[refused.code], body: refused };
        // The route's own service decides the body: its request rules, its
        // reader and its refusal codes, once for both transports.
        const state = await readReportedState(env, body ?? {});
        return { status: 200, body: { apiVersion: 2, ...state } };
      }
      case "kogane.instruments.coverage": {
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await readInstrumentCoverage({
          grant,
          sql: d1Executor(env.DB),
          source: input.source ?? null,
        });
        return outcome.ok
          ? { status: 200, body: outcome.coverage }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.accounts.candidates": {
        // The page's own service and request: capability, perimeter, bounds
        // and refusals are decided there, once for both transports.
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await reviewAccountCandidates({
          grant,
          sql: d1Executor(env.DB),
          request: {
            view: input.view ?? "open",
            offset: input.offset ?? 0,
            sourceAccountId: input.sourceAccountId ?? null,
          },
        });
        return outcome.ok
          ? { status: 200, body: outcome.review }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.accounts.history": {
        // The route's own service: capability, perimeter, existence and the
        // row budget are decided there, once for both transports.
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await readAccountHistoryForGrant({
          grant,
          sql: d1Executor(env.DB),
          sourceAccountId: input.sourceAccountId,
        });
        return outcome.ok
          ? { status: 200, body: outcome.history }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.card-settlements.read":
      case "kogane.card-settlements.statements":
      case "kogane.card-settlements.ownership": {
        // The page's own services; capability and perimeter are graded there,
        // before validation or database access, for both transports.
        const input = { grant, sql: d1Executor(env.DB), request: body };
        const outcome =
          name === "kogane.card-settlements.read"
            ? await readCardSettlementsForGrant(input)
            : name === "kogane.card-settlements.statements"
              ? await readCardSettlementStatementsForGrant(input)
              : await readCardOwnershipForGrant(input);
        if (outcome.status === "refused")
          return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
        if (outcome.status === "not_found") throw new HttpError(404, "not_found");
        return { status: 200, body: { apiVersion: 2, ...outcome.answer } };
      }
      case "kogane.card-settlements.unmatched": {
        // The page's own service: capability, perimeter and bounds are
        // decided there, once for both transports.
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await reviewUnmatchedCardStatements({
          grant,
          sql: d1Executor(env.DB),
          request: { offset: input.offset ?? 0 },
        });
        return outcome.ok
          ? { status: 200, body: { apiVersion: 2, ...outcome.review } }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.card-settlements.debit-accounts": {
        // The page's own service: capability, perimeter and bound are
        // decided there, once for both transports.
        const input = parseRequest(schemas[name], body ?? {});
        if (input.view === "upcoming") {
          const bills = await reviewUpcomingCardBills({
            grant,
            sql: d1Executor(env.DB),
            date: tokyoDate(Date.now()),
          });
          return bills.ok
            ? { status: 200, body: { apiVersion: 2, ...bills.review } }
            : { status: ERROR_STATUS[bills.error.code], body: bills.error };
        }
        if (input.view === "automation") {
          const shadow = await reviewCardSettingAutomation({ grant, sql: d1Executor(env.DB) });
          return shadow.ok
            ? { status: 200, body: { apiVersion: 2, ...shadow.review } }
            : { status: ERROR_STATUS[shadow.error.code], body: shadow.error };
        }
        const outcome = await reviewCardDebitAccounts({ grant, sql: d1Executor(env.DB) });
        return outcome.ok
          ? { status: 200, body: { apiVersion: 2, ...outcome.review } }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.decisions.pending": {
        // The route's own service: capability and perimeter are decided
        // there, once for both transports.
        parseRequest(schemas[name], body ?? {});
        const outcome = await pendingDecisionsFor(env, grant);
        return outcome.ok
          ? { status: 200, body: { apiVersion: 2, ...outcome.answer } }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.changes.since": {
        // The route's own service: capability, perimeter and the request's
        // bounds are decided there, once for both transports; the grant is
        // decided before this body's form too.
        const refused = changesSinceGrantRefusal(grant);
        if (refused) return { status: ERROR_STATUS[refused.code], body: refused };
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await changesSinceFor(env, grant, input);
        return outcome.ok
          ? { status: 200, body: { apiVersion: 2, ...outcome.answer } }
          : { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
      }
      case "kogane.economic-readiness.read": {
        // The shared service grades scope before validation or database access.
        const outcome = await readEconomicRowReadinessForGrant({
          grant,
          sql: d1Executor(env.DB),
          request: body,
        });
        if (outcome.status === "refused")
          return { status: ERROR_STATUS[outcome.error.code], body: outcome.error };
        if (outcome.status === "unavailable")
          return {
            status: 503,
            body: outcome,
            auditOutcome: { result: "failed", code: outcome.reason },
          };
        return { status: 200, body: outcome };
      }
      case "kogane.audit.search": {
        // The filters moved to top-level arguments (ADR 0128, amendment of
        // 2026-11-22); the old nested argument is refused by name.
        if (body !== null && typeof body === "object" && Object.hasOwn(body, "filters"))
          throw new HttpError(400, "invalid_request", ["filters"]);
        const { cursor = null, ...sent } = parseRequest(schemas[name], body ?? {});
        // The calendar and the range are judged as `GET /api/v2/audit` judges
        // its query string: a day outside the calendar, or a range that ends
        // before it starts, is `invalid_query`.
        const filters = auditPageFilters(
          Object.fromEntries(
            Object.entries(sent).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          ),
        );
        if (!filters) throw new HttpError(400, "invalid_query");
        const outcome = await readAuditForGrant({
          store: d1CommandStore(env.DB),
          grant,
          filters,
          cursor,
        });
        // A refused cursor answers the paging family (ADR 0128): a cursor
        // issued under other filters names the filter arguments that must repeat.
        if (!outcome.ok && outcome.code === "cursor_mismatch")
          return pagingRefusal(cursorMismatch(AUDIT_FILTER_ARGUMENTS));
        if (!outcome.ok && outcome.code === "invalid_cursor") return pagingRefusal(invalidCursor());
        return outcome.ok
          ? {
              status: 200,
              body: {
                schemaVersion: "kogane-audit-page-v1",
                records: outcome.records,
                cursor: outcome.cursor,
                next: outcome.next,
                paging: outcome.paging,
              },
            }
          : { status: outcome.code === "invalid_query" ? 400 : 403, body: { error: outcome.code } };
      }
      case "kogane.audit.get": {
        const input = parseRequest(schemas[name], body ?? {});
        const outcome = await readAuditRecordForGrant({
          store: d1CommandStore(env.DB),
          grant,
          auditId: input.auditId,
        });
        return outcome.ok
          ? {
              status: 200,
              body: { schemaVersion: "kogane-audit-record-v1", record: outcome.record },
            }
          : { status: outcome.code === "invalid_query" ? 400 : 403, body: { error: outcome.code } };
      }
    }
  } catch (error) {
    // A refusal names the arguments it judged, as `errorResponse` does: field
    // paths only, never a value (`HttpError.refs`).
    if (error instanceof HttpError)
      return {
        status: error.status,
        body: { error: error.code, ...(error.refs.length > 0 ? { refs: error.refs } : {}) },
      };
    throw error;
  }
}
