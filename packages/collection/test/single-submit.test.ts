import { expect, test } from "bun:test";
import { guardSingleSignature, guardSingleSubmit } from "../src/single-submit";

const LOGIN = "https://provider.example/login";

async function guarded(allowed?: () => boolean) {
  const seen: string[] = [];
  const counts = { sent: 0, blocked: 0 };
  let listener: (request: object) => void = () => {};
  const on: string[] = [];
  await guardSingleSubmit(
    {
      on: (_event, handler) => (listener = handler),
      setBypassServiceWorker: async (value) => void on.push("bypass " + value),
      setRequestInterception: async (value) => void on.push("intercept " + value),
    },
    LOGIN,
    {
      ...(allowed && { allowed }),
      onSubmit: (sent) => (counts.sent = sent),
      onRepeat: (blocked) => (counts.blocked = blocked),
    },
  );
  expect(on).toEqual(["bypass true", "intercept true"]);
  const hop = (method: string, url: string) => ({ url: () => url, method: () => method });
  return {
    counts,
    request(method: string, url: string, chain: [string, string][] = [], gone = false) {
      const answer = (kind: string) => async () => {
        seen.push(kind);
        if (gone) throw new Error("synthetic");
      };
      listener({
        ...hop(method, url),
        postData: () => undefined,
        redirectChain: () => chain.map(([m, u]) => hop(m, u)),
        continue: answer("sent"),
        abort: answer("aborted"),
      });
      return seen.at(-1);
    },
  };
}

test("only the first login POST leaves the page", async () => {
  const page = await guarded();
  expect(page.request("GET", LOGIN)).toBe("sent");
  expect(page.request("POST", LOGIN)).toBe("sent");
  expect(page.request("POST", LOGIN)).toBe("aborted");
  expect(page.request("POST", LOGIN + "?again=1")).toBe("aborted");
  expect(page.request("GET", LOGIN)).toBe("sent");
  expect(page.counts).toEqual({ sent: 1, blocked: 2 });
});

test("a login POST outside the run's own submit is stopped", async () => {
  let armed = false;
  const page = await guarded(() => armed);
  expect(page.request("POST", LOGIN)).toBe("aborted");
  expect(page.request("POST", "https://provider.example/history")).toBe("sent");
  armed = true;
  expect(page.request("POST", LOGIN)).toBe("sent");
  expect(page.request("POST", LOGIN)).toBe("aborted");
  expect(page.counts).toEqual({ sent: 1, blocked: 2 });
});

test("another form of the same site is not touched", async () => {
  const page = await guarded();
  expect(page.request("POST", LOGIN)).toBe("sent");
  for (let i = 0; i < 2; i++)
    expect(page.request("POST", "https://provider.example/history")).toBe("sent");
  // A 302 turns the POST into a GET, so nothing there is the login again.
  expect(page.request("GET", "https://provider.example/home", [["POST", LOGIN]])).toBe("sent");
  expect(page.counts).toEqual({ sent: 1, blocked: 0 });
});

test("a 307 hop is let through once and then guarded too", async () => {
  const page = await guarded();
  const next = "https://provider.example/moved";
  expect(page.request("POST", LOGIN)).toBe("sent");
  expect(page.request("POST", next, [["POST", LOGIN]])).toBe("sent");
  expect(page.request("POST", LOGIN, [["POST", next]])).toBe("aborted");
  expect(page.request("POST", next)).toBe("aborted");
  expect(page.counts).toEqual({ sent: 2, blocked: 2 });
});

test("a page that closed meanwhile rejects nothing into the run", async () => {
  const page = await guarded();
  expect(page.request("POST", LOGIN, [], true)).toBe("sent");
  expect(page.request("POST", LOGIN, [], true)).toBe("aborted");
  await Bun.sleep(0);
});

test("it rejects when either protection can't be turned on", async () => {
  const works = async () => {};
  const fails = () => Promise.reject(new Error("synthetic"));
  for (const page of [
    { on: () => {}, setBypassServiceWorker: works, setRequestInterception: fails },
    { on: () => {}, setBypassServiceWorker: fails, setRequestInterception: works },
  ])
    await expect(guardSingleSubmit(page, LOGIN)).rejects.toThrow("synthetic");
});

test("a signature leaves the page once, however the page writes it", async () => {
  const bytes = Buffer.from(Array.from({ length: 70 }, (_, index) => (index * 37 + 251) % 256));
  const signature = bytes.toString("base64url");
  const base64 = bytes.toString("base64");
  const json = JSON.stringify({ id: "synthetic", response: { signature } });
  const unreadable = Symbol("a body that Puppeteer leaves out");
  let allowed = true;
  for (const written of [
    signature,
    base64,
    encodeURIComponent(base64),
    bytes.toString("hex").toUpperCase(),
    JSON.stringify([...bytes]),
    encodeURIComponent([...bytes].join(",")),
    JSON.stringify({ body: JSON.stringify(new Uint8Array(bytes)) }),
    "answer=" + encodeURIComponent(Buffer.from(json).toString("base64")),
    "data=" + encodeURIComponent(JSON.stringify({ v: Buffer.from(json).toString("base64") })),
    JSON.stringify(base64).replaceAll("/", "\\/"),
  ]) {
    let listener: (request: object) => void = () => {};
    const blocked: number[] = [];
    const armed = await guardSingleSignature(
      {
        on: (_event, handler) => (listener = handler),
        setBypassServiceWorker: async () => {},
        setRequestInterception: async () => {},
      },
      "https://provider.example",
      { allowed: () => allowed, onRepeat: (count) => blocked.push(count) },
    );
    const request = (url: string, body?: string | symbol) => {
      let answer = "";
      listener({
        url: () => url,
        method: () => "POST",
        postData: () => (typeof body === "string" ? body : undefined),
        hasPostData: () => body !== undefined,
        redirectChain: () => [],
        continue: async () => void (answer = "sent"),
        abort: async () => void (answer = "aborted"),
      });
      return answer;
    };
    const other = "log=" + "synthetic".repeat(20);
    expect(request("https://provider.example/options", written)).toBe("sent");
    armed(signature);
    expect(request("https://provider.example/log", other)).toBe("sent");
    allowed = false;
    expect(request("https://provider.example/early", written)).toBe("aborted");
    allowed = true;
    expect(request("https://provider.example/before", unreadable)).toBe("sent");
    expect(request("https://provider.example/a", written)).toBe("sent");
    expect(request("https://provider.example/b", written)).toBe("aborted");
    expect(request("https://provider.example/c?v=" + signature)).toBe("aborted");
    expect(request("https://provider.example/log", other)).toBe("sent");
    expect(blocked).toEqual([1, 2, 3]);
    // What can't be read leaves once for each address and takes nobody's place.
    for (const body of [unreadable, "\uFFFD\uFFFD"]) {
      const own = "https://provider.example/file-" + String(body).length;
      expect(request("https://elsewhere.example/log", body)).toBe("sent");
      expect(request("https://elsewhere.example/log", body)).toBe("sent");
      expect(request(own, body)).toBe("sent");
      expect(request(own, body)).toBe("aborted");
    }
  }
});
