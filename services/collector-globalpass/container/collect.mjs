import { once } from "node:events";
import { closedErrorType, createBrowserDiagnostics, relayRunId } from "./diagnostics.mjs";
import { createTrace, observePage, readPageContext } from "./collector-trace.mjs";
import { obtainChallengeToken } from "./challenge.mjs";
import { signOut } from "./logout.mjs";
import { CollectorFailure, failureCode } from "./failure.mjs";
import { guardSingleSubmit } from "./single-submit.mjs";

const DAILY_MONTHS = 2;
// The Turnstile token is waited for at most this long per attempt, and the
// login page is loaded afresh for each of at most CHALLENGE_ATTEMPTS attempts
// (no credential is sent before a token exists). Observed 2026-11-05..07: the
// token came after 25 s once and not within 45 s twice; a fresh page gets a
// fresh challenge instead of waiting on a stuck one.
const CHALLENGE_ATTEMPTS = 3;
const CHALLENGE_ATTEMPT_TIMEOUT_MS = 45_000;
export async function writeLine(response, value) {
  if (!response.write(`${JSON.stringify(value)}\n`)) {
    await once(response, "drain");
  }
}

/**
 * Runs one collection. A failure is answered with one closed `error` record:
 * the failure code (`failure.mjs`), the stage it failed in, how many challenge
 * attempts were made and the last HTTP error status the page saw. No message,
 * URL or provider text.
 */
export async function collect(payload, response, deps) {
  // Each step, page response, failure and navigation also writes a
  // `collector-trace` line (ADR 0135); a backfill walks many pages.
  const trace = createTrace("prestia-globalpass", relayRunId(payload.relayUrl) ?? "unknown", {
    maxLines: 1_500,
  });
  for (const value of [payload.user, payload.password, payload.relayToken]) trace.secret(value);
  const diagnostics = createBrowserDiagnostics(payload.relayUrl, { onStage: trace.setStage });
  const lastHttpError = { status: null, host: null, seen: 0 };
  const challenge = { attempts: 0 };
  // The error a traced step already wrote; any other failure gets its own line.
  const traced = { written: false, error: undefined };
  try {
    await diagnostics.step("collection", () =>
      collectBrowser(payload, response, diagnostics, lastHttpError, challenge, deps, trace, traced),
    );
  } catch (error) {
    if (!(traced.written && traced.error === error)) trace.failure("collection", error);
    const stage = diagnostics.failedStage;
    const attempts =
      error instanceof CollectorFailure && Number.isInteger(error.attempts)
        ? error.attempts
        : challenge.attempts;
    await writeLine(response, {
      type: "error",
      operation: "browser-collection",
      errorType: closedErrorType(error),
      errorCode: failureCode(error, stage),
      ...(stage ? { stage } : {}),
      challengeAttempts: attempts,
      // The Worker admits 400-599 only; a status outside it (Chrome accepts
      // up to 999) would turn this record into a contract failure.
      ...(Number.isInteger(lastHttpError.status) &&
      lastHttpError.status >= 400 &&
      lastHttpError.status <= 599
        ? { lastHttpStatus: lastHttpError.status }
        : {}),
    });
  }
}

