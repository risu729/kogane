// @kogane/application: the application services shared by HTTP, UI and MCP
// adapters. Query services (A08) and command services (A09) live side by side;
// this barrel is the only import surface. Pure: no Cloudflare `Env`, no
// database handle, no HTTP, no clock of its own.
//
// Two capability vocabularies meet here and are deliberately not merged. The
// command path grades a *principal* (`AGENT_CAPABILITIES` /
// `HUMAN_CAPABILITIES`, `CommandCapability`); the query path grades a *grant*
// looked up per principal (`QUERY_GRANT_CAPABILITIES`, `AgentCapability`).
// They answer different questions, so a caller must name the one it means.
// The command path is an allow-list: `resolvePrincipal` refuses a subject the
// deployment does not name. The query path is not: every authenticated
// agent-API caller holds `fullGrant` (ADR 0084).

// ── MCP operation authority and readiness (ADR 0063, ADR 0084) ─────────
export { resolveDelegation } from "./delegation/resolve.ts";
export { delegationCapabilities, delegationExecutionReadiness } from "./delegation/readiness.ts";
export * from "./delegation/contract.ts";

// ── command services (A09) ───────────────────────────────────────────
export {
  APPROVAL_TTL_SECONDS_DEFAULT,
  approve,
  readOwnApproval,
  type ApproveInput,
} from "./command/approve.ts";
export {
  commandKey,
  CARD_DEBIT_ACCOUNT_SETTING_KINDS,
  CARD_REVIEW_KINDS,
  type CardInstallmentLinkPayload,
  type CardInstallmentUnlinkPayload,
  type CardPurchaseExcludePayload,
  type CardPurchaseRestorePayload,
  type CardRefundAllocatePayload,
  type CardRefundWithdrawPayload,
  type CardReviewKind,
  type CardReviewPayload,
  CHANGE_KINDS,
  COMMAND_CAPABILITIES,
  ECONOMIC_EVENT_COMMAND_KINDS,
  type EconomicEventCommandKind,
  type EconomicEventCommandPayload,
  type ApprovalReceipt,
  type BatchOutcome,
  type ChangeKind,
  type ChangePayload,
  type ChangePlan,
  type CommandCapability,
  type CommandReceipt,
  type CommandStore,
  type CommitGuard,
  type ExpectedRevisions,
  GRANT_CONFIG_PROBLEMS,
  type GrantConfigProblem,
  type GrantLoader,
  type IdentityAssignPayload,
  type IdentityReleasePayload,
  type IdentitySubject,
  IDENTITY_SUBJECTS,
  isCardDebitAccountKind,
  isCardReviewKind,
  isChangeKind,
  isEconomicEventKind,
  type MutationInput,
  type MutationPlanner,
  type MutationPlanners,
  type MutationWrites,
  type OperationReceiptStatus,
  OUTBOX_TARGETS,
  type OutboxTarget,
  type PlanStatus,
  type PlanTarget,
  type PreparedWrite,
  type Principal,
  type PrincipalDenied,
  type PrincipalGranted,
  type PrincipalKind,
  type PrincipalResolution,
  principalCan,
  type RelationPayload,
  type Simulation,
  SUBJECT_DENIAL_CODES,
  type SubjectDenialCode,
  validPayload,
} from "./command/contract.ts";
export {
  commandError,
  COMMAND_ERROR_CODES,
  type CommandError,
  type CommandErrorCode,
  type CommandResult,
  statusForCommandError,
} from "./command/errors.ts";
export {
  ACTOR_PATTERN,
  AGENT_CAPABILITIES,
  configuredGrantLoader,
  type GrantConfigError,
  HUMAN_CAPABILITIES,
  MAX_SUBJECT_LENGTH,
  MAX_SUBJECTS_PER_LIST,
  parseSubjectList,
  principalIn,
  resolvePrincipal,
  type SubjectGrants,
  type SubjectGrantTable,
  type SubjectGrantVars,
  subjectGrantTable,
} from "./command/grants.ts";
export {
  createPlan,
  loadPlan,
  PLAN_TTL_SECONDS_DEFAULT,
  planDigestOf,
  type PlanContext,
} from "./command/plan.ts";
export {
  currentRevisions,
  markStale,
  simulate,
  type SimulationReport,
} from "./command/simulate.ts";
export { commit, type CommitInput, type CommitOutput, getReceipt } from "./command/commit.ts";
export {
  previewApproval,
  previewCommit,
  type DecisionPreview,
  type DecisionRefusal,
} from "./command/decision-preview.ts";
export { relationMutation } from "./operations/relation-writes.ts";
export { d1CommandStore, type D1Like } from "./operations/store.ts";
export {
  currentRevisionsSql,
  expectedRevisionsJson,
  expectedRevisionsSql,
  identitySubjectRef,
  relationSubjectRef,
  subjectRefOf,
} from "./operations/sql.ts";
export {
  ECONOMIC_EVENT_PLANNERS,
  type EconomicEventPlanner,
  RELEASE_RULE_PENDING_INVALIDATION,
  resolveAndSimulate,
  REVIEW_PLANNERS,
  type ResolvedPlan,
  type ReviewPlanner,
} from "./operations/targets.ts";

