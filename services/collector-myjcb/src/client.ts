import {
  MYJCB_POINT_RPC_ID,
  readMyJcbJPointResponse,
} from "../../../packages/domain/src/myjcb-jpoint-response";
import { CookieJar } from "./cookie-jar";
import { allowedUrl, assertAllowedRequest, type ReadOperation } from "./policy";
import { MAX_DETAIL_POSITION, PastMonthsRefusalError, StopConditionError } from "./types";

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
type GetOperation = Exclude<ReadOperation, "login-submit" | "credit-past-json" | "jpoint-json">;

export interface ReadResponse {
  readonly url: URL;
  readonly status: number;
  readonly contentType: string;
  readonly body: ArrayBuffer;
}

/** The request function the client sends through; a traced one writes an `http` line per request. */
export type MyJcbFetch = (input: URL, init: RequestInit) => Promise<Response>;

export class MyJcbReadClient {
  constructor(
    private readonly jar: CookieJar,
    private readonly userAgent: string,
    private readonly fetcher: MyJcbFetch = (input, init) => fetch(input, init),
  ) {}

  async get(
    operation: GetOperation,
    query?: URLSearchParams,
    options?: { readonly maxResponseBytes: number },
  ): Promise<ReadResponse> {
    const url = allowedUrl(operation, query);
    assertAllowedRequest(operation, "GET", url);
    const cookie = this.jar.header(url);
    const headers = new Headers({
      Accept: "text/html,application/xhtml+xml,application/octet-stream;q=0.8,*/*;q=0.5",
      "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
      Referer: refererFor(operation, query),
      "User-Agent": this.userAgent,
    });
    if (cookie) headers.set("Cookie", cookie);
    const isExport = ["credit-csv", "credit-pdf", "credit-ofx"].includes(operation);
    const responseLimit = options?.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    if (
      !Number.isInteger(responseLimit) ||
      responseLimit <= 0 ||
      responseLimit > MAX_RESPONSE_BYTES ||
      (!isExport && options !== undefined)
    )
      throw new StopConditionError("myjcb_response_limit_invalid");
    const sizeCode =
      responseLimit < MAX_RESPONSE_BYTES
        ? "myjcb_statement_export_budget_exhausted"
        : "myjcb_statement_export_too_large";
    const response = await this.fetcher(url, {
      headers,
      redirect: "manual",
      ...(isExport ? { signal: AbortSignal.timeout(30_000) } : {}),
    });
    this.jar.updateFromResponse(response, url);
    if (response.status >= 300 && response.status < 400) {
      throw Object.assign(
        new StopConditionError(
          `MyJCB ${operation} returned an unexpected redirect (${response.status})`,
        ),
        { httpStatus: response.status },
      );
    }
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      throw Object.assign(
        new StopConditionError(`MyJCB ${operation} stopped at HTTP ${response.status}`),
        { httpStatus: response.status },
      );
    }
    if (!response.ok) {
      throw Object.assign(
        new StopConditionError(`MyJCB ${operation} returned HTTP ${response.status}`),
        { httpStatus: response.status },
      );
    }
    const length = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > responseLimit) {
      await response.body?.cancel();
      throw new StopConditionError(
        isExport ? sizeCode : `MyJCB ${operation} response exceeds the size limit`,
      );
    }
    if (isExport) {
      const contentType = response.headers.get("content-type") ?? "";
      const expected =
        operation === "credit-csv"
          ? /^text\/csv;\s*charset=Windows-31j$/iu
          : operation === "credit-pdf"
            ? /^application\/pdf$/iu
            : /^application\/x-ofx;\s*charset=UTF-8$/iu;
      if (
        !expected.test(contentType) ||
        !/^attachment(?:;|$)/iu.test(response.headers.get("content-disposition") ?? "")
      ) {
        await response.body?.cancel();
        throw new StopConditionError("myjcb_statement_export_headers_unsupported");
      }
    }
    const body = isExport
      ? await boundedPointBody(response, responseLimit, sizeCode)
      : await response.arrayBuffer();
    if (body.byteLength > MAX_RESPONSE_BYTES) {
      throw new StopConditionError(`MyJCB ${operation} response exceeds the size limit`);
    }
    return {
      url,
      status: response.status,
      contentType: response.headers.get("content-type") ?? "application/octet-stream",
      body,
    };
  }

  /** One observed read-only RPC, with no redirect following or retry. */
  async postJPointJson(generalJsonShikibetuId: string): Promise<ReadResponse> {
    if (!generalJsonShikibetuId || generalJsonShikibetuId.length > 512) {
      throw new StopConditionError("myjcb_jpoint_discriminator_invalid");
    }
    const url = allowedUrl("jpoint-json");
    assertAllowedRequest("jpoint-json", "POST", url);
    const headers = new Headers({
      Accept: "application/json",
      "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
      "Content-Type": "application/json",
      Origin: url.origin,
      Referer: allowedUrl("mypage").href,
      "User-Agent": this.userAgent,
    });
    const cookie = this.jar.header(url);
    if (cookie) headers.set("Cookie", cookie);
    const response = await this.fetcher(url, {
      method: "POST",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "execute",
        params: [{ generalJsonShikibetuId }],
        id: MYJCB_POINT_RPC_ID,
      }),
    });
    this.jar.updateFromResponse(response, url);
    const contentType = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || !/^application\/json(?:;|$)/iu.test(contentType)) {
      await response.body?.cancel();
      throw Object.assign(new StopConditionError("myjcb_jpoint_http_unavailable"), {
        httpStatus: response.status,
      });
    }
    const body = await boundedPointBody(response);
    try {
      readMyJcbJPointResponse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)),
        MYJCB_POINT_RPC_ID,
      );
    } catch {
      throw new StopConditionError("myjcb_jpoint_response_unsupported");
    }
    return { url, status: response.status, contentType, body };
  }

  async postCreditPastJson(input: {
    readonly generalJsonShikibetuId: string;
    readonly id: string;
    readonly detailMonth: number;
  }): Promise<ReadResponse> {
    if (!input.generalJsonShikibetuId || input.generalJsonShikibetuId.length > 512) {
      throw new PastMonthsRefusalError(
        "Rejected invalid MyJCB JSON discriminator",
        "request_invalid",
      );
    }
    if (!/^0301006\d{2}$/u.test(input.id)) {
      throw new PastMonthsRefusalError(
        "Rejected invalid MyJCB JSON-RPC request ID",
        "request_invalid",
      );
    }
    if (
      !Number.isInteger(input.detailMonth) ||
      input.detailMonth < 0 ||
      input.detailMonth > MAX_DETAIL_POSITION
    ) {
      throw new PastMonthsRefusalError(
        "Rejected invalid MyJCB JSON-RPC referer month",
        "request_invalid",
      );
    }
    const operation = "credit-past-json" as const;
    const url = allowedUrl(operation);
    assertAllowedRequest(operation, "POST", url);
    const headers = new Headers({
      Accept: "application/json",
      "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
      "Content-Type": "application/json",
      Origin: url.origin,
      Referer: allowedUrl(
        "credit-detail",
        new URLSearchParams({ detailMonth: String(input.detailMonth), output: "web" }),
      ).href,
      "User-Agent": this.userAgent,
    });
    const cookie = this.jar.header(url);
    if (cookie) headers.set("Cookie", cookie);
    const response = await this.fetcher(url, {
      method: "POST",
      headers,
      redirect: "manual",
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "execute",
        params: [{ generalJsonShikibetuId: input.generalJsonShikibetuId }],
        id: input.id,
      }),
    });
    this.jar.updateFromResponse(response, url);
    if (response.status !== 200) {
      throw Object.assign(
        new PastMonthsRefusalError(
          `MyJCB ${operation} returned HTTP ${response.status}`,
          "http_status",
          { status: response.status },
        ),
        { httpStatus: response.status },
      );
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/^application\/json(?:;|$)/iu.test(contentType)) {
      throw new PastMonthsRefusalError(
        `MyJCB ${operation} returned a non-JSON response`,
        "content_type_not_json",
        { contentTypeFamily: mediaTypeFamily(contentType) },
      );
    }
    const body = await response.arrayBuffer();
    if (body.byteLength > MAX_RESPONSE_BYTES) {
      throw new PastMonthsRefusalError(
        `MyJCB ${operation} response exceeds the size limit`,
        "response_oversize",
      );
    }
    return { url, status: response.status, contentType, body };
  }
}

