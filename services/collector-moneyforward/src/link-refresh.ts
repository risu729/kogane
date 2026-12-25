// Asks MoneyForward to update the linked institutions before Kogane reads them
// (ADR 0132, amendment 2026-12-24).
//
// The list of every link, with the time of its last update and of the next
// automatic one, is an event stream that MoneyForward's own account page
// reads. A press makes MoneyForward log in to the institution, and it computes
// the next automatic update from that moment, so one press a day keeps the
// automatic updates, and the login notices they cause, from happening at a
// time Kogane does not know.
import { MoneyForwardHttpError, MoneyForwardProtocolError } from "./diagnostics";

export const LINK_LIST_PAGE = "https://moneyforward.com/vault?return_url=vpass://";
const PAGE_HOST = "account.moneyforward.com";
const SITE = `https://${PAGE_HOST}/yushan/`;
const API = "https://api.account.moneyforward.com";
const LINKS_API = `${API}/accounts`;
const LIST_EVENT = "account-list-update";

/** A link updated more recently than this is not pressed again. */
const FRESH_MS = 20 * 60 * 60 * 1000;
/** Between two presses, as a person pressing one row after another. */
const PRESS_GAP_MS = 2_000;
const POLL_MS = 10_000;
/** Counted from the start of the refresh: the last press, and the last look at the list. */
const PRESS_BUDGET_MS = 3 * 60 * 1000;
const REFRESH_BUDGET_MS = 5 * 60 * 1000;
/** 37 links on 2026-12-24 came to 16 KB. */
const LIST_MAX_CHARS = 512 * 1024;
const MAX_LINKS = 100;

interface ProviderLink {
  readonly id: string;
  readonly name: string;
  /** Null when MoneyForward states none. */
  readonly lastAttemptAt: number | null;
  /** Needs nothing from the owner, and MoneyForward updates it by itself. */
  readonly automatic: boolean;
}

export interface LinkRefreshResult {
  /** Links MoneyForward lists. */
  readonly listed: number;
  /** Links it updates by itself and last tried more than 20 hours ago. */
  readonly due: number;
  /** Presses MoneyForward accepted. */
  readonly pressed: number;
  /** Presses it refused or that got no answer; never sent again in the run. */
  readonly refused: number;
  /** Pressed links whose update ended within the wait. */
  readonly finished: number;
}

/**
 * The two requests the collector lends, which carry its signed-in session. Each
 * must end by itself: nothing here bounds one request.
 */
export interface LinkRefreshPorts {
  open(url: URL): Promise<{ url: URL; response: Response }>;
  send(url: URL, init: RequestInit): Promise<Response>;
  /** A link id, so that the caller keeps it out of its logs. */
  secret(id: string): void;
  /** Each list as MoneyForward sent it, once it was read as one. */
  onList(json: string): void;
  /** Called just before a press, with the institution's name as MoneyForward states it. */
  beforePress(institution: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export async function refreshLinks(ports: LinkRefreshPorts): Promise<LinkRefreshResult> {
  const startedAt = ports.now();
  await signIn(ports);

  const links = await readLinks(ports);
  for (const link of links) ports.secret(link.id);
  const due = links.filter(
    (link) =>
      link.automatic && link.lastAttemptAt !== null && link.lastAttemptAt < startedAt - FRESH_MS,
  );
  const pressed: ProviderLink[] = [];
  let refused = 0;
  for (const [index, link] of due.entries()) {
    if (index > 0) await ports.sleep(PRESS_GAP_MS);
    if (ports.now() - startedAt > PRESS_BUDGET_MS) break;
    await ports.beforePress(link.name);
    try {
      const response = await ports.send(
        new URL(`${LINKS_API}/aggregate/${encodeURIComponent(link.id)}`),
        { method: "POST", headers: { accept: "*/*", "content-type": "application/json" } },
      );
      void response.body?.cancel().catch(() => {});
      if (response.ok) pressed.push(link);
      else refused += 1;
    } catch {
      refused += 1;
    }
  }
  // MoneyForward moves the last attempt forward when an update ends, also when
  // the institution was unavailable.
  let waiting = pressed;
  while (waiting.length > 0 && ports.now() - startedAt < REFRESH_BUDGET_MS) {
    await ports.sleep(POLL_MS);
    let current: Map<string, number | null>;
    try {
      current = new Map((await readLinks(ports)).map((link) => [link.id, link.lastAttemptAt]));
    } catch {
      continue;
    }
    waiting = waiting.filter((link) => (current.get(link.id) ?? 0) <= (link.lastAttemptAt ?? 0));
  }
  return {
    listed: links.length,
    due: due.length,
    pressed: pressed.length,
    refused,
    finished: pressed.length - waiting.length,
  };
}

/**
 * What the account site's own script does to sign in with the ME session: it
 * trades the token its first page receives for the address of an ID sign-in,
 * and the code that sign-in returns for the site's session.
 */
async function signIn(ports: LinkRefreshPorts): Promise<void> {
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
async function landing(ports: LinkRefreshPorts, url: URL, path: string): Promise<URL> {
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
  ports: LinkRefreshPorts,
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

async function readLinks(ports: LinkRefreshPorts): Promise<ProviderLink[]> {
  const response = await ports.send(new URL(LINKS_API), {
    headers: { accept: "text/event-stream" },
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new MoneyForwardHttpError(response.status);
  }
  const json = await firstListEvent(response);
  const links = parseLinkList(json);
  ports.onList(json);
  return links;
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

export function parseLinkList(data: string): ProviderLink[] {
  let list: unknown;
  try {
    list = (JSON.parse(data) as { account_list?: unknown } | null)?.account_list;
  } catch {
    throw new MoneyForwardProtocolError("invalid-response");
  }
  if (!Array.isArray(list) || list.length > MAX_LINKS)
    throw new MoneyForwardProtocolError("invalid-response");
  return (list as unknown[]).map((value) => {
    if (!value || typeof value !== "object")
      throw new MoneyForwardProtocolError("invalid-response");
    const row = value as Record<string, unknown>;
    const lastAttemptAt = instant(row["last_aggregated_at"]);
    const nextAt = instant(row["next_aggregated_at"]);
    if (typeof row["id"] !== "string" || !row["id"] || typeof row["service_name"] !== "string")
      throw new MoneyForwardProtocolError("invalid-response");
    return {
      id: row["id"],
      name: row["service_name"],
      lastAttemptAt,
      // Status 0 is a link that needs nothing from the owner. One without a next
      // time is never updated by MoneyForward itself, so it causes no notice, and
      // a press could ask the institution for a second factor.
      automatic: row["status_code"] === 0 && row["is_suspended"] === false && nextAt !== null,
    };
  });
}

/** A time without its offset would be read in the Worker's zone, nine hours off. */
function instant(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const parsed =
    typeof value === "string" && /T.*(?:Z|[+-]\d{2}:?\d{2})$/u.test(value)
      ? Date.parse(value)
      : NaN;
  if (!Number.isFinite(parsed)) throw new MoneyForwardProtocolError("invalid-response");
  return parsed;
}