async function collectBrowser(
  payload,
  response,
  diagnostics,
  lastHttpError,
  challenge,
  deps,
  trace,
  traced,
) {
  const { startRelay, launchBrowser, pageSteps, config } = deps;
  let page;
  // A step whose failure also writes a trace line with its message and the
  // page it ended on.
  const step = (stage, action, options) =>
    diagnostics.step(
      stage,
      () =>
        trace.op(stage, action, { page: () => readPageContext(page) }).catch((error) => {
          traced.written = true;
          traced.error = error;
          throw error;
        }),
      options,
    );
  // Only the bank's own host: the Turnstile hosts answer routine 4xx that
  // the challenge records already count.
  const tracedHosts = new Set(
    [...config.allowedHosts].filter((host) => config.httpHostClass(host) === "globalpass"),
  );
  const { openActivity, findMonthSelect, selectMonth, walkActivityPages, visibleLoginButton } =
    pageSteps;
  const relay = await step("relay-start", () =>
    startRelay({
      relayToken: payload.relayToken,
      relayUrl: payload.relayUrl,
      allowedHosts: config.allowedHosts,
    }),
  );
  let launched;
  try {
    launched = await step("browser-launch", () => launchBrowser(relay.port));
  } catch (error) {
    // The relay must not outlive a browser that never started.
    diagnostics.relaySummary(relay.stats());
    await relay.close().catch(() => undefined);
    throw error;
  }
  const { browser, context } = launched;
  // A flag, not `primaryError !== undefined`: `throw undefined` is still a failure.
  let failed = false;
  let primaryError;
  try {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (
        ["about:", "blob:", "data:"].includes(url.protocol) ||
        config.allowedHosts.has(url.hostname)
      ) {
        await route.continue();
      } else {
        await route.abort("blockedbyclient");
      }
    });
    page = await context.newPage();
    observePage(page, trace, { hosts: tracedHosts });
    page.on("response", (pageResponse) => {
      if (pageResponse.status() < 400) return;
      diagnostics.http(pageResponse.status());
      const url = new URL(pageResponse.url());
      lastHttpError.status = pageResponse.status();
      lastHttpError.host = config.httpHostClass(url.hostname);
      lastHttpError.seen += 1;
    });
    page.setDefaultTimeout(45_000);
    // The first challenge attempt counts the login page's own HTTP errors.
    const httpSeenAtLoginPage = lastHttpError.seen;
    await step("login-page", () => page.goto(config.loginUrl, { waitUntil: "domcontentloaded" }));
    const challengeAttempts = await step("challenge", () =>
      obtainChallengeToken(page, {
        diagnostics,
        lastHttpError,
        loginUrl: config.loginUrl,
        attempts: CHALLENGE_ATTEMPTS,
        attemptTimeoutMs: CHALLENGE_ATTEMPT_TIMEOUT_MS,
        httpSeenAtStart: httpSeenAtLoginPage,
        onAttempt: (attempt) => {
          challenge.attempts = attempt;
        },
      }),
    );
    challenge.attempts = challengeAttempts;
    await step("login-submit", async () => {
      // It stays until the browser closes, so a late reload cannot sign in again.
      const guard = await guardSingleSubmit(page, config.loginPostPrefix, () =>
        trace.failure("login-repeat", new Error("a repeated login POST was stopped")),
      );
      await page.locator("#usrId").fill(payload.user);
      await page.locator("#password").fill(payload.password);
      await (await visibleLoginButton(page)).click();
      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(2_000);
      const body = await page.locator("body").innerText();
      if (/Access Denied|アクセスが拒否/iu.test(body)) {
        throw new CollectorFailure(
          "globalpass_login_denied",
          "GLOBAL PASS login was denied by the edge",
        );
      }
      if (
        await page
          .locator("#usrId")
          .isVisible()
          .catch(() => false)
      ) {
        throw new CollectorFailure(
          "globalpass_login_rejected",
          "GLOBAL PASS login returned to the credential form",
        );
      }
      if (guard.repeats() > 0) throw new Error("GLOBAL PASS login answer repeated the login POST");
    });

    await step("activity-open", () => openActivity(page));
    const selector = await step("month-discovery", () => findMonthSelect(page));
    const byMonth = new Map();
    for (const option of selector.months) {
      if (!byMonth.has(option.month)) byMonth.set(option.month, option.value);
    }
    const availableMonths = [...byMonth.keys()].sort().reverse();
    const selectedMonths =
      payload.mode === "backfill" ? availableMonths : availableMonths.slice(0, DAILY_MONTHS);
    await writeLine(response, {
      type: "metadata",
      runtimeRevision: config.runtimeRevision,
      availableMonths,
      selectedMonths,
      browserVersion: browser.version(),
    });
    for (const month of selectedMonths) {
      await step("statement-read", async () => {
        // Selecting a month renders its page 1 (switching month resets the
        // pager, observed 2026-10-04); the walk sends that page and the rest.
        await selectMonth(page, selector.index, byMonth.get(month));
        await walkActivityPages(page, response, month);
      });
    }
    await writeLine(response, await signOut(page, { step }));
  } catch (error) {
    failed = true;
    primaryError = error;
  }
  // A teardown failure is logged, but it never replaces the failure that
  // ended the run, nor takes over its stage.
  const blame = !failed;
  let teardownFailed = false;
  let teardownError;
  try {
    await step("browser-close", () => launched.close(), { blame });
  } catch (error) {
    if (!teardownFailed) teardownError = error;
    teardownFailed = true;
  }
  diagnostics.relaySummary(relay.stats());
  try {
    await step("relay-close", () => relay.close(), { blame });
  } catch (error) {
    if (!teardownFailed) teardownError = error;
    teardownFailed = true;
  }
  if (failed) throw primaryError;
  if (teardownFailed) throw teardownError;
}