/** A closed family for a response media type; the header text is never logged. */
function mediaTypeFamily(contentType: string): string {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "") return "empty";
  if (type === "text/html") return "html";
  if (type.startsWith("text/")) return "text";
  return "other";
}

function refererFor(operation: GetOperation, query?: URLSearchParams): string {
  if (operation === "jpoint-inquiry") return allowedUrl("mypage").href;
  if (operation === "jpoint-history")
    return allowedUrl("jpoint-inquiry", new URLSearchParams({ link_id: "myj_main_pointInquiry" }))
      .href;
  if (operation === "debit-other-detail") return allowedUrl("debit-other-menu").href;
  if (operation === "debit-other-menu") return allowedUrl("mypage").href;
  if (operation === "credit-csv" || operation === "credit-ofx" || operation === "credit-pdf") {
    const month = query?.get("detailMonth") ?? "0";
    return allowedUrl("credit-detail", new URLSearchParams({ detailMonth: month, output: "web" }))
      .href;
  }
  if (operation === "credit-detail") return allowedUrl("mypage").href;
  if (operation === "credit-menu") return allowedUrl("mypage").href;
  if (operation === "debit-detail") {
    return allowedUrl("debit-menu", new URLSearchParams({ link_id: "myj_main_debitDetailMenu" }))
      .href;
  }
  if (operation === "debit-menu") return allowedUrl("mypage").href;
  return allowedUrl("login-page").href;
}

export function decodeMyJcbHtml(body: ArrayBuffer, contentType: string): string {
  const charset =
    contentType.match(/charset\s*=\s*([^;\s]+)/iu)?.[1]?.replace(/["']/gu, "") ?? "shift_jis";
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    throw new StopConditionError(`Unsupported MyJCB response charset: ${charset}`);
  }
}

// Bound allocation while streaming: Content-Length alone is not authoritative.
async function boundedPointBody(
  response: Response,
  max = 1024 * 1024,
  sizeCode = "myjcb_jpoint_response_too_large",
): Promise<ArrayBuffer> {
  if (Number(response.headers.get("content-length")) > max) {
    await response.body?.cancel();
    throw new StopConditionError(sizeCode);
  }
  if (!response.body) throw new StopConditionError("myjcb_jpoint_response_empty");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new StopConditionError(sizeCode);
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}
