import { expect, test } from "bun:test";
import { afterSignature, API, BALANCE, POINTS, SIGNATURE, STATEMENT } from "../src/reads";

const SITE = "https://www.netbk.co.jp";
const all = (requests: [method: string, address: string][], document = false, signingIn = false) =>
  requests.map(([method, address]) => afterSignature(method, address, document, signingIn));

test("the pages' own reads leave", () => {
  const reads: [string, string][] = [
    ["GET", API + "wpl020101A/v1/doInit"],
    ["GET", API + "wpl020201/v2/doInit?crncyCode=01"],
    ["GET", API + "wpl020201/v1/doShowMonthlyChart"],
    ["GET", API + "wpl020201/v1/doMonthlyShow?dspYearMonth=209601"],
    ["POST", API + "wpl021103/v1/doShow"],
  ];
  expect(all(reads)).toEqual(reads.map(() => "send"));
  expect(all(reads.map(([, address]) => ["OPTIONS", address]))).toEqual(reads.map(() => "send"));
  const pages = [BALANCE, STATEMENT, POINTS];
  pages.push(SITE + "/contents/pages/wpl021103B/i021103CT/DI02110310?CallerScreen=2");
  expect(
    all(
      pages.map((page) => ["GET", page]),
      true,
    ),
  ).toEqual(pages.map(() => "send"));
});

test("every other request to the bank's data host is stopped", () => {
  const others: [string, string][] = [
    ["POST", API + "wpl020101A/v1/doInit"],
    ["GET", API + "wpl021103/v1/doShow"],
    ["GET", API + "wpl020201/v2/doInit/"],
    ["GET", API + "wpl020201//v2/doInit"],
    ["GET", API + "WPL020201/v2/doInit"],
    ["POST", API + "wpl020201/v2/doDecideMemoEdit"],
    ["OPTIONS", API + "wpl020201/v2/doDecideMemoEdit"],
    ["GET", API + "wpl020201/v1/doCSVDownload"],
    ["POST", "https://api.www.netbk.co.jp/auth/v1/notify/authenticationResult"],
    ["GET", "https://api.www.netbk.co.jp:8443/web/wpl020201/v2/doInit"],
    ["GET", "http://api.www.netbk.co.jp/web/wpl020201/v2/doInit"],
    ["GET", "https://authn.www.netbk.co.jp/auth/v1/request/authentication"],
    ["GET", "https://netbk.co.jp/"],
    ["GET", "https://www.netbk.co.jp./wpl/NBGate/x"],
    ["GET", "http://www.netbk.co.jp/contents/a.js"],
    ["GET", "not an address"],
  ];
  expect(all(others)).toEqual(others.map(() => "stop"));
});

test("only the pages that are read open, on any site", () => {
  const pages: [string, string][] = [
    ["GET", SITE + "/contents/pages/wpl040101/i040101CT/DI04010100"],
    ["GET", SITE + "/contents/"],
    ["GET", SITE + "/wpl/NBGate/i010000CT"],
    ["POST", BALANCE],
    ["GET", BALANCE + "/x"],
    ["GET", "https://example.com/"],
  ];
  expect(all(pages, true)).toEqual(pages.map(() => "stop"));
});

test("the older gateway gets nothing, files and the visitor check do", () => {
  const gateway: [string, string][] = [
    ["GET", SITE + "/wpl/NBGate/p900517CT"],
    ["POST", SITE + "/wpl/NBGate/i900302CT/"],
    ["POST", SITE + "/wpl/NBGate"],
    ["GET", SITE + "/wpl"],
    ["POST", SITE + "/WPL/nbgate"],
    ["POST", SITE + "//wpl/NBGate"],
    ["POST", SITE + "/%77pl/NBGate"],
    ["POST", SITE + "/contents/../wpl/NBGate"],
    ["POST", SITE + "/contents/%2e%2e/wpl/NBGate"],
    ["GET", SITE + "/contents/..%2fwpl/NBGate"],
    ["GET", SITE + "/contents/..;/wpl/NBGate"],
  ];
  expect(all(gateway)).toEqual(gateway.map(() => "answer"));
  const rest: [string, string][] = [
    ["GET", SITE + "/contents/a.js"],
    ["GET", SITE + "/iyc0uk/a"],
    ["POST", SITE + "/iyc0uk/a"],
    ["POST", "https://statistics.example/collect"],
    ["GET", "https://notnetbk.co.jp/a.js"],
  ];
  expect(all(rest)).toEqual(rest.map(() => "send"));
  const others: [string, string][] = [
    ["POST", SITE + "/contents/a"],
    ["POST", SITE + "/auth/a"],
    ["GET", SITE + "/auth/a"],
  ];
  expect(all(others)).toEqual(others.map(() => "stop"));
});

test("the rest of the sign-in leaves only until the home page is seen", () => {
  const authn = "https://authn.www.netbk.co.jp/auth/";
  const steps: [string, string][] = [
    ["POST", SIGNATURE],
    ["GET", "https://authz.netbk.co.jp/api/connect/v1/authz?client_id=x"],
    ["GET", authn + "v1/request/authentication?x=1"],
    ["POST", authn + "v2/notify/authenticationResult"],
    ["GET", "https://authz.netbk.co.jp/api/cn10_web/v1/callback?code=x"],
    ["GET", "https://api.www.netbk.co.jp/wg/v1/auth/login/authcode/callback"],
    ["POST", API + "login/v1/doTelCertification"],
    ["GET", API + "auth/callback"],
  ];
  const asked = steps.map(([, address]): [string, string] => ["OPTIONS", address]);
  expect(all([...steps, ...asked], false, true)).toEqual([...steps, ...asked].map(() => "send"));
  expect(all([...steps, ...asked])).toEqual([...steps, ...asked].map(() => "stop"));
  // None of them opens as a page, and the home page only now.
  expect(all(steps, true, true)).toEqual(steps.map(() => "stop"));
  const home: [string, string][] = [
    ["GET", SITE + "/contents/pages/wpl010002/i010002CT/DI01000200?CallerScreen=1"],
  ];
  expect([all(home, true, true), all(home, true)]).toEqual([["send"], ["stop"]]);
});

test("nothing else of the bank leaves during the sign-in", () => {
  const others: [string, string][] = [
    ["POST", API + "wpl020201/v2/doDecideMemoEdit"],
    ["GET", API + "login/v1/doTelCertification"],
    ["POST", API + "login/v1/doPasskeyLogin"],
    ["POST", "https://api.www.netbk.co.jp/auth/v1/notify/authenticationResult"],
    ["POST", "https://authn.www.netbk.co.jp/auth/v1/request/authentication"],
    ["POST", "https://authz.netbk.co.jp/api/connect/v1/authz"],
    ["POST", SITE + "/contents/a"],
  ];
  expect(all(others, false, true)).toEqual(others.map(() => "stop"));
  expect(all([["POST", SITE + "/wpl/NBGate/i900302CT/"]], false, true)).toEqual(["answer"]);
  const pages: [string, string][] = [
    ["GET", SITE + "/contents/pages/wpl040101/i040101CT/DI04010100"],
    ["GET", SITE + "/contents/pages/wpl010101E/i010101CT/DI01010240"],
  ];
  expect(all(pages, true, true)).toEqual(["stop", "stop"]);
});
