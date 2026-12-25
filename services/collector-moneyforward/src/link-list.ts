// Reads the list of every link from MoneyForward's account site (ADR 0132,
// amendment 2026-12-25).
//
// The list states when each link was last updated and when MoneyForward will
// next update it by itself. `/accounts` shows the first for a few links and the
// second for none. It is an event stream that MoneyForward's own page reads.
import { MoneyForwardHttpError, MoneyForwardProtocolError } from "./diagnostics";

export const LINK_LIST_PAGE = "https://moneyforward.com/vault?return_url=vpass://";
const PAGE_HOST = "account.moneyforward.com";
const SITE = `https://${PAGE_HOST}/yushan/`;
const API = "https://api.account.moneyforward.com";
const LIST_EVENT = "account-list-update";
/** 37 links on 2026-12-24 came to 16 KB. */
const LIST_MAX_CHARS = 512 * 1024;

export interface LinkList {
  /** The event's data as MoneyForward sent it. */
  readonly json: string;
  /** Links it lists. */
  readonly listed: number;
}

/**
 * The two requests the collector lends, which carry its signed-in session. Each
 * must end by itself: nothing here bounds one request.
 */
export interface LinkListPorts {
  open(url: URL): Promise<{ url: URL; response: Response }>;
  send(url: URL, init: RequestInit): Promise<Response>;
}

export async function readLinkList(ports: LinkListPorts): Promise<LinkList> {
  await signIn(ports);
  const response = await ports.send(new URL(`${API}/accounts`), {
    headers: { accept: "text/event-stream" },
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new MoneyForwardHttpError(response.status);
  }
  const json = await firstListEvent(response);
  return { json, listed: listLength(json) };
}

/**
 * What the account site's own script does to sign in with the ME session: it
 * trades the token its first page receives for the address of an ID sign-in,
 * and the code that sign-in returns for the site's session.
 */
async function signIn(ports: LinkListPorts): Promise<void> {
  const entry = await landing(ports, new URL(LINK_LIST_PAGE), "/yushan/auth/me");
  const login = new URL(`${API}/mfid/login`);
  login.searchParams.set("return_url", queryValue(entry, "return_url"));
  const authorize = await exchange(ports, login, {
    authorization: `Bearer ${queryValue(entry, "token")}`,
  });

  const back = await landing(ports, authorize, "/yushan/mfid/callback");
  const callback = new URL(`${API}/mfid/callback`);
  callback.searchParams.set("code", queryValue(back, "code"));
  callback.searchParams.set("state", queryValue(back, "state"));
  // Where the site goes next is not needed: the answer is taken to set its session.
  await exchange(ports, callback, { "content-type": "application/json" });
}

/** The address a page opened at `url` ends on, which must be the site's page at `path`. */
async function landing(ports: LinkListPorts, url: URL, path: string): Promise<URL> {
  const page = await ports.open(url);
  void page.response.body?.cancel().catch(() => {});
  if (page.url.hostname !== PAGE_HOST || page.url.pathname !== path)
    throw new MoneyForwardProtocolError("unexpected-redirect", page.response.status);
  if (page.response.status !== 200) throw new MoneyForwardHttpError(page.response.status);
  return page.url;
}

function queryValue(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (!value) throw new MoneyForwardProtocolError("invalid-response");
  return value;
}

/** The address the sign-in goes on to. An answer that names an account's `email` instead means a different account. */
async function exchange(
  ports: LinkListPorts,
  url: URL,
  headers: Record<string, string>,
): Promise<URL> {
  const response = await ports.send(url, { headers: { accept: "*/*", ...headers } });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new MoneyForwardHttpError(response.status);
  }
  const answer: unknown = await response.json();
  if (typeof answer !== "object" || answer === null)
    throw new MoneyForwardProtocolError("invalid-response");
  if ("email" in answer && answer.email)
    throw new MoneyForwardProtocolError("session-not-authenticated");
  const next = "redirect_url" in answer ? answer.redirect_url : undefined;
  // The page's script may also be given an address relative to the page.
  if (typeof next !== "string" || next === "" || !URL.canParse(next, SITE))
    throw new MoneyForwardProtocolError("invalid-response");
  return new URL(next, SITE);
}

/** The stream stays open for later changes; only its first list is read. */
async function firstListEvent(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new MoneyForwardProtocolError("invalid-response");
  const decoder = new TextDecoder();
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      text += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (text.length > LIST_MAX_CHARS) throw new MoneyForwardProtocolError("invalid-response");
      const events = text.replaceAll("\r\n", "\n").split("\n\n");
      // The last piece is an event still arriving, unless the stream ended.
      for (const event of done ? events : events.slice(0, -1)) {
        const fields = event.split("\n");
        if (!fields.some((line) => line.replace(/^event: ?/u, "event:") === `event:${LIST_EVENT}`))
          continue;
        return fields
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /u, ""))
          .join("\n");
      }
      if (done) throw new MoneyForwardProtocolError("invalid-response");
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function listLength(json: string): number {
  let list: unknown;
  try {
    list = (JSON.parse(json) as { account_list?: unknown } | null)?.account_list;
  } catch {
    throw new MoneyForwardProtocolError("invalid-response");
  }
  if (!Array.isArray(list)) throw new MoneyForwardProtocolError("invalid-response");
  return list.length;
}
