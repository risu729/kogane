import iconv from "iconv-lite";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import {
  absorbCookies,
  encodeForm,
  extractMizuhoForm,
  MizuhoClientError,
  parseSession,
  type MizuhoSession,
  type MizuhoLoginDiagnostic,
} from "./client";

const ORIGIN = "https://web.ib.mizuhobank.co.jp";
const ENTRY = "/servlet/LOGBNK0000000B.do";
const CUSTOMER = "/servlet/LOGBNK0000001B.do";
const PASSWORD = "/servlet/LOGBNK0000501B.do";
const NOTICE = "/servlet/LOGCNF0240001B.do";
const CORE = ["_FRAMEID", "_TARGETID", "_LUID", "_TOKEN", "_FORMID", "_SUBINDEX", "POSTKEY"];
const REDIRECT_KEYS = new Set(["REQTYPE", "_FRAMEID", "_TARGETID", "_LUID", "_TOKEN", "_SUBINDEX"]);
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";
const MAX_BYTES = 1024 * 1024;
/**
 * The load-balanced hosts the public entry page has named (2026-12-12: six
 * public GETs drew all four). Each serves the same entry page, and its
 * `<base>` names that host itself, so a restart after a refusal opens the
 * entry page on a host that has not refused: the public entry page named the
 * refused `web1` three times in a row on 2026-12-18, and the restart sent
 * nothing.
 */
const WEB_ORIGINS = [1, 2, 3, 4].map((n) => `https://web${n}.ib.mizuhobank.co.jp`);
/**
 * Entry-page visits per login, one per host. The entry page's `<base>` names
 * one of the load-balanced `webN` hosts, and any of them can answer the
 * customer-number step with 403 (`web1` on 2026-12-11, `web4` on 12-17). A
 * 403 there is answered by starting again with no cookies from the entry
 * page of a host that has not refused; a host that refused is not sent the
 * customer number again in the same login. Only that step is retried: the
 * password has not been sent yet, so a retry cannot count as a failed
 * sign-in. On 2026-12-19 `web1` and then `web2` refused and the third visit,
 * `web3`, signed in, so three visits left no room for one more refusal.
 */
const ENTRY_ATTEMPTS = WEB_ORIGINS.length;
/** The most of a refused (non-2xx) page read for its title. */
const REFUSED_PAGE_BYTES = 64 * 1024;
type Node = DefaultTreeAdapterMap["node"];
type Fetcher = (input: string, init: RequestInit) => Promise<Response>;
type Form = { name: string; fields: Record<string, string> };
/** Where a login request was refused: its URL, and the page's title and heading text. */
export interface MizuhoRefusedPage {
  url: string;
  title?: string;
  notice?: string;
}

function fail(code: string): never {
  throw new MizuhoClientError(code);
}
function attr(node: Node, name: string) {
  return "attrs" in node
    ? node.attrs.find((attribute) => attribute.name === name)?.value
    : undefined;
}
function nodes(root: Node): Node[] {
  const result: Node[] = [],
    pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    result.push(node);
    if ("childNodes" in node) pending.push(...node.childNodes);
  }
  return result;
}
function tag(node: Node) {
  return "tagName" in node ? node.tagName : undefined;
}
/** `nodes` in document order. */
function ordered(root: Node): Node[] {
  const result: Node[] = [];
  const visit = (node: Node) => {
    result.push(node);
    if ("childNodes" in node) node.childNodes.forEach(visit);
  };
  visit(root);
  return result;
}
function textOf(node: Node): string {
  return ordered(node)
    .map((item) => (item.nodeName === "#text" && "value" in item ? item.value : ""))
    .join("")
    .replace(/\s+/gu, " ")
    .trim();
}
/**
 * A refused page's text. The bank's own pages are Shift_JIS, but its 403
 * error page is UTF-8 (the 2026-12-14 and 12-17 runs logged its title
 * decoded as Shift_JIS). A charset named in the content type wins; otherwise
 * bytes that are valid UTF-8 (a sequence cut at the read bound included) are
 * read as UTF-8, and anything else as Shift_JIS.
 */
