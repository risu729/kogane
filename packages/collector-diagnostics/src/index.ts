// Operational metadata only. Never forward exception text, stack, URLs, or provider bodies.
const SOURCES = new Set([
  "mobile-suica",
  "myjcb",
  "sbi-securities",
  "sbi-vc-trade",
  "vpass",
  "smbc-direct",
  "prestia-globalpass",
  "st-george",
]);
const STAGES = new Set([
  "configuration",
  "browser-bootstrap",
  "browser-collection",
  "history-collection",
  "pagination",
  "artifact-write",
  "manifest-write",
  // U09: the shared DATA target writes the run's terminal manifest instead of
  // a per-source collector manifest and a central import.
  "terminal-write",
  // Vpass: the card run's shared DATA write (`persistCardRun`), after the
  // provider collection itself succeeded.
  "shared-persist",
  "central-import",
  "connection-collection",
  "domestic-collection",
  "main-site-collection",
  "foreign-collection",
  "session-load",
  "session-persist",
  "collection",
  "reauthentication",
  "keepalive",
  "session-open",
  "card-selection",
  "statement-discovery",
  "statement-collection",
  "card-collection",
  "balance-collection",
  "transactions-collection",
  "progress-persist",
  "browser-close",
  "logout",
  "retry-scheduled",
  "container-start",
  "container-request",
  "container-destroy",
  "gateway-cash-balances",
  "gateway-account-margin",
  "gateway-position-summary",
  "gateway-executions-recent",
  "gateway-executions-historical",
  "gateway-cashflows-historical",
  "gateway-cashflows-all-recent",
  "gateway-cashflows-all-historical",
  "gateway-report-list",
  "gateway-monthly-report",
  "gateway-pnl-data",
  // Mobile Suica: the parts of the browser login, so a timeout names its wait.
  "browser-launch",
  "login-page-open",
  "passkey-form",
  "passkey-challenge",
  "passkey-assertion",
  "login-return",
  "history-page-open",
]);
const ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "TimeoutError",
  "AbortError",
  "DOMException",
  "DataError",
  "InvalidAccessError",
  "NotSupportedError",
  "OperationError",
  "HumanRequiredError",
  "StopConditionError",
  "HistoryBoundaryError",
  "GlobalPassSanitizerError",
]);
/**
 * GLOBAL PASS container failure codes and the category each one is. A code
 * here never reads `unknown`: the code itself says which step failed.
 */
const GLOBALPASS_STEP_CATEGORIES = new Map<string, SafeErrorDetails["category"]>([
  ["globalpass_relay_start_failed", "runtime"],
  ["globalpass_browser_launch_failed", "runtime"],
  ["globalpass_login_page_failed", "network"],
  ["globalpass_challenge_failed", "runtime"],
  ["globalpass_challenge_timeout", "challenge"],
  ["globalpass_challenge_denied", "challenge"],
  ["globalpass_login_submit_failed", "response"],
  ["globalpass_login_denied", "authentication"],
  ["globalpass_login_rejected", "authentication"],
  ["globalpass_activity_open_failed", "response"],
  ["globalpass_month_discovery_failed", "response"],
  ["globalpass_statement_read_failed", "response"],
  ["globalpass_browser_close_failed", "runtime"],
]);
const SAFE_CODES = new Set([
  // St.George's closed refusal vocabulary; no provider error text is admitted.
  "human-required",
  "login-rejected",
  "bank-request-error",
  "network-error",
  "unexpected-page",
  "navigation-denied",
  "invalid-credentials",
  "invalid-snapshot",
  "container-failed",
  "collection-interrupted",
  "invalid-configuration",
  "invalid-request",
  "runtime-unavailable",
  "runtime-failed",
  "deadline-exceeded",
  "authentication-challenge",
  "http-denied",
  "unexpected-route",
  "login-layout-unknown",
  "session-expired",
  "navigation-failed",
  "snapshot-shape",
  "account-limit",
  "snapshot-limit",
  "download-blocked",
  "history_request_failed",
  "history_session_expired",
  "history_response_invalid",
  "history_row_count_invalid",
  "history_boundary_unproven",
  "missing_session_seed",
  "missing_encryption_key",
  "missing_passkey_credential",
  "collector_non_json_response",
  "collector_gateway_rejected",
  "collector_invalid_gateway_envelope",
  "collector_missing_response_body",
  "collector_response_too_large",
  "session_seed_json_invalid",
  "transactions_service_time_unavailable",
  "transactions_rejected",
  "transactions_json_invalid",
  "challenge_expired",
  "challenge_missing",
  "session_missing",
  "approval_not_completed",
  // Mobile Suica: JRE ID waits for the owner to agree to its revised terms.
  "manual_agreement_required",
  "unknown-upstream-state",
  "passkey-browser-setup",
  "passkey-cdp-enable",
  "passkey-authenticator-add",
  "passkey-credential-add",
  "passkey-login-page",
  "passkey-control",
  "passkey-trigger",
  "passkey-assertion",
  "passkey-landing",
  "passkey-session-import",
  "collect-discovery",
  "collect-credit",
  "collect-credit-menu",
  "credit-menu-group",
  "collect-credit-first-detail",
  "collect-credit-past-months",
  "collect-credit-month-fetch",
  "collect-credit-month-parse",
  "collect-credit-export",
  "credit-ledger-headers",
  "credit-ledger-item-cell",
  "credit-ledger-cell-count",
  "credit-statement-state",
  "credit-statement-period",
  "collect-debit",
  // GLOBAL PASS: which check of the activity-page sanitizer refused a page.
  "globalpass_html_contract_invalid",
  "globalpass_html_redaction_failed",
  "globalpass_html_shape_unreviewed",
  "globalpass_html_utf8_invalid",
  // A collector's container (`packages/collection/src/{container-run,managed-container}.ts`).
  "container_exited",
  "container_image_missing",
  "container_not_ready",
  "container_run_superseded",
  "container_unavailable",
  // GLOBAL PASS: which container step failed (`container/failure.mjs`).
  ...GLOBALPASS_STEP_CATEGORIES.keys(),
]);