// ── operations services (02 §4, U06) ─────────────────────────────────
export {
  type AcceptedOperation,
  type CollectionRequest,
  type DispatchRecord,
  type DispatchResult,
  DISPATCH_STATES,
  type DispatchState,
  type ImportRequest,
  OPERATION_KINDS,
  OPERATION_STAGES,
  OPERATION_STATUSES,
  type OperationContext,
  type OperationKind,
  operationIdFor,
  operationPayloadDigest,
  type OperationReceipt,
  operationRequestPayload,
  type OperationRequest,
  operationSource,
  type OperationStage,
  type OperationStageReport,
  type OperationStatus,
  pendingDispatches,
  type ProjectionRequest,
  readOperation,
  RECORD_STATUSES_MAX_ROWS,
  recordDispatch,
  recordOperationStage,
  recordStatuses,
  type ReplayRequest,
  requestCollection,
  previewProviderOperation,
  requestImport,
  requestProjectionRebuild,
  requestReplay,
  requestSessionRefresh,
  SESSION_REFRESH_MODES,
  type SessionRefreshMode,
  sessionRefreshPolicy,
  type SessionRefreshRequest,
  SELECT_STAGES_OF_PAGE,
  STAGE_STATES,
  STAGES_BY_KIND,
  type StageReport,
  type StageState,
} from "./operations/requests.ts";
export {
  listOperations,
  OPERATION_LIST_DEFAULT_LIMIT,
  OPERATION_LIST_MAX_LIMIT,
  operationListArms,
  operationListSql,
  type OperationListPage,
  type OperationListQuery,
  type OperationSummary,
  STATUS_FILTER_MATCHES,
} from "./operations/list.ts";

// ── collector execution of operations (issue #544, ADR 0048) ─────────
export {
  COLLECTOR_ACTIONS,
  COLLECTOR_DISPATCH_STATES,
  COLLECTOR_EXECUTION_STATES,
  COLLECTOR_START_TTL_MS,
  type CollectorAction,
  collectorActionForKind,
  type CollectorDispatchRow,
  type CollectorDispatchState,
  collectorExecution,
  type CollectorExecutionReport,
  type CollectorExecutionState,
  type CollectorRunArtifacts,
  type CollectorRunTrail,
  collectorRunTrails,
  expiresAtFor,
  PUBLICATION_HORIZON_MS,
  readCollectorDispatch,
  RUN_TRAIL_STATES,
  type RunTrailState,
  type StageVerdict,
  storedRunIds,
  trailOutcome,
  type TrailOutcome,
} from "./operations/collector-trail.ts";
export {
  abandonStartedCollectorDispatches,
  claimCollectorStart,
  type CollectorBinding,
  collectedDispatchesDue,
  type CollectorOutcome,
  recordCollectorDeclined,
  recordCollectorOutcome,
  recordCollectorWait,
  trackCollectorPublication,
  type TrackingResult,
} from "./operations/collector-dispatch.ts";
export {
  PROJECTION_PENDING_REASONS,
  type ProjectionPendingReason,
  projectionRequirement,
  projectionRequirementWrite,
} from "./operations/projection-trace.ts";