function refusedPageDecode(bytes: Uint8Array, contentType: string): string {
  const charset = /;\s*charset=["']?([\w-]+)/iu.exec(contentType)?.[1]?.toLowerCase();
  if (charset === "utf-8" || charset === "utf8") return new TextDecoder().decode(bytes);
  if (charset && ["shift_jis", "shift-jis", "sjis", "windows-31j", "cp932"].includes(charset))
    return iconv.decode(bytes, "shift_jis");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: true });
  } catch {
    return iconv.decode(bytes, "shift_jis");
  }
}
/** The title and first heading of a refused page. */
function refusedPageText(html: string): { title?: string; notice?: string } {
  const all = ordered(parse(html));
  const title = all.find((node) => tag(node) === "title");
  const heading = all.find((node) => ["h1", "h2", "h3"].includes(tag(node) ?? ""));
  const titleText = title ? textOf(title) : "";
  const headingText = heading ? textOf(heading) : "";
  return {
    ...(titleText ? { title: titleText } : {}),
    ...(headingText ? { notice: headingText } : {}),
  };
}

/** Extract fresh hidden state only; no password, preferences or agreement is inherited. */
function loginRefusal(
  loginCheck: MizuhoLoginDiagnostic["loginCheck"],
  expectedForm: MizuhoLoginDiagnostic["expectedForm"],
  status: number,
): never {
  // Page-shape checks run only after a successful HTML response. Keep the
  // diagnostic closed even if a synthetic fetcher returns an unusual status.
  const httpStatusClass =
    status < 300 ? "2xx" : status < 400 ? "3xx" : status < 500 ? "4xx" : "5xx";
  throw new MizuhoClientError("login-unrecognized-page", {
    loginCheck,
    expectedForm,
    httpStatusClass,
  });
}
function loginForm(
  html: string,
  expected: MizuhoLoginDiagnostic["expectedForm"],
  status: number,
): Form {
  const all = nodes(parse(html));
  const forms = all.filter((node) => tag(node) === "form");
  if (forms.length !== 1) loginRefusal("form-count", expected, status);
  const form = forms[0]!;
  const name = attr(form, "name") ?? "";
  if (name !== expected) {
    if (/^LOGBNK_/u.test(name)) fail("login-required");
    fail("login-challenge-required");
  }
  const fields: Record<string, string> = {};
  let credentialControls = 0;
  for (const control of nodes(form)) {
    const type = (attr(control, "type") ?? "text").toLowerCase();
    const key = attr(control, "name");
    if (
      !key ||
      attr(control, "disabled") !== undefined ||
      !["input", "textarea", "select"].includes(tag(control) ?? "")
    )
      continue;
    if (["button", "submit", "reset", "image"].includes(type)) continue;
    const expectedCredential =
      (expected === "LOGBNK_00000B" && key === "txbCustNo" && type === "text") ||
      (expected === "LOGBNK_00005B" && key === "PASSWD_LoginPwdInput" && type === "password");
    if (expectedCredential) {
      credentialControls++;
      continue;
    }
    if (
      expected === "LOGCNF_02400B" &&
      type === "checkbox" &&
      /^(?:checkbox_check1|chkMsgCnf_[A-Za-z0-9_]+)$/u.test(key)
    )
      continue;
    const extra =
      (expected === "LOGBNK_00000B" && key === "CLIENT_ENV") ||
      (expected === "LOGBNK_00005B" && key === "dsdt");
    if (tag(control) !== "input" || type !== "hidden" || (!CORE.includes(key) && !extra))
      fail("login-challenge-required");
    const value = attr(control, "value") ?? "";
    if (
      Object.hasOwn(fields, key) ||
      value.length > 8192 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
    )
      loginRefusal("field-value", expected, status);
    fields[key] = value;
  }
  if (
    CORE.some((key) => typeof fields[key] !== "string") ||
    fields._FORMID !== name ||
    !fields._FRAMEID ||
    !fields._TOKEN ||
    !fields.POSTKEY
  )
    loginRefusal("missing-token", expected, status);
  if (expected !== "LOGCNF_02400B" && credentialControls !== 1)
    loginRefusal("credential-controls", expected, status);
  return { name, fields };
}

function redirect(location: string | null, target: string, origin: string): string {
  if (!location) fail("login-redirect-rejected");
  let url: URL;
  try {
    url = new URL(location, target);
  } catch {
    return fail("login-redirect-rejected");
  }
  const keys = [...url.searchParams.keys()];
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== new URL(target).pathname ||
    keys.length !== REDIRECT_KEYS.size ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => !REDIRECT_KEYS.has(key))
  )
    fail("login-redirect-rejected");
  return url.href;
}

