// GENERATED from packages/collector-diagnostics/src/container.ts: do not edit.
// The collector-trace emitter (ADR 0135) for a container that cannot import
// packages/. Rewrite with `mise run //packages/collector-diagnostics:container-trace`.
// source-sha256: c47099279df2114b8b537a876244b8b079d09743bac3dba3ee07d38f12430ef6
// src/index.ts
var SOURCES = new Set([
  "mobile-suica",
  "myjcb",
  "sbi-securities",
  "sbi-vc-trade",
  "vpass",
  "smbc-direct",
  "prestia-globalpass",
  "st-george"
]);
var STAGES = new Set([
  "configuration",
  "browser-bootstrap",
  "browser-collection",
  "history-collection",
  "pagination",
  "artifact-write",
  "manifest-write",
  "terminal-write",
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
  "browser-launch",
  "login-page-open",
  "passkey-form",
  "passkey-challenge",
  "passkey-assertion",
  "login-return",
  "history-page-open"
]);
var ERROR_TYPES = new Set([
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
  "GlobalPassSanitizerError"
]);
var GLOBALPASS_STEP_CATEGORIES = new Map([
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
  ["globalpass_browser_close_failed", "runtime"]
]);
var SAFE_CODES = new Set([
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
  "globalpass_html_contract_invalid",
  "globalpass_html_redaction_failed",
  "globalpass_html_shape_unreviewed",
  "globalpass_html_utf8_invalid",
  "container_exited",
  "container_image_missing",
  "container_not_ready",
  "container_run_superseded",
  "container_unavailable",
  ...GLOBALPASS_STEP_CATEGORIES.keys()
]);
var SAFE_SHAPE_STRINGS = new Set([
  "unknown",
  "input",
  "output",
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
  "action",
  "event_handler",
  "href",
  "http_equiv",
  "id",
  "name",
  "src",
  "type",
  "value",
  "success-code",
  "other-code",
  "missing",
  "unavailable",
  "not-awaited",
  "jre-id",
  "mobilesuica",
  "blank",
  "login"
]);
var SAFE_SHAPE_KEYS = new Set([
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
  "doctype",
  "activityHeading",
  "activityHeadingInTitle",
  "loginForm",
  "passwordField",
  "monthSelect",
  "sentinel",
  "jsessionid",
  "token",
  "csrf",
  "turnstile",
  "session",
  "localStorage",
  "assertionResult",
  "pageOrigin",
  "pagePath",
  "dialogs",
  "visibleInputs",
  "visibleButtons",
  "idInput",
  "oneTimeCodeInput"
]);
function closedErrorName(name, own = []) {
  return typeof name === "string" && (ERROR_TYPES.has(name) || own.includes(name)) ? name : "UnknownError";
}
function safeErrorDetails(error) {
  try {
    return inspectError(error);
  } catch {
    return { category: "unknown", errorType: "UnknownError" };
  }
}
function inspectError(error) {
  const name = error instanceof Error ? error.name : "UnknownError";
  const stepCode = error instanceof Error ? Reflect.get(error, "code") : undefined;
  const stepCategory = typeof stepCode === "string" ? GLOBALPASS_STEP_CATEGORIES.get(stepCode) : undefined;
  const details = {
    category: "unknown",
    errorType: closedErrorName(name)
  };
  if (!(error instanceof Error))
    return details;
  const message = error.message;
  const status = Reflect.get(error, "httpStatus") ?? Reflect.get(error, "status");
  const knownStatus = /^(?:collector_http_|history_http_)([1-5][0-9]{2})$/u.exec(message)?.[1];
  const numericStatus = typeof status === "number" ? status : knownStatus ? Number(knownStatus) : undefined;
  if (stepCategory !== undefined) {
    details.category = stepCategory;
  } else if (numericStatus !== undefined && Number.isInteger(numericStatus) && numericStatus >= 100 && numericStatus <= 599) {
    details.httpStatus = numericStatus;
    details.category = "http";
  } else if (name === "TimeoutError" || name === "AbortError" || /^(?:Network connection lost\.?|fetch failed)$/u.test(message)) {
    details.category = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
  } else if (/^Missing Worker secret(?: binding)?: [A-Z0-9_]+$/u.test(message) || /^missing_(?:session_seed|encryption_key|passkey_credential)$/u.test(message)) {
    details.category = "configuration";
  } else if (name === "HumanRequiredError" || message === "history_session_expired") {
    details.category = "authentication";
  } else if (name === "SyntaxError" || name === "StopConditionError" || SAFE_CODES.has(message)) {
    details.category = "response";
  }
  const code = Reflect.get(error, "code");
  if (typeof code === "string" && SAFE_CODES.has(code))
    details.code = code;
  else if (SAFE_CODES.has(message))
    details.code = message;
  return details;
}
var DIAGNOSTIC_SHAPE = Symbol.for("kogane.collector-diagnostic.shape");