// ── query services (A08) ─────────────────────────────────────────────
export {
  AGENT_CAPABILITIES as QUERY_GRANT_CAPABILITIES,
  type AgentCapability,
  DEFAULT_QUERY_LIMIT,
  type Grant,
  type GrantBudget,
  GRANT_LIMITS,
  grantAllows,
  MAX_QUERY_LIMIT,
  grantAllowsAccount,
  grantAllowsRow,
  grantAllowsScheduleSource,
  grantAllowsSource,
  grantedSources,
  fullGrant,
  narrowedScopeRefs,
  perimeterRefFor,
  type ScopeSet,
  validGrant,
  wholeStoreReadRefusal,
} from "./grants.ts";
export { ERROR_REMEDIES, ERROR_STATUS, financialError, unknownKeyRefs } from "./errors.ts";
export {
  type AgentCapabilitiesReport,
  capabilitiesFor,
  type IntentDescription,
} from "./capabilities.ts";
export {
  contextIdOf,
  type ContextInputs,
  EVENT_DECISION_MANIFEST_REF,
  openContext,
  type OpenContextRequest,
  type OpenedContext,
  QUERY_SEMANTICS_VERSION,
  type UnresolvedInput,
} from "./context/open.ts";
export {
  INTENT_CAPABILITY,
  INTENT_FILTERS,
  parseQueryRequest,
  QUERY_FILTER_KEYS,
  type QueryFilterKey,
  type QueryRequest,
  querySpecDigest,
  requestedLimit,
  resolveQuerySpec,
  SUPPORTED_QUERY_INTENTS,
  type SupportedQueryIntent,
} from "./query/spec.ts";
export { type CursorPayload, decodeCursor, encodeCursor, resumeOffset } from "./query/cursor.ts";
export {
  type ActivityRow,
  type CoverageScope,
  type CoverageSummary,
  executeQuery,
  type HoldingsProjection,
  type QueryData,
  type QueryExecution,
  type QueryOutcome,
  type QueryReader,
  type ReportedStateRow,
} from "./query/execute.ts";
export {
  answerPurchasesExplain,
  explainCardPurchaseCards,
  explainCardPurchaseLines,
  explainCardPurchases,
  parsePurchasesExplainRequest,
  PURCHASES_EXPLAIN_CAPABILITY,
  PURCHASES_EXPLAIN_KEYS,
  PURCHASES_EXPLAIN_MAX_OFFSET,
  PURCHASES_EXPLAIN_VIEWS,
  PURCHASES_NEXT_PAGE,
  type PurchasesCardsAnswer,
  type PurchasesExplainOutcome,
  type PurchasesExplainRequest,
  type PurchasesExplanation,
  type PurchasesLinesAnswer,
  type PurchasesNextPage,
  withoutReviewAffordances,
} from "./query/purchases-explain.ts";
export {
  parseReconstructedStateRequest,
  readReconstructedState,
  RECONSTRUCTED_STATE_ACCOUNT,
  RECONSTRUCTED_STATE_CAPABILITY,
  RECONSTRUCTED_STATE_DATE,
  RECONSTRUCTED_STATE_EPOCH,
  RECONSTRUCTED_STATE_INSTANT,
  RECONSTRUCTED_STATE_KEYS,
  RECONSTRUCTED_STATE_PARAMETERS,
  RECONSTRUCTED_STATE_REFUSAL_CODES,
  RECONSTRUCTED_STATE_REFUSALS,
  RECONSTRUCTED_STATE_SET_VERSION,
  type ReconstructedStateBody,
  type ReconstructedStateOutcome,
  type ReconstructedStateRefusal,
  type ReconstructedStateRequest,
  reconstructedStateBodyFromQuery,
  reconstructedStateError,
} from "./query/reconstructed-state-read.ts";
export { RECONSTRUCTION_ACCOUNTS_MAX } from "./query/reconstructed-state.ts";
export {
  parseReportedStateRequest,
  readReportedStateRequest,
  REPORTED_STATE_ACCOUNT,
  REPORTED_STATE_DATE,
  REPORTED_STATE_KEYS,
  REPORTED_STATE_REFUSALS,
  REPORTED_STATE_SOURCE,
  type ReportedStateReadOutcome,
  type ReportedStateRefusal,
  reportedStateBodyFromQuery,
} from "./query/reported-state-read.ts";
export {
  parseRewardExpiryWindow,
  REWARD_EXPIRY_DETAILS,
  REWARD_EXPIRY_SUMMARY_BUCKET_LINES,
  REWARD_EXPIRY_SUMMARY_DISPLAY_LINES,
  REWARD_EXPIRY_WINDOW_ROW_BOUND,
  type RewardExpiryDetail,
  type RewardExpiryWindowRefusal,
  type RewardExpiryWindowRow,
  observedLotsInWindow,
  rewardExpirySummary,
  rowsInRewardExpiryWindow,
  tokyoToday,
  type WindowPlace,
  windowPlace,
} from "./query/reward-expiry-window.ts";
export {
  DEFAULT_EXPLAIN_DEPTH,
  explain,
  type ExplainReader,
  type ExplainRequest,
  type ExplanationGraph,
  type ExplanationNode,
  EXPLANATION_NODE_KINDS,
  MAX_NODE_DEPTH,
  organizedExplainReader,
  parseExplainRequest,
} from "./explain.ts";
export {
  parseProposalRequest,
  PROPOSAL_METHODS,
  type ProposalMethod,
  type ProposalReceipt,
  type ProposalRequest,
  type ProposalStore,
  proposeReconciliation,
  type ResolvedRef,
  type StoredProposal,
} from "./propose.ts";
export { commandProposalStore } from "./propose-store.ts";
export { STORE_FEATURES, type StoreFeature, storeHasFeature } from "./query/store-schema.ts";