// The closed strings a failure's `shape` may carry (GLOBAL PASS: which
// sanitizer expectation refused a page, on which element and attribute class,
// in which phase; ADR 0026's amendment of 2026-09-28). Any other string in a
// shape is dropped, so a shape can carry nothing but these, booleans and counts.
const SAFE_SHAPE_STRINGS = new Set([
  "unknown",
  "input",
  "output",
  // expectations
  "utf8_invalid",
  "doctype_missing",
  "activity_heading_missing",
  "forbidden_token",
  "sentinel_present",
  "size_out_of_range",
  "css_url",
  "blocked_element",
  "duplicate_attribute",
  "http_equiv_unallowed",
  "url_attribute",
  "action_unallowed",
  "href_unallowed",
  "src_unallowed",
  "event_handler_unallowed",
  "credential_field",
  "hidden_name_unallowed",
  "hidden_value_missing",
  "variant_unmatched",
  "redaction_count_mismatch",
  "redacted_value_unexpected",
  "variant_changed",
  // elements
  "a",
  "button",
  "form",
  "img",
  "link",
  "meta",
  "script",
  "select",
  "style",
  "applet",
  "audio",
  "base",
  "embed",
  "fencedframe",
  "frame",
  "frameset",
  "iframe",
  "object",
  "portal",
  "source",
  "svg",
  "track",
  "video",
  "other",
  // attribute classes
  "action",
  "event_handler",
  "href",
  "http_equiv",
  "id",
  "name",
  "src",
  "type",
  "value",
  // Mobile Suica login-return: how the passkey assertion answered and where
  // the page was when it did not come back to Mobile Suica.
  "success-code",
  "other-code",
  "missing",
  "unavailable",
  "not-awaited",
  "jre-id",
  "mobilesuica",
  "blank",
  "login",
]);
// The closed keys a failure's `shape` may carry, at either level. Any other
// key is dropped, so no key can be built from what a page says.
const SAFE_SHAPE_KEYS = new Set([
  // the refusal
  "expectation",
  "phase",
  "element",
  "attribute",
  "summarized",
  "byteMagnitude",
  "textMagnitude",
  "elements",
  "contract",
  "landmarks",
  "forbiddenTokens",
  // elements: opening tags counted by name
  "table",
  "tr",
  "th",
  "td",
  "form",
  "input",
  "select",
  "button",
  "script",
  "style",
  "a",
  "link",
  "img",
  "meta",
  "title",
  "blocked",
  // contract: the counts the reviewed variants are defined by
  "forms",
  "staticActionForms",
  "hiddenInputs",
  "hiddenUnlisted",
  "cc",
  "engUseFlg",
  "nablarchHidden",
  "nablarchHiddenNonempty",
  "nablarchNeedsHiddenEncryption",
  "nablarchSubmit",
  "referenceDate",
  // landmarks
  "doctype",
  "activityHeading",
  "activityHeadingInTitle",
  "loginForm",
  "passwordField",
  "monthSelect",
  "sentinel",
  // forbiddenTokens
  "jsessionid",
  "token",
  "csrf",
  "turnstile",
  "session",
  "localStorage",
  // Mobile Suica login-return (`loginReturnShape`)
  "assertionResult",
  "pageOrigin",
  "pagePath",
  "dialogs",
  "visibleInputs",
  "visibleButtons",
  "idInput",
  "oneTimeCodeInput",
]);
const MAX_SHAPE_KEYS = 64;

