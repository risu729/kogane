import { StopConditionError } from "./types";

export const MYJCB_ORIGIN = "https://my.jcb.co.jp";

export type ReadOperation =
  | "login-page"
  | "login-submit"
  | "mypage"
  | "credit-menu"
  | "credit-detail"
  | "credit-csv"
  | "credit-ofx"
  | "credit-pdf"
  | "credit-past-json"
  | "jpoint-json"
  | "jpoint-inquiry"
  | "jpoint-history"
  | "debit-menu"
  | "debit-detail"
  | "debit-csv"
  | "debit-pdf"
  | "debit-other-menu"
  | "debit-other-detail"
  | "card-switch-list"
  | "card-switch-select"
  | "card-switch-login"
  | "card-switch-forward";

interface RoutePolicy {
  readonly operation: ReadOperation;
  readonly method: "GET" | "POST";
  readonly pathname: string;
  readonly query?: Readonly<Record<string, RegExp>>;
}

const ACTIVE_ALLOWLIST: readonly RoutePolicy[] = [
  {
    operation: "jpoint-inquiry",
    method: "GET",
    pathname: "/iss-pc/member/point/pointInquiry.html",
    query: { link_id: /^myj_main_pointInquiry$/u },
  },
  {
    operation: "jpoint-history",
    method: "GET",
    pathname: "/iss-pc/member/point/pointHistoryInquiry.html",
  },
  {
    operation: "debit-other-menu",
    method: "GET",
    pathname: "/iss-pc/member/debit/od_details/debitOdDetailMenu.html",
  },
  {
    operation: "debit-other-detail",
    method: "GET",
    pathname: "/iss-pc/member/debit/od_details/debitOdDetail.html",
    query: { seq: /^(?:[1-9]|1[0-4])$/u, inquiry: /^[\s\S]*$/u },
  },
  {
    operation: "jpoint-json",
    method: "POST",
    pathname: "/iss-pc/general_json/member/point/pointJson.json",
  },
  { operation: "login-page", method: "GET", pathname: "/Login" },
  {
    operation: "login-submit",
    method: "POST",
    pathname: "/iss-pc/member/user_manage/Login",
  },
  {
    operation: "mypage",
    method: "GET",
    pathname: "/iss-pc/member/mypage/mypage.html",
  },
  {
    operation: "credit-menu",
    method: "GET",
    pathname: "/iss-pc/member/details_inquiry/detailMenu.html",
    query: { link_id: /^[A-Za-z0-9_-]{1,128}$/u },
  },
  {
    operation: "credit-detail",
    method: "GET",
    pathname: "/iss-pc/member/details_inquiry/detail.html",
    query: { detailMonth: /^(?:[0-9]|1[0-8])$/u, output: /^web$/u },
  },
  {
    operation: "credit-csv",
    method: "GET",
    pathname: "/iss-pc/member/details_inquiry/detail.html",
    query: { detailMonth: /^(?:[0-9]|1[0-8])$/u, output: /^csv$/u },
  },
  {
    operation: "credit-ofx",
    method: "GET",
    pathname: "/iss-pc/member/details_inquiry/detail.html",
    query: { detailMonth: /^(?:[0-9]|1[0-8])$/u, output: /^money$/u },
  },
  {
    operation: "credit-pdf",
    method: "GET",
    pathname: "/iss-pc/member/details_inquiry/detailDbPdf.html",
    query: { detailMonth: /^(?:[0-9]|1[0-8])$/u, output: /^pdf$/u },
  },
  {
    operation: "credit-past-json",
    method: "POST",
    pathname: "/iss-pc/general_json/member/details_inquiry/detailPastJson.json",
  },
  {
    operation: "debit-menu",
    method: "GET",
    pathname: "/iss-pc/member/debit/details/debitDetailMenu.html",
    query: { link_id: /^myj_main_debitDetailMenu$/u },
  },
  {
    operation: "debit-detail",
    method: "GET",
    pathname: "/iss-pc/member/debit/details/debitDetail.html",
    query: { seq: /^(?:[0-9]|1[0-4])$/u },
  },
  // A nonempty debit period's original files, exactly as its page offers
  // them (docs/sources/myjcb.md 2026-12-09, ADR 0101's 2026-12-10 amendment).
  {
    operation: "debit-csv",
    method: "GET",
    pathname: "/iss-pc/member/debit/details/debitDetailCsv.html",
    query: { seq: /^(?:[0-9]|1[0-4])$/u },
  },
  {
    operation: "debit-pdf",
    method: "GET",
    pathname: "/iss-pc/member/debit/details/debitDetailPdf.html",
    query: { seq: /^(?:[0-9]|1[0-4])$/u },
  },
  // The display switch between the cards one login may show (ADR 0137,
  // docs/sources/myjcb.md 2026-12-09): the list, the selection that returns
  // the relay page, the relay's own POST and the forward hop to mypage.
  {
    operation: "card-switch-list",
    method: "POST",
    pathname: "/iss-pc/member/common/pluralIdChangeAjaxMypage.html",
  },
  {
    operation: "card-switch-select",
    method: "POST",
    pathname: "/iss-pc/member/common/pluralIdChangeRedirect.html",
  },
  {
    operation: "card-switch-login",
    method: "POST",
    pathname: "/iss-pc/member/user_manage/userSwitchingIdLogin.html",
  },
  {
    operation: "card-switch-forward",
    method: "GET",
    pathname: "/iss-pc/member/user_manage/userLoginForward.html",
  },
];

