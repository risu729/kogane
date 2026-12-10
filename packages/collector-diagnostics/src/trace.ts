// Detailed per-request and per-wait lines for collectors (`collector-trace`,
// ADR 0135). The coarse `collector-diagnostic` stage lines stay in
// `index.ts`; this module adds what happened inside a stage: every request
// with its status and timing, every named operation and wait with its
// outcome, and counts. Text fields are provider or exception text passed
// through `redact.ts`; secrets the collector holds are removed by exact match.

import { safeErrorDetails } from "./index";
import { redactText, redactUrl } from "./redact";

/** Trace lines one emitter writes before it only writes failures. */
const MAX_TRACE_LINES = 600;
const DROPPED_REPORT_EVERY = 100;

const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const RUN_ID =
  /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/iu;
const NET_ERROR = /^net::ERR_[A-Z_]+$/u;

export interface TraceSink {
  log(line: string): void;
  warn(line: string): void;
}

export interface TraceOptions {
  /** Where lines go; the console by default. */
  sink?: TraceSink;
  /** Lines written before only failures are; `MAX_TRACE_LINES` by default. */
  maxLines?: number;
  now?: () => number;
}

export interface OpOptions {
  /** `wait` for a wait on a page or a response; `op` (the default) otherwise. */
  kind?: "op" | "wait";
  timeoutMs?: number;
  /**
   * Where a browser page was when the operation ended (only read when it
   * failed): its URL, title and the text of the collector's known notice
   * element. Every field is redacted.
   */
  page?: () => PageContext | undefined | Promise<PageContext | undefined>;
}

/** A response a browser page received, as Playwright and Puppeteer report it. */
export interface BrowserResponse {
  url: unknown;
  method?: unknown;
  status: unknown;
  /** The response headers, names in lower case. */
  headers?: Record<string, string>;
}

export interface PageContext {
  url?: string;
  title?: string;
  notice?: string;
}

/**
 * Where a browser page is, for a failed wait's line; never throws. The title
 * is a script in the page, which stops answering while a dialog is open, so
 * it is given `timeoutMs` and dropped after that; the URL needs no script.
 */
