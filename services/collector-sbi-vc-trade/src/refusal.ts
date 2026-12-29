/** The requests that keep or replace the session, by the name their log line carries. */
export type SessionRequest = "keepalive" | "passkey-initiate" | "passkey-login";

const COLO = /-([A-Z]{3})$/u;
/** Enough for the document's head, where the title is. */
const MAX_HEAD_BYTES = 16 * 1024;
const HEAD_TIMEOUT_MS = 5_000;

/**
 * One `sbi_vc_refused` line for a session request the site did not accept.
 * The site answers HTTP 403 with an HTML page both for an ended session and
 * for a caller it refuses, so the status alone does not tell them apart: the
 * page's title does. The line also names the Cloudflare location that
 * answered, by which a refusal of one region shows. Closed values only, never
 * the page's text; never throws.
 */
export async function logRefusal(request: SessionRequest, response: Response): Promise<void> {
  try {
    const mitigated = response.headers.get("cf-mitigated");
    console.warn(
      JSON.stringify({
        message: "sbi_vc_refused",
        request,
        httpStatus: response.status,
        page: await pageOf(response),
        mitigated: mitigated === null ? "none" : mitigated === "challenge" ? "challenge" : "other",
        colo: COLO.exec(response.headers.get("cf-ray") ?? "")?.[1] ?? "unknown",
      }),
    );
  } catch {
    /* Logging is best effort. */
  }
}

/** Which of the site's known error pages this is, by its title. */
async function pageOf(
  response: Response,
): Promise<"signed-out" | "access-denied" | "other-html" | "not-html" | "unreadable"> {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (type !== "text/html" || !response.body) return "not-html";
  const head = await readHead(response.body);
  if (head === undefined) return "unreadable";
  const title = /<title[^>]*>([^<]*)</iu.exec(head)?.[1]?.trim() ?? "";
  if (title.includes("ログインしていません")) return "signed-out";
  if (title.startsWith("403｜SBI VCトレード")) return "access-denied";
  return "other-html";
}

/** The first bytes of a body, or undefined when they do not come in time. */
async function readHead(body: ReadableStream<Uint8Array>): Promise<string | undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), HEAD_TIMEOUT_MS);
  });
  try {
    let text = "";
    let size = 0;
    while (size < MAX_HEAD_BYTES) {
      const chunk = await Promise.race([reader.read(), late]);
      if (chunk === undefined) return undefined;
      if (chunk.done) break;
      size += chunk.value.byteLength;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}
