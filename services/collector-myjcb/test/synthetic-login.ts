import { decodeMyJcbHtml, MyJcbReadClient } from "../src/client";
import { CookieJar } from "../src/cookie-jar";
import type { ProtectedLoginResult } from "../src/login-protection";
import { MYJCB_ORIGIN } from "../src/policy";

/** A login that succeeded: the mypage that the test's own `fetch` serves, and one cookie. */
export async function syntheticLogin(
  cookie = { name: "synthetic", value: "synthetic-cookie" },
): Promise<ProtectedLoginResult> {
  const jar = new CookieJar();
  jar.importBrowserCookies([cookie], new URL(MYJCB_ORIGIN));
  const { body, contentType } = await new MyJcbReadClient(jar, "synthetic-agent").get("mypage");
  return {
    jar,
    userAgent: "synthetic-agent",
    mypageHtml: decodeMyJcbHtml(body, contentType),
    close: async () => {},
  };
}
