import { expect, test } from "bun:test";
import { openPasswordLogin } from "../src/login-protection";

/** A page that records what was asked of it, and lets a test send requests through it. */
function fakePage(response: object | null) {
  const steps: string[] = [];
  let listener: ((request: object) => void) | undefined;
  const page = {
    url: () => "https://my.jcb.co.jp/Login",
    title: async () => "",
    on: (_event: string, handler: (request: object) => void) => {
      listener = handler;
      return page;
    },
    setBypassServiceWorker: async () => void steps.push("bypass"),
    setRequestInterception: async (on: boolean) => void steps.push(`intercept ${on}`),
    goto: async (url: string) => {
      steps.push(`goto ${new URL(url).pathname}`);
      return response;
    },
  };
  const send = (method: string, url: string) => {
    let answer = "";
    listener!({
      url: () => url,
      method: () => method,
      redirectChain: () => [],
      continue: async () => void (answer = "sent"),
      abort: async () => void (answer = "stopped"),
    });
    return answer;
  };
  return { page: page as unknown as Parameters<typeof openPasswordLogin>[0], steps, send };
}

test("the login page opens behind a guard that lets one login POST leave it", async () => {
  const { page, steps, send } = fakePage({});
  const counts: [string, number][] = [];
  await openPasswordLogin(page, {
    op: (_name, task) => task(),
    requestFailed: () => {},
    page: () => {},
    secret: () => {},
    count: (name, value) => void counts.push([name, value]),
  });
  expect(steps).toEqual(["bypass", "intercept true", "goto /Login"]);
  const login = "https://my.jcb.co.jp/iss-pc/member/user_manage/Login";
  expect(send("GET", "https://my.jcb.co.jp/Login")).toBe("sent");
  expect(send("POST", login)).toBe("sent");
  expect(send("POST", login)).toBe("stopped");
  expect(counts).toEqual([
    ["login-posts", 1],
    ["login-repeats-blocked", 1],
  ]);
});

test("a login page without a response, as when nothing was intercepted, stops the login", async () => {
  const { page } = fakePage(null);
  await expect(openPasswordLogin(page)).rejects.toThrow("MyJCB login page gave no response");
});