type ShapeScalar = number | boolean | string;
export type SafeShape = Record<string, ShapeScalar | Record<string, ShapeScalar>>;

/**
 * Keeps only what a diagnostic `shape` may carry: at most two levels of
 * objects whose keys are in `SAFE_SHAPE_KEYS` and whose values are non-negative
 * safe integers, booleans or strings from `SAFE_SHAPE_STRINGS`. Everything
 * else is dropped. Returns `undefined` when nothing is left.
 */
export function safeShape(value: unknown): SafeShape | undefined {
  try {
    const outer = safeShapeLevel(value, true);
    return outer && Object.keys(outer).length > 0 ? (outer as SafeShape) : undefined;
  } catch {
    return undefined;
  }
}

function safeShapeLevel(
  value: unknown,
  nested: boolean,
): Record<string, ShapeScalar | Record<string, ShapeScalar>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const result: Record<string, ShapeScalar | Record<string, ShapeScalar>> = {};
  for (const [key, entry] of Object.entries(value).slice(0, MAX_SHAPE_KEYS)) {
    if (!SAFE_SHAPE_KEYS.has(key)) continue;
    if (typeof entry === "boolean") result[key] = entry;
    else if (typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0) {
      result[key] = entry;
    } else if (typeof entry === "string" && SAFE_SHAPE_STRINGS.has(entry)) result[key] = entry;
    else if (nested) {
      const inner = safeShapeLevel(entry, false);
      if (inner && Object.keys(inner).length > 0) {
        result[key] = inner as Record<string, ShapeScalar>;
      }
    }
  }
  return result;
}

export interface SafeErrorDetails {
  category:
    | "http"
    | "timeout"
    | "network"
    | "configuration"
    | "authentication"
    | "response"
    /** A bot check (GLOBAL PASS Turnstile) that did not pass. */
    | "challenge"
    /** The collector's own runtime: browser, local relay, container. */
    | "runtime"
    | "unknown";
  errorType: string;
  httpStatus?: number;
  code?: string;
}

/**
 * A thrown value's name as a closed code. An error's `name` is whatever its
 * thrower chose (a provider page script or a dependency included), so a log
 * line or a stored record carries it only when it is one of `ERROR_TYPES` or
 * one of the caller's own error names; any other name, a thrown value that is
 * not an `Error`, and a `name` getter that throws read `UnknownError`.
 */
export function closedErrorType(error: unknown, own: readonly string[] = []): string {
  try {
    return error instanceof Error ? closedErrorName(error.name, own) : "UnknownError";
  } catch {
    return "UnknownError";
  }
}

/**
 * A name received as data (from a container or another process), checked the
 * way `closedErrorType` checks a thrown one.
 */
export function closedErrorName(name: unknown, own: readonly string[] = []): string {
  return typeof name === "string" && (ERROR_TYPES.has(name) || own.includes(name))
    ? name
    : "UnknownError";
}

export function safeErrorDetails(error: unknown): SafeErrorDetails {
  try {
    return inspectError(error);
  } catch {
    return { category: "unknown", errorType: "UnknownError" };
  }
}

function inspectError(error: unknown): SafeErrorDetails {
  const name = error instanceof Error ? error.name : "UnknownError";
  const stepCode = error instanceof Error ? Reflect.get(error, "code") : undefined;
  const stepCategory =
    typeof stepCode === "string" ? GLOBALPASS_STEP_CATEGORIES.get(stepCode) : undefined;
  const details: SafeErrorDetails = {
    category: "unknown",
    errorType: closedErrorName(name),
  };
  if (!(error instanceof Error)) return details;
  // An exception message is inspected only for known shapes; it is never emitted.
  const message = error.message;
  const status = Reflect.get(error, "httpStatus") ?? Reflect.get(error, "status");
  const knownStatus = /^(?:collector_http_|history_http_)([1-5][0-9]{2})$/u.exec(message)?.[1];
  const numericStatus =
    typeof status === "number" ? status : knownStatus ? Number(knownStatus) : undefined;
  if (stepCategory !== undefined) {
    details.category = stepCategory;
  } else if (
    numericStatus !== undefined &&
    Number.isInteger(numericStatus) &&
    numericStatus >= 100 &&
    numericStatus <= 599
  ) {
    details.httpStatus = numericStatus;
    details.category = "http";
  } else if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /^(?:Network connection lost\.?|fetch failed)$/u.test(message)
  ) {
    details.category = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
  } else if (
    /^Missing Worker secret(?: binding)?: [A-Z0-9_]+$/u.test(message) ||
    /^missing_(?:session_seed|encryption_key|passkey_credential)$/u.test(message)
  ) {
    details.category = "configuration";
  } else if (name === "HumanRequiredError" || message === "history_session_expired") {
    details.category = "authentication";
  } else if (name === "SyntaxError" || name === "StopConditionError" || SAFE_CODES.has(message)) {
    details.category = "response";
  }
  const code = Reflect.get(error, "code");
  if (typeof code === "string" && SAFE_CODES.has(code)) details.code = code;
  else if (SAFE_CODES.has(message)) details.code = message;
  return details;
}