// src/redact.ts
var MAX_TEXT_LENGTH = 200;
var SECRET_MARK = "<secret>";
var SECRET_SENTINEL = "";
var TOKEN_MARK = "<token>";
var EMAIL_MARK = "<email>";
var QUERY_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u;
var DIGIT_RUN = /[0-9０-９](?:[0-9０-９ \-‐－]*[0-9０-９])?/gu;
var DIGIT = /[0-9０-９]/gu;
var TOKEN_CANDIDATE = /[A-Za-z0-9+/=_.-]{16,}/gu;
var EMAIL = /(?<![^\s@"'<>()[\]{}、。,;:：])[^\s@"'<>()[\]{}、。,;:：]+@[^\s@"'<>()[\]{}、。,;:：]+\.[A-Za-z]{2,}/gu;
var HONORIFIC = /(?<![^\s、。,，.．:：|｜()（）[\]「」『』【】<>"'・/／])[^\s、。,，.．:：|｜()（）[\]「」『』【】<>"'・/／]+(様|さん)/gu;
var URL_IN_TEXT = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>`]+/giu;
var QUERY_VALUE_IN_TEXT = /([?&;][A-Za-z0-9_.[\]-]{1,64}=)[^\s&;#"'<>]+/gu;
var QUOTED = /"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\u201C[^\u201C\u201D\n]*\u201D|「[^「」\n]*」/gu;
var ELEMENT_PREVIEW = /<[^<>\n]*>/gu;
var CALL_LOG = /\bCall log:/u;
function maskDigits(text) {
  return text.replace(DIGIT_RUN, (run) => {
    const digits = run.match(DIGIT) ?? [];
    return digits.length >= 4 ? `**${digits.slice(-2).join("")}` : run;
  });
}
var IDENTIFIER = /^(?:[a-z]+(?:[_-][a-z0-9]+)+|[A-Z]+(?:_[A-Z0-9]+)+)$/u;
function isTokenLike(candidate) {
  if (IDENTIFIER.test(candidate))
    return false;
  const letters = candidate.match(/[A-Za-z]/gu)?.length ?? 0;
  const digits = candidate.match(/[0-9]/gu)?.length ?? 0;
  return letters >= 2 && digits >= 2;
}
function maskTokens(text) {
  return text.replace(TOKEN_CANDIDATE, (candidate) => isTokenLike(candidate) ? TOKEN_MARK : candidate);
}
function standsAt(text, secret, index) {
  if (!/^[0-9]+$/u.test(secret))
    return true;
  const before = text[index - 1] ?? "";
  const after = text[index + secret.length] ?? "";
  return !/[0-9]/u.test(before) && !/[0-9]/u.test(after);
}
function replaceSecret(text, secret) {
  let result = "";
  let from = 0;
  for (let index = text.indexOf(secret);index >= 0; index = text.indexOf(secret, index + 1)) {
    if (index < from || !standsAt(text, secret, index))
      continue;
    result += text.slice(from, index) + SECRET_SENTINEL;
    from = index + secret.length;
  }
  return result + text.slice(from);
}
function scrubSecrets(text, secrets) {
  let result = text;
  const ordered = [...secrets].filter((secret) => secret.length >= 3).sort((a, b) => b.length - a.length);
  for (const secret of ordered)
    result = replaceSecret(result, secret);
  return result;
}
function cap(text) {
  const chars = Array.from(text);
  return chars.length > MAX_TEXT_LENGTH ? `${chars.slice(0, MAX_TEXT_LENGTH).join("")}…` : text;
}
var SCREEN_NAME = /^(?:[A-Z]{2,}[0-9]{1,9}|[A-Za-z]{2,}[0-9]{1,6})[A-Za-z]*(?:\.[A-Za-z]{1,8})?$/u;
function containsSecret(text, secrets) {
  return secrets.some((secret) => secret.length >= 3 && replaceSecret(text, secret) !== text);
}
function redactSegment(raw, secrets) {
  let segment = raw.split(";", 1)[0] ?? "";
  segment = segment.replace(/\([A-Z]\([^()]*\)\)/gu, "");
  if (segment === "")
    return segment;
  if (containsSecret(segment, secrets))
    return "*";
  if (segment.includes("%") || segment.includes("@"))
    return "*";
  if (SCREEN_NAME.test(segment))
    return segment;
  if (/^[A-Za-z0-9+/=_.-]{16,}$/u.test(segment) && isTokenLike(segment))
    return "*";
  return maskDigits(segment);
}
function redactUrl(input, base, secrets = []) {
  try {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : typeof Request !== "undefined" && input instanceof Request ? input.url : undefined;
    if (href === undefined)
      return;
    const url = base === undefined ? new URL(href) : new URL(href, base);
    if (url.protocol !== "https:" && url.protocol !== "http:")
      return;
    const held = [...secrets];
    const path = cap(url.pathname.split("/").map((segment) => redactSegment(segment, held)).join("/"));
    const queryKeys = [...new Set([...url.searchParams.keys()])].filter((key) => QUERY_KEY.test(key) && !containsSecret(key, held) && (SCREEN_NAME.test(key) || maskDigits(key) === key) && !(key.length >= 16 && isTokenLike(key))).slice(0, 16);
    return { host: url.hostname.toLowerCase(), path, queryKeys };
  } catch {
    return;
  }
}
function redactText(value, secrets = [], options = {}) {
  try {
    if (typeof value !== "string")
      return;
    let text = scrubSecrets(value, secrets);
    if (options.message) {
      const callLog = CALL_LOG.exec(text);
      if (callLog)
        text = text.slice(0, callLog.index);
      text = (text.split(/\r?\n/u, 1)[0] ?? "").replace(QUOTED, '"…"');
      text = text.replace(ELEMENT_PREVIEW, "<…>");
    }
    const parts = [];
    let last = 0;
    for (const match of text.matchAll(URL_IN_TEXT)) {
      parts.push(redactPlain(text.slice(last, match.index)));
      const url = redactUrl(match[0]);
      parts.push(url ? `${url.host}${url.path}` : "<url>");
      last = match.index + match[0].length;
    }
    parts.push(redactPlain(text.slice(last)));
    const result = cap(parts.join("").replace(/\s+/gu, " ").trim().split(SECRET_SENTINEL).join(SECRET_MARK));
    return result === "" ? undefined : result;
  } catch {
    return;
  }
}
function redactPlain(text) {
  return maskDigits(maskTokens(text.replace(QUERY_VALUE_IN_TEXT, "$1*").replace(EMAIL, EMAIL_MARK).replace(HONORIFIC, (_match, suffix) => `<name>${suffix}`)));
}

// src/trace.ts
var MAX_TRACE_LINES = 600;
var DROPPED_REPORT_EVERY = 100;
var NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
var RUN_ID = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/iu;
var NET_ERROR = /^net::ERR_[A-Z_]+$/u;
async function readPageContext(page, timeoutMs = 2000) {
  if (!page)
    return;
  let url;
  try {
    url = page.url();
  } catch {
    url = undefined;
  }
  let timer;
  let read;
  try {
    read = Promise.resolve(page.title()).catch(() => {
      return;
    });
  } catch {
    read = Promise.resolve(undefined);
  }
  const title = await Promise.race([
    read,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    })
  ]);
  clearTimeout(timer);
  return {
    ...url === undefined ? {} : { url },
    ...typeof title === "string" ? { title } : {}
  };
}
function safeName(name) {
  return typeof name === "string" && name.length <= 64 && NAME.test(name) ? name : "unknown";
}
function contentTypeClass(header) {
  if (!header)
    return;
  const type = header.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/xhtml+xml")
    return "html";
  if (type === "application/json" || type.endsWith("+json"))
    return "json";
  if (type === "text/csv")
    return "csv";
  if (type === "application/pdf")
    return "pdf";
  if (type.startsWith("text/"))
    return "text";
  return "other";
}
function errorMessage(error) {
  try {
    return error instanceof Error ? error.message : undefined;
  } catch {
    return;
  }
}
function httpMethod(value) {
  const method = typeof value === "string" ? value.toUpperCase() : "";
  return /^[A-Z]{3,7}$/u.test(method) ? method : "OTHER";
}
function randomInvocation() {
  try {
    const bytes = new Uint8Array(3);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return "unknown";
  }
}
var consoleSink = {
  log: (line) => console.log(line),
  warn: (line) => console.warn(line)
};
function createTrace(source, runId, options = {}) {
  const sink = options.sink ?? consoleSink;
  const now = options.now ?? Date.now;
  const maxLines = options.maxLines ?? MAX_TRACE_LINES;
  const base = {
    event: "collector-trace",
    source: safeName(source),
    runId: typeof runId === "string" && RUN_ID.test(runId) ? runId : "unknown",
    invocation: randomInvocation()
  };
  const secrets = new Set;
  let seq = 0;
  let written = 0;
  let dropped = 0;
  let stage;
  let op;
  function write(record, failed) {
    try {
      if (written >= maxLines && !failed) {
        dropped += 1;
        if (dropped % DROPPED_REPORT_EVERY !== 0)
          return;
        record = { kind: "dropped", dropped };
      }
      seq += 1;
      written += 1;
      const line = JSON.stringify({
        ...base,
        seq,
        ...stage === undefined ? {} : { stage },
        ...op === undefined ? {} : { op },
        ...record
      });
      if (failed)
        sink.warn(line);
      else
        sink.log(line);
    } catch {}
  }
  function text(value, message = false) {
    return redactText(value, secrets, { message });
  }
  function failureFields(error) {
    const message = text(errorMessage(error), true);
    return { ...safeErrorDetails(error), ...message === undefined ? {} : { message } };
  }
  function responseFields(url, header) {
    const location = header("location");
    const redirect = location && url ? redactUrl(location, `https://${url.host}/`, secrets) : undefined;
    const lengthHeader = header("content-length");
    const length = Number(lengthHeader);
    const contentType = contentTypeClass(header("content-type"));
    return {
      ...redirect ? { location: { host: redirect.host, path: redirect.path } } : {},
      ...contentType ? { contentType } : {},
      ...lengthHeader !== null && Number.isSafeInteger(length) && length >= 0 ? { bytes: length } : {}
    };
  }
  function pageFields(context) {
    if (!context)
      return;
    const url = context.url === undefined ? undefined : redactUrl(context.url, undefined, secrets);
    const title = text(context.title);
    const notice = text(context.notice);
    const page = {
      ...url ? { host: url.host, path: url.path } : {},
      ...title === undefined ? {} : { title },
      ...notice === undefined ? {} : { notice }
    };
    return Object.keys(page).length > 0 ? page : undefined;
  }
  return {
    invocation: base.invocation,
    secret(value) {
      if (typeof value === "string" && value.length >= 3)
        secrets.add(value);
    },
    setStage(name) {
      stage = name === undefined ? undefined : safeName(name);
    },
    async op(name, operation, opts = {}) {
      const kind = opts.kind ?? "op";
      const timeout = typeof opts.timeoutMs === "number" && Number.isSafeInteger(opts.timeoutMs) ? { timeoutMs: opts.timeoutMs } : {};
      const outer = op;
      op = safeName(name);
      const start = now();
      write({ kind, outcome: "started", ...timeout }, false);
      try {
        const result = await operation();
        write({ kind, outcome: "success", durationMs: Math.max(0, now() - start), ...timeout }, false);
        return result;
      } catch (error) {
        let page;
        try {
          page = pageFields(await opts.page?.());
        } catch {
          page = undefined;
        }
        write({
          kind,
          outcome: "failed",
          durationMs: Math.max(0, now() - start),
          ...timeout,
          ...failureFields(error),
          ...page ? { page } : {}
        }, true);
        throw error;
      } finally {
        op = outer;
      }
    },
    fetch(fetchImpl) {
      return async (input, init) => {
        const start = now();
        let method = "GET";
        let url;
        try {
          method = httpMethod(init?.method ?? (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET"));
          url = redactUrl(input, undefined, secrets);
        } catch {
          url = undefined;
        }
        const target = url ? { host: url.host, path: url.path, queryKeys: url.queryKeys } : {};
        let response;
        try {
          response = await fetchImpl(input, init);
        } catch (error) {
          write({
            kind: "http",
            method,
            ...target,
            durationMs: Math.max(0, now() - start),
            ...failureFields(error)
          }, true);
          throw error;
        }
        try {
          write({
            kind: "http",
            method,
            ...target,
            status: response.status,
            durationMs: Math.max(0, now() - start),
            ...response.redirected ? { redirected: true } : {},
            ...responseFields(url, (name) => response.headers.get(name))
          }, response.status >= 400);
        } catch {}
        return response;
      };
    },
    response(details) {
      try {
        const url = redactUrl(details.url, undefined, secrets);
        const status = Number.isSafeInteger(details.status) ? details.status : 0;
        const headers = details.headers ?? {};
        write({
          kind: "http",
          method: httpMethod(details.method ?? "GET"),
          ...url ? { host: url.host, path: url.path, queryKeys: url.queryKeys } : {},
          status,
          ...responseFields(url, (name) => {
            const value = headers[name];
            return typeof value === "string" ? value : null;
          })
        }, status >= 400);
      } catch {}
    },
    failure(name, error, context) {
      const outer = op;
      op = safeName(name);
      try {
        const page = pageFields(context);
        write({ kind: "op", outcome: "failed", ...failureFields(error), ...page ? { page } : {} }, true);
      } catch {} finally {
        op = outer;
      }
    },
    requestFailed(requestUrl, errorText) {
      const url = redactUrl(requestUrl, undefined, secrets);
      write({
        kind: "http",
        ...url ? { host: url.host, path: url.path } : {},
        ...typeof errorText === "string" && NET_ERROR.test(errorText) ? { netError: errorText } : { netError: "other" }
      }, true);
    },
    page(context) {
      const page = pageFields(context);
      if (page)
        write({ kind: "page", ...page }, false);
    },
    count(name, value) {
      if (!Number.isSafeInteger(value) || value < 0)
        return;
      write({ kind: "count", name: safeName(name), value }, false);
    }
  };
}
// src/page.ts
function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return;
  }
}
var TRACED_RESOURCES = new Set(["document", "xhr", "fetch"]);
function observePage(page, trace, options = {}) {
  const counted = (url) => {
    const host = hostOf(url);
    return options.hosts === undefined || host !== undefined && options.hosts.has(host);
  };
  page.on("response", (response) => {
    try {
      const request = response.request();
      if (!TRACED_RESOURCES.has(request.resourceType()) || !counted(response.url()))
        return;
      trace.response({
        url: response.url(),
        method: request.method(),
        status: response.status(),
        headers: response.headers()
      });
    } catch {}
  });
  page.on("requestfailed", (request) => {
    try {
      const type = request.resourceType();
      if (!TRACED_RESOURCES.has(type) || !counted(request.url()))
        return;
      const errorText = request.failure()?.errorText;
      if (type === "document" && errorText === "net::ERR_ABORTED")
        return;
      trace.requestFailed(request.url(), errorText);
    } catch {}
  });
  page.on("framenavigated", (frame) => {
    try {
      if (frame === page.mainFrame())
        trace.page({ url: frame.url() });
    } catch {}
  });
}
export {
  createTrace,
  observePage,
  readPageContext
};