/**
 * The form bodies the switch POSTs may carry (ADR 0137), field by field and in
 * the order the official page submits them. `smpFlg` is `false` because the
 * page's `idSwitchLogin` sets it so; the four list fields must hold the values
 * a valid list response carries. A body with any other field, a repeated
 * field or another value is refused before it is sent.
 */
const FORM_ALLOWLIST: Readonly<
  Partial<Record<ReadOperation, readonly (readonly [string, RegExp])[]>>
> = {
  "card-switch-list": [],
  "card-switch-select": [
    ["smpFlg", /^false$/u],
    ["listNum", /^(?:[0-9]|1[0-4])$/u],
    ["ajaxResult", /^OK$/u],
    ["isListEmpty", /^false$/u],
    ["errorMessage", /^$/u],
    ["sosalogId", /^$/u],
  ],
  "card-switch-login": [["transitionId", /^[\x21-\x7e]{1,256}$/u]],
};

/** Refuses a switch POST body that is not exactly the allowlisted form. */
export function assertAllowedForm(operation: ReadOperation, body: URLSearchParams): void {
  const fields = FORM_ALLOWLIST[operation];
  if (fields === undefined) throw new StopConditionError(`MyJCB ${operation} takes no form body`);
  const entries = [...body.entries()];
  if (
    entries.length !== fields.length ||
    entries.some(([name, value], index) => {
      const field = fields[index]!;
      return name !== field[0] || !field[1].test(value);
    })
  ) {
    throw new StopConditionError(`Rejected an unexpected MyJCB ${operation} form body`);
  }
}

export function assertAllowedRequest(
  operation: ReadOperation,
  method: string,
  input: string | URL,
): URL {
  const url = input instanceof URL ? new URL(input) : new URL(input);
  if (url.origin !== MYJCB_ORIGIN) {
    throw new StopConditionError(`Rejected cross-origin MyJCB request: ${url.origin}`);
  }
  const normalizedMethod = method.toUpperCase();
  const policy = ACTIVE_ALLOWLIST.find(
    (entry) =>
      entry.operation === operation &&
      entry.method === normalizedMethod &&
      entry.pathname === url.pathname,
  );
  if (!policy) {
    throw new StopConditionError(
      `Rejected non-allowlisted MyJCB request: ${normalizedMethod} ${url.pathname}`,
    );
  }
  const expectedNames = new Set(Object.keys(policy.query ?? {}));
  for (const name of url.searchParams.keys()) {
    if (!expectedNames.has(name)) {
      throw new StopConditionError(`Rejected unexpected query parameter on ${url.pathname}`);
    }
  }
  for (const [name, pattern] of Object.entries(policy.query ?? {})) {
    const value = url.searchParams.get(name);
    if (value === null || url.searchParams.getAll(name).length !== 1 || !pattern.test(value)) {
      throw new StopConditionError(`Rejected invalid query parameter on ${url.pathname}`);
    }
  }
  if (
    operation === "debit-other-detail" &&
    url.search
      .slice(1)
      .split("&")
      .filter((part) => part.startsWith("inquiry="))
      .join("") !== "inquiry=%8F%C6%89%EF"
  ) {
    throw new StopConditionError("myjcb_debit_other_query_encoding_invalid");
  }
  return url;
}

export function allowedUrl(operation: ReadOperation, query?: URLSearchParams): URL {
  const route = ACTIVE_ALLOWLIST.find((entry) => entry.operation === operation);
  if (!route) throw new StopConditionError(`Unknown MyJCB operation: ${operation}`);
  const url = new URL(route.pathname, MYJCB_ORIGIN);
  if (query) url.search = query.toString();
  if (operation === "debit-other-detail" && query?.get("inquiry") === "照会") {
    url.search = url.search.replace(/inquiry=[^&]*/u, "inquiry=%8F%C6%89%EF");
  }
  return assertAllowedRequest(operation, route.method, url);
}