/**
 * The shape a thrown error carries for its step's failure line, set by
 * `withDiagnosticShape`. `emit` keeps it only as `safeShape` allows.
 */
const DIAGNOSTIC_SHAPE = Symbol.for("kogane.collector-diagnostic.shape");

/**
 * Attaches a closed shape (closed strings, booleans and counts) to an error, so
 * the failing `step` line says more than the error type. Returns the same error.
 */
export function withDiagnosticShape<E>(error: E, shape: unknown): E {
  try {
    if (typeof error === "object" && error !== null) Reflect.set(error, DIAGNOSTIC_SHAPE, shape);
  } catch {
    /* A frozen error keeps its line without a shape. */
  }
  return error;
}

function diagnosticShapeOf(error: unknown): unknown {
  try {
    return typeof error === "object" && error !== null
      ? Reflect.get(error, DIAGNOSTIC_SHAPE)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface DiagnosticsOptions {
  /**
   * Told the stage a `step` runs, and the outer one (or `undefined`) when it
   * ends, so a `collector-trace` emitter (`trace.ts`) can name the stage of
   * its lines: pass `trace.setStage`.
   */
  onStage?: (stage: string | undefined) => void;
}

export function createDiagnostics(source: string, runId: string, options: DiagnosticsOptions = {}) {
  let currentStage: string | undefined;
  function enterStage(stage: string | undefined): void {
    currentStage = stage;
    try {
      options.onStage?.(stage);
    } catch {
      /* Observability must not change the step's result. */
    }
  }
  const startedAt = Date.now();
  const safeSource = SOURCES.has(source) ? source : "unknown";
  const safeRunId =
    /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/iu.test(
      runId,
    )
      ? runId
      : "unknown";
  function emit(
    stage: string,
    outcome: string,
    durationMs: number,
    error?: unknown,
    shape?: unknown,
  ): void {
    const kept = outcome === "failed" && shape !== undefined ? safeShape(shape) : undefined;
    const record = {
      event: "collector-diagnostic",
      source: safeSource,
      runId: safeRunId,
      stage: stage === "terminal" || STAGES.has(stage) ? stage : "unknown",
      outcome,
      durationMs: Math.max(0, durationMs),
      // `terminal` reports the run's status, not an error: a failed run's
      // terminal line carries no error fields (they would read UnknownError).
      ...(outcome === "failed" && stage !== "terminal" ? safeErrorDetails(error) : {}),
      ...(kept ? { shape: kept } : {}),
    };
    // Observability must not change the result of a provider or storage operation.
    try {
      if (outcome === "failed") console.error(JSON.stringify(record));
      else console.log(JSON.stringify(record));
    } catch {
      /* Logging is best effort. */
    }
  }
  return {
    async step<T>(stage: string, operation: () => T | Promise<T>): Promise<T> {
      const start = Date.now();
      const outerStage = currentStage;
      enterStage(stage);
      emit(stage, "started", 0);
      try {
        const result = await operation();
        emit(stage, "success", Date.now() - start);
        return result;
      } catch (error) {
        emit(stage, "failed", Date.now() - start, error, diagnosticShapeOf(error));
        throw error;
      } finally {
        enterStage(outerStage);
      }
    },
    retry(stage: string, retryCount: number, retryScheduled: boolean): void {
      try {
        console.warn(
          JSON.stringify({
            event: "collector-retry",
            source: safeSource,
            runId: safeRunId,
            stage: STAGES.has(stage) ? stage : "unknown",
            retryCount: Number.isSafeInteger(retryCount) && retryCount >= 0 ? retryCount : 0,
            retryScheduled: retryScheduled === true,
          }),
        );
      } catch {
        /* Logging must not prevent the existing retry from being scheduled. */
      }
    },
    /**
     * `context.shape` is kept only as `safeShape` allows: closed strings,
     * booleans and counts, never text.
     */
    failure(stage: string, error: unknown, context?: { shape?: unknown }): void {
      emit(stage, "failed", Date.now() - startedAt, error, context?.shape);
    },
    finish(status: "success" | "partial" | "failed"): void {
      emit("terminal", status, Date.now() - startedAt);
    },
  };
}