/** One bounded login attempt. Unknown authentication or consent screens stop the run. */
export async function loginMizuho(options: {
  customerNumber: string;
  password: string;
  fetcher?: Fetcher;
  timeoutMs?: number;
  /**
   * Told about each non-2xx login page: the caller logs it redacted (ADR
   * 0135). Never sees a credential; a throw from it is ignored.
   */
  onRefusedPage?: (page: MizuhoRefusedPage) => void;
}): Promise<MizuhoSession> {
  if (
    typeof options.customerNumber !== "string" ||
    !/^[1-9](?:\d{7}|\d{9})$/u.test(options.customerNumber) ||
    typeof options.password !== "string" ||
    !/^[\x21-\x7e]{4,32}$/u.test(options.password) ||
    options.password.length === 5
  )
    fail("invalid-login-credentials");
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)
    fail("invalid-login-credentials");
  const fetcher = options.fetcher ?? fetch;
  let origin = ORIGIN;
  const cookies = new Map<string, string>();
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let referer = ORIGIN + ENTRY;
  let responseStatus = 200;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      void reader?.cancel().catch(() => {});
      reject(new MizuhoClientError("login-timeout"));
    }, timeoutMs);
  });
  const cookieHeader = () => [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
  async function request(route: string, fields?: Record<string, string>): Promise<string> {
    const target = origin + route;
    let url = target;
    let body = fields ? encodeForm(fields) : undefined;
    for (let step = 0; step < 2; step++) {
      if (controller.signal.aborted) fail("login-timeout");
      const headers: Record<string, string> = {
        accept: "text/html",
        "accept-language": "ja,en;q=0.8",
        "user-agent": USER_AGENT,
        ...(cookies.size ? { cookie: cookieHeader() } : {}),
        referer,
      };
      if (body !== undefined) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        headers.origin = origin;
      }
      let response: Response;
      try {
        response = await fetcher(url, {
          method: body === undefined ? "GET" : "POST",
          headers,
          ...(body === undefined ? {} : { body }),
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        });
      } catch {
        return fail(controller.signal.aborted ? "login-timeout" : "login-network-error");
      }
      if (controller.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        fail("login-timeout");
      }
      responseStatus = response.status;
      try {
        absorbCookies(cookies, response, origin);
      } catch (error) {
        void response.body?.cancel().catch(() => {});
        throw error;
      }
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        if (step !== 0 || body === undefined || ![302, 303].includes(response.status))
          fail("login-redirect-rejected");
        url = redirect(response.headers.get("location"), target, origin);
        body = undefined;
        referer = target;
        continue;
      }
      if (!response.ok) {
        await reportRefusedPage(url, response);
        fail("login-http-error");
      }
      if (!/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "")) {
        void response.body?.cancel().catch(() => {});
        fail("unexpected-response-type");
      }
      if (Number(response.headers.get("content-length")) > MAX_BYTES) {
        void response.body?.cancel().catch(() => {});
        fail("response-too-large");
      }
      reader = response.body?.getReader();
      if (!reader) fail("empty-response");
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        while (true) {
          const item = await reader.read();
          if (controller.signal.aborted) fail("login-timeout");
          if (item.done) break;
          size += item.value.byteLength;
          if (size > MAX_BYTES) fail("response-too-large");
          chunks.push(item.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
        reader = undefined;
      }
      if (!size) fail("empty-response");
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      referer = url;
      return iconv.decode(bytes, "shift_jis");
    }
    return fail("login-redirect-rejected");
  }
  /** Best effort and bounded; never changes the outcome of the request. */
  async function reportRefusedPage(url: string, response: Response) {
    const body = response.body;
    if (!options.onRefusedPage || !body) {
      void body?.cancel().catch(() => {});
      return;
    }
    let text: { title?: string; notice?: string } = {};
    reader = body.getReader();
    try {
      if (/^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? "")) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (size < REFUSED_PAGE_BYTES) {
          const item = await reader.read();
          if (controller.signal.aborted) fail("login-timeout");
          if (item.done) break;
          chunks.push(item.value);
          size += item.value.byteLength;
        }
        const bytes = new Uint8Array(Math.min(size, REFUSED_PAGE_BYTES));
        let offset = 0;
        for (const chunk of chunks) {
          const part = chunk.subarray(0, bytes.length - offset);
          bytes.set(part, offset);
          offset += part.length;
          if (offset === bytes.length) break;
        }
        text = refusedPageText(
          refusedPageDecode(bytes, response.headers.get("content-type") ?? ""),
        );
      }
    } catch (error) {
      if (error instanceof MizuhoClientError && error.code === "login-timeout") throw error;
      text = {};
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      reader = undefined;
    }
    try {
      options.onRefusedPage({ url, ...text });
    } catch {
      /* Reporting is best effort. */
    }
  }
  function submit(form: Form, extra: Record<string, string> = {}) {
    return { ...form.fields, _TARGETID: form.fields._FRAMEID!, _SUBINDEX: "", ...extra };
  }
  /**
   * Visits the entry page and submits the customer number; returns the
   * password form, or nothing when the entry page named a host in `refused`.
   */
  async function customerStep(refused: ReadonlySet<string>): Promise<Form | undefined> {
    const entryHtml = await request(ENTRY);
    const customer = loginForm(entryHtml, "LOGBNK_00000B", responseStatus);
    const bases = nodes(parse(entryHtml)).filter((node) => tag(node) === "base");
    if (bases.length !== 1) loginRefusal("entry-base", "LOGBNK_00000B", responseStatus);
    let base: URL;
    try {
      base = new URL(attr(bases[0]!, "href") ?? "");
    } catch {
      return fail("login-redirect-rejected");
    }
    if (
      base.protocol !== "https:" ||
      base.port ||
      base.username ||
      base.password ||
      !/^web\d*\.ib\.mizuhobank\.co\.jp$/u.test(base.hostname) ||
      base.pathname !== "/servlet/" ||
      base.search ||
      base.hash
    )
      fail("login-redirect-rejected");
    origin = base.origin;
    if (refused.has(origin)) return undefined;
    return loginForm(
      await request(
        CUSTOMER,
        submit(customer, {
          CLIENT_ENV: "ja;undefined;undefined",
          txbCustNo: options.customerNumber,
        }),
      ),
      "LOGBNK_00005B",
      responseStatus,
    );
  }
  async function authenticate() {
    // Hosts that answered the customer-number step, or their own entry page, with 403.
    const refused = new Set<string>();
    // The first visit is the public entry page; a restart opens a host's own.
    let entry = ORIGIN;
    const nextEntry = () =>
      WEB_ORIGINS.find((host) => !refused.has(host)) ?? fail("login-http-error");
    let password: Form | undefined;
    for (let attempt = 1; !password; attempt++) {
      // Each visit starts as a fresh browser would: no cookies.
      cookies.clear();
      origin = entry;
      referer = entry + ENTRY;
      try {
        password = await customerStep(refused);
      } catch (error) {
        const refusedHost =
          error instanceof MizuhoClientError &&
          error.code === "login-http-error" &&
          responseStatus === 403 &&
          origin !== ORIGIN;
        if (!refusedHost || attempt >= ENTRY_ATTEMPTS) throw error;
        refused.add(origin);
        entry = nextEntry();
        continue;
      }
      // The entry page named a host that already refused: nothing was sent to it.
      if (!password && attempt >= ENTRY_ATTEMPTS) fail("login-http-error");
      if (!password) entry = nextEntry();
    }
    // The bank's observed chkInvalidScript sets dsdt to 1 before the password submission.
    let html = await request(
      PASSWORD,
      submit(password, { dsdt: "1", PASSWD_LoginPwdInput: options.password }),
    );
    const forms = nodes(parse(html)).filter((node) => tag(node) === "form");
    if (forms.length === 1 && attr(forms[0]!, "name") === "LOGCNF_02400B") {
      const notice = loginForm(html, "LOGCNF_02400B", responseStatus);
      html = await request(NOTICE, submit(notice));
    }
    let form;
    try {
      form = extractMizuhoForm(html);
    } catch {
      return fail("login-challenge-required");
    }
    if (form.name !== "MENTOP_02000B")
      loginRefusal("post-login-form", "MENTOP_02000B", responseStatus);
    return parseSession(
      JSON.stringify({ origin, cookies: cookieHeader(), userAgent: USER_AGENT, referer, form }),
    );
  }
  try {
    return await Promise.race([authenticate(), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    void reader?.cancel().catch(() => {});
  }
}
