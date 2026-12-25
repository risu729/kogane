import { expect, test } from "bun:test";
import { guardSingleSubmit } from "../src/single-submit";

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
