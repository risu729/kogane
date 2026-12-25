import { expect, test } from "bun:test";
import { afterSignIn, API, BALANCE, POINTS, STATEMENT } from "../src/reads";

const SITE = "https://www.netbk.co.jp";
const all = (requests: [method: string, address: string][], document = false) =>
  requests.map(([method, address]) => afterSignIn(method, address, document));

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
