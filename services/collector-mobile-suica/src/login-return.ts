import type { Page } from "@cloudflare/puppeteer";

export const mobileSuicaOrigin = "https://www.mobilesuica.com";
export const jreIdOrigin = "https://id.jreast.co.jp";
/** The closed code of a login that waits on the owner's terms agreement. */
export const MANUAL_AGREEMENT_REQUIRED = "manual_agreement_required";

/**
 * JRE ID waits for the account owner to agree to its terms. Kogane never
 * agrees for the owner: the run stops with `manual_agreement_required`, a
 * "a person must act" code, and the next run after the owner agrees continues.
 */
export class TermsAgreementRequiredError extends Error {
  override readonly name = "HumanRequiredError";
  readonly code = MANUAL_AGREEMENT_REQUIRED;
  constructor() {
    super(MANUAL_AGREEMENT_REQUIRED);
  }
}

export type AssertionResult =
  | "success-code"
  | "other-code"
  | "missing"
  | "unavailable"
  | "not-awaited";

/**
 * The assertion response's `resultCode` as a closed class: JRE ID's success
 * codes read `CO-SC` and four digits (the challenge answers `CO-SC0001` or
 * `CO-SC0002`); any other code is kept only as `other-code`.
 */
export function assertionResultClass(resultCode: string): AssertionResult {
  if (resultCode === "missing" || resultCode === "unavailable") return resultCode;
  return /^CO-SC\d{4}$/u.test(resultCode) ? "success-code" : "other-code";
}

/**
 * Where the page is when it did not come back to Mobile Suica, in closed
 * classes and counts only: origin and path class from the page URL (which
 * needs no page script), then visible inputs and buttons from the page if its
 * scripts still answer within three seconds.
 */
export async function loginReturnShape(
  page: Pick<Page, "url" | "evaluate">,
  assertionResult: AssertionResult,
  dialogs: number,
): Promise<Record<string, string | number | boolean>> {
  const shape: Record<string, string | number | boolean> = {
    assertionResult,
    dialogs,
    ...pageLocationClass(currentUrl(page)),
  };
  const counts = await Promise.race([
    page
      .evaluate(() => {
        const visible = (element: Element) =>
          element instanceof HTMLElement && element.offsetParent !== null;
        const inputs = [...document.querySelectorAll("input")].filter(
          (input) => input.type !== "hidden" && visible(input),
        );
        return {
          visibleInputs: inputs.length,
          visibleButtons: [...document.querySelectorAll("button")].filter(visible).length,
          idInput: inputs.some((input) => input.name === "id"),
          oneTimeCodeInput: inputs.some(
            (input) => input.autocomplete === "one-time-code" || input.inputMode === "numeric",
          ),
        };
      })
      .catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3_000)),
  ]);
  return counts ? { ...shape, ...counts } : shape;
}

function currentUrl(page: Pick<Page, "url">): string {
  try {
    return page.url();
  } catch {
    return "";
  }
}

function pageLocationClass(url: string): { pageOrigin: string; pagePath: string } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { pageOrigin: "unknown", pagePath: "unknown" };
  }
  if (parsed.href === "about:blank") return { pageOrigin: "blank", pagePath: "unknown" };
  if (parsed.origin === jreIdOrigin) {
    return {
      pageOrigin: "jre-id",
      pagePath: parsed.pathname === "/idcs/contents/login" ? "login" : "other",
    };
  }
  if (parsed.origin === mobileSuicaOrigin) return { pageOrigin: "mobilesuica", pagePath: "other" };
  return { pageOrigin: "other", pagePath: "other" };
}