// ── the common audit record and the operation chokepoint (ADR 0064) ─────
export {
  AUDIT_HEADERS,
  AUDIT_RECORDED_HEADER,
  type AuditEnvelope,
  type EffectFacts,
  OperationCall,
  parseAuditEnvelope,
  processorCall,
  subjectOfPrincipal,
} from "./audit/call.ts";
export {
  type AuditDiff,
  type AuditDiffKind,
  auditDiffSchema,
  changedFields,
  DECISION_COUNTS,
  REVISION_FIELDS,
  type RevisionField,
} from "./audit/diff.ts";
export {
  AUDIT_COLUMNS,
  type AuditActor,
  type AuditFacts,
  auditInsertWrite,
  auditInstant,
  AuditRecordError,
  type AuditRow,
  type AuditScope,
  buildAuditRecord,
  type EffectOnce,
} from "./audit/record.ts";
export {
  aggregateAuditOverflow,
  type AnswerAppend,
  appendAnswerRecord,
  AUDIT_PAGE_SIZE,
  AUDIT_PAGE_SQL,
  auditDayBounds,
  type AuditPageFilters,
  auditPageFilters,
  type AuditPageOutcome,
  type AuditRecordView,
  OVERFLOW_ROWS_PER_TICK,
  readAuditPage,
  utcDay,
} from "./audit/store.ts";
export {
  AUDIT_CAP_REACHED,
  AUDIT_DAILY_CAPS,
  AUDIT_PATHS,
  AUDIT_RESULTS,
  AUDIT_WRITE_FAILED,
  type AuditPath,
  type AuditResult,
  AUTOMATIC_PATHS,
  type AutomaticPath,
  isAuditRef,
  LANE_PROPOSAL_KINDS,
  type LaneProposalKind,
  RISK_CLASSES,
  type RiskClass,
  SUBJECT_PATHS,
  type SubjectPath,
  type SubjectPrincipalKind,
} from "./audit/vocabulary.ts";
export {
  type AlarmClaim,
  alarmClaimWrite,
  type LaneRange,
  lanePrincipal,
  laneTickRecord,
  laneWroteAny,
  type LaneWrites,
  LEASE_EXPIRY_JOB,
  leaseExpiryWrite,
  occurrenceRef,
} from "./audit/automatic.ts";
export {
  type CatalogueEntry,
  catalogueEntry,
  isOperationName,
  OPERATION_CATALOGUE,
  type OperationName,
  toolOperation,
} from "./operation-path/catalogue.ts";
export {
  type AnswerOutcome,
  type AnswerSink,
  type Classifier,
  type ExecuteContext,
  executeOperation,
} from "./operation-path/execute.ts";

export {
  type DelegatedExecution,
  DelegatedOperationError,
  type DelegatedErrorCode,
  validDelegatedExecution,
  executionFor,
  delegatedCan,
  delegatedReplay,
  delegatedWritesRemaining,
  bindDelegatedWrite,
  type ConfirmationInput,
  prepareDelegatedOperation,
  confirmDelegatedOperation,
  replayDelegatedConfirmation,
  delegatedBatchFailure,
  delegatedCommandFamilyAllowed,
} from "./delegation/execution.ts";

export { assertDelegatedReversal } from "./delegation/reversal.ts";

export {
  assertDelegatedJobReversal,
  delegatedJobSchema,
  delegatedJobPayloadSchema,
  delegatedJobResultSchema,
  type DelegatedJobResult,
  type DelegatedJobPayload,
} from "./delegation/settings.ts";

export {
  delegatedMaintenancePayloadSchema,
  delegatedMaintenanceSchema,
  delegatedMaintenanceResultSchema,
} from "./delegation/maintenance.ts";

export {
  delegatedSurveyPayloadSchema,
  delegatedSurveySchema,
  delegatedSurveyResultSchema,
  OPERATOR_ONLY_HEADER,
  type DelegatedSurveyPayload,
} from "./delegation/survey.ts";

export {
  readEconomicRowReadinessForGrant,
  type EconomicRowReadinessReadOutcome,
} from "./query/economic-row-readiness-read.ts";

export {
  readCardSettlementsForGrant,
  readCardSettlementStatementsForGrant,
  readCardOwnershipForGrant,
  CARD_SETTLEMENT_PROPOSAL_ID,
  CARD_SETTLEMENTS_MAX_OFFSET,
  CARD_SETTLEMENT_STATEMENT_KEY_MAX,
  type CardSettlementsReadOutcome,
} from "./query/card-settlements-read.ts";