export async function readPageContext(
  page: { url(): string; title(): Promise<string> } | undefined,
  timeoutMs = 2_000,
): Promise<PageContext | undefined> {
  if (!page) return undefined;
  let url: string | undefined;
  try {
    url = page.url();
  } catch {
    url = undefined;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let read: Promise<string | undefined>;
  try {
    read = Promise.resolve(page.title()).catch(() => undefined);
  } catch {
    read = Promise.resolve(undefined);
  }
  const title = await Promise.race([
    read,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  return {
    ...(url === undefined ? {} : { url }),
    ...(typeof title === "string" ? { title } : {}),
  };
}

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function safeName(name: unknown): string {
  return typeof name === "string" && name.length <= 64 && NAME.test(name) ? name : "unknown";
}

function contentTypeClass(header: string | null): string | undefined {
  if (!header) return undefined;
  const type = header.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type === "application/json" || type.endsWith("+json")) return "json";
  if (type === "text/csv") return "csv";
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("text/")) return "text";
  return "other";
}

function errorMessage(error: unknown): unknown {
  try {
    return error instanceof Error ? error.message : undefined;
  } catch {
    return undefined;
  }
}

function httpMethod(value: unknown): string {
  const method = typeof value === "string" ? value.toUpperCase() : "";
  return /^[A-Z]{3,7}$/u.test(method) ? method : "OTHER";
}

function randomInvocation(): string {
  try {
    const bytes = new Uint8Array(3);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return "unknown";
  }
}

const consoleSink: TraceSink = {
  log: (line) => console.log(line),
  warn: (line) => console.warn(line),
};

/**
 * The trace emitter of one Worker, Durable Object or container invocation of
 * a run. `invocation` tells apart the invocations of one run (a run can span
 * many alarms); `seq` counts the lines of this invocation.
 *
 * Logging never changes a result: every write is best effort, an operation's
 * value or error passes through unchanged, and a request's `Response` is
 * returned without reading its body.
 */
export function createTrace(source: string, runId: string, options: TraceOptions = {}) {
  const sink = options.sink ?? consoleSink;
  const now = options.now ?? Date.now;
  const maxLines = options.maxLines ?? MAX_TRACE_LINES;
  const base = {
    event: "collector-trace",
    source: safeName(source),
    runId: typeof runId === "string" && RUN_ID.test(runId) ? runId : "unknown",
    invocation: randomInvocation(),
  };
  const secrets = new Set<string>();
  let seq = 0;
  let written = 0;
  let dropped = 0;
  let stage: string | undefined;
  let op: string | undefined;

  function write(record: Record<string, unknown>, failed: boolean): void {
    try {
      if (written >= maxLines && !failed) {
        dropped += 1;
        if (dropped % DROPPED_REPORT_EVERY !== 0) return;
        record = { kind: "dropped", dropped };
      }
      seq += 1;
      written += 1;
      const line = JSON.stringify({
        ...base,
        seq,
        ...(stage === undefined ? {} : { stage }),
        ...(op === undefined ? {} : { op }),
        ...record,
      });
      if (failed) sink.warn(line);
      else sink.log(line);
    } catch {
      /* Logging is best effort. */
    }
  }

  function text(value: unknown, message = false): string | undefined {
    return redactText(value, secrets, { message });
  }

  function failureFields(error: unknown): Record<string, unknown> {
    const message = text(errorMessage(error), true);
    return { ...safeErrorDetails(error), ...(message === undefined ? {} : { message }) };
  }

  /** The redirect target, content type class and length of a response. */
  function responseFields(
    url: ReturnType<typeof redactUrl>,
    header: (name: string) => string | null,
  ): Record<string, unknown> {
    const location = header("location");
    const redirect =
      location && url ? redactUrl(location, `https://${url.host}/`, secrets) : undefined;
    const lengthHeader = header("content-length");
    const length = Number(lengthHeader);
    const contentType = contentTypeClass(header("content-type"));
    return {
      ...(redirect ? { location: { host: redirect.host, path: redirect.path } } : {}),
      ...(contentType ? { contentType } : {}),
      ...(lengthHeader !== null && Number.isSafeInteger(length) && length >= 0
        ? { bytes: length }
        : {}),
    };
  }

  function pageFields(context: PageContext | undefined): Record<string, unknown> | undefined {
    if (!context) return undefined;
    const url = context.url === undefined ? undefined : redactUrl(context.url, undefined, secrets);
    const title = text(context.title);
    const notice = text(context.notice);
    const page = {
      ...(url ? { host: url.host, path: url.path } : {}),
      ...(title === undefined ? {} : { title }),
      ...(notice === undefined ? {} : { notice }),
    };
    return Object.keys(page).length > 0 ? page : undefined;
  }

  return {
    invocation: base.invocation,

    /**
     * Registers a value the collector holds that must never appear in a line
     * (a password, a one-time code, a cookie value, a login ID). Any later
     * text field has it replaced by `<secret>` before the other rules run.
     */
    secret(value: unknown): void {
      if (typeof value === "string" && value.length >= 3) secrets.add(value);
    },

    /** The coarse stage later lines belong to; `createDiagnostics` sets it. */
    setStage(name: string | undefined): void {
      stage = name === undefined ? undefined : safeName(name);
    },

    /**
     * Runs one named operation and writes a `started` line and a `success` or
     * `failed` line. Lines written inside it (requests) carry its name as
     * `op`; nested operations restore the outer name when they end. The
     * name is one value per emitter, not an async context: operations on one
     * emitter run one at a time (two in `Promise.all` would label each other's
     * lines and leave a stale name behind).
     */
    async op<T>(name: string, operation: () => T | Promise<T>, opts: OpOptions = {}): Promise<T> {
      const kind = opts.kind ?? "op";
      const timeout =
        typeof opts.timeoutMs === "number" && Number.isSafeInteger(opts.timeoutMs)
          ? { timeoutMs: opts.timeoutMs }
          : {};
      const outer = op;
      op = safeName(name);
      const start = now();
      write({ kind, outcome: "started", ...timeout }, false);
      try {
        const result = await operation();
        write(
          { kind, outcome: "success", durationMs: Math.max(0, now() - start), ...timeout },
          false,
        );
        return result;
      } catch (error) {
        let page: Record<string, unknown> | undefined;
        try {
          page = pageFields(await opts.page?.());
        } catch {
          page = undefined;
        }
        write(
          {
            kind,
            outcome: "failed",
            durationMs: Math.max(0, now() - start),
            ...timeout,
            ...failureFields(error),
            ...(page ? { page } : {}),
          },
          true,
        );
        throw error;
      } finally {
        op = outer;
      }
    },

    /**
     * Wraps a fetch function: each request writes one `http` line when its
     * response headers arrive (or when it fails), with method, redacted host
     * and path, query key names, status, the redirect target of a manual
     * redirect, content type class, `content-length` and duration.
     */
    fetch(fetchImpl: FetchLike): FetchLike {
      return async (input, init) => {
        const start = now();
        let method = "GET";
        let url: ReturnType<typeof redactUrl>;
        try {
          method = httpMethod(
            init?.method ??
              (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET"),
          );
          url = redactUrl(input, undefined, secrets);
        } catch {
          url = undefined;
        }
        const target = url ? { host: url.host, path: url.path, queryKeys: url.queryKeys } : {};
        let response: Response;
        try {
          response = await fetchImpl(input, init);
        } catch (error) {
          write(
            {
              kind: "http",
              method,
              ...target,
              durationMs: Math.max(0, now() - start),
              ...failureFields(error),
            },
            true,
          );
          throw error;
        }
        try {
          write(
            {
              kind: "http",
              method,
              ...target,
              status: response.status,
              durationMs: Math.max(0, now() - start),
              ...(response.redirected ? { redirected: true } : {}),
              ...responseFields(url, (name) => response.headers.get(name)),
            },
            response.status >= 400,
          );
        } catch {
          /* Logging never changes the response. */
        }
        return response;
      };
    },

    /**
     * A response a browser page received (a document, XHR or fetch request):
     * one `http` line, as `fetch` writes for the collector's own requests,
     * without a duration. Of the headers only `location`, `content-type` and
     * `content-length` are read.
     */
    response(details: BrowserResponse): void {
      try {
        const url = redactUrl(details.url, undefined, secrets);
        const status = Number.isSafeInteger(details.status) ? (details.status as number) : 0;
        const headers = details.headers ?? {};
        write(
          {
            kind: "http",
            method: httpMethod(details.method ?? "GET"),
            ...(url ? { host: url.host, path: url.path, queryKeys: url.queryKeys } : {}),
            status,
            ...responseFields(url, (name) => {
              const value = headers[name];
              return typeof value === "string" ? value : null;
            }),
          },
          status >= 400,
        );
      } catch {
        /* Logging never changes the page. */
      }
    },

    /**
     * A failure that no operation wrapped, such as a container's catch-all:
     * one failed `op` line with the error fields and, if given, the page.
     */
    failure(name: string, error: unknown, context?: PageContext): void {
      const outer = op;
      op = safeName(name);
      try {
        const page = pageFields(context);
        write(
          { kind: "op", outcome: "failed", ...failureFields(error), ...(page ? { page } : {}) },
          true,
        );
      } catch {
        /* Logging is best effort. */
      } finally {
        op = outer;
      }
    },

    /** A browser request that failed: Chrome's `net::ERR_*` code only. */
    requestFailed(requestUrl: unknown, errorText: unknown): void {
      const url = redactUrl(requestUrl, undefined, secrets);
      write(
        {
          kind: "http",
          ...(url ? { host: url.host, path: url.path } : {}),
          ...(typeof errorText === "string" && NET_ERROR.test(errorText)
            ? { netError: errorText }
            : { netError: "other" }),
        },
        true,
      );
    },

    /** Where a page is now: redacted URL, title and notice text. */
    page(context: PageContext): void {
      const page = pageFields(context);
      if (page) write({ kind: "page", ...page }, false);
    },

    /** A named count, such as the rows a page held. */
    count(name: string, value: number): void {
      if (!Number.isSafeInteger(value) || value < 0) return;
      write({ kind: "count", name: safeName(name), value }, false);
    },
  };
}
