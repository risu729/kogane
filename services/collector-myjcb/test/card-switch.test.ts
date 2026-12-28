// ADR 0137: one login reaches the other cards it may show by switching its
// display. Synthetic fixtures mirror the observed shapes only
// (docs/sources/myjcb.md, 2026-12-09); labels carry made-up adornments.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  currentCardKey,
  parseCardSwitchConfig,
  readCardSwitchList,
  readCardSwitchRelay,
} from "../src/card-switch";
import { collectConnection } from "../src/collector";
import { myJcbRunPlan } from "../src/shared-collection";
import {
  MYJCB_ROOT_CARDS,
  myJcbCardKeyForLabel as cardKeyForLabel,
  myJcbCardOfAccount,
} from "../../../packages/domain/src/myjcb-cards";
import { syntheticLogin } from "./synthetic-login";
import { MYJCB_DEBIT_HEADERS } from "../../../packages/domain/src/myjcb-debit-page";
import { myJcbEvidenceOnly } from "../../../packages/parsers/src/parsers/myjcb";

const ORIGIN = "https://my.jcb.co.jp";
const LABELS = {
  "jcb-card-w": "［ＺＺ］ＪＣＢカードＷ　ＸＹ",
  "recruit-card": "リクルートカード　ＸＹ",
  "kyoto-jcb-debit": "［ＺＺ］＝Ｄ　京銀ＪＣＢデビット",
  "mufg-jcb-debit": "Ｄ　三菱－ＪＣＢデビットＸＹ",
  "mizuho-jcb-debit": "Ｄ　みずほＪＣＢデビット",
} as const;
type Key = keyof typeof LABELS;
/** The provider's own order; the list omits the card shown now. */
const ORDER: readonly Key[] = [
  "recruit-card",
  "jcb-card-w",
  "kyoto-jcb-debit",
  "mufg-jcb-debit",
  "mizuho-jcb-debit",
];

function listHtml(items: readonly string[], overrides: Record<string, string> = {}): string {
  const fields = {
    ajaxResult: "OK",
    isListEmpty: items.length ? "false" : "true",
    errorMessage: "",
    sosalogId: "",
    ...overrides,
  };
  return (
    '<meta charset="UTF-8">' +
    items
      .map(
        (label, index) =>
          `<ul class="list-card-change"><li><a href="javascript:void(0)" onclick="idSwitchLogin('${index}');return false;"><span class="icon">ID切り替え</span>${label}</a></li></ul>`,
      )
      .join("") +
    Object.entries(fields)
      .map(([name, value]) => `<input type="hidden" id="${name}" name="${name}" value="${value}">`)
      .join("")
  );
}

function relayHtml(
  transitionId: string,
  action = "/iss-pc/member/user_manage/userSwitchingIdLogin.html",
): string {
  return `<html><body onload="form1.submit();"><h2>カード切替中です</h2><form id="form1" name="form1" method="post" action="${action}"><input type="hidden" name="transitionId" value="${transitionId}"></form></body></html>`;
}

describe("configuration", () => {
  const ids = ["first-card", "other"];
  test("reads one plan per named connection", () => {
    const plans = parseCardSwitchConfig(
      JSON.stringify({
        "first-card": { root: "jcb-card-w", cards: ["recruit-card", "mizuho-jcb-debit"] },
      }),
      ids,
    );
    expect(plans.get("first-card")).toEqual({
      root: "jcb-card-w",
      cards: ["recruit-card", "mizuho-jcb-debit"],
    });
    expect(plans.has("other")).toBeFalse();
    expect(parseCardSwitchConfig(undefined, ids).size).toBe(0);
  });
  test.each([
    ["an unknown connection", { missing: { root: "jcb-card-w", cards: ["recruit-card"] } }],
    ["an unknown key", { "first-card": { root: "jcb-card-w", cards: ["unknown"] } }],
    ["a root among its cards", { "first-card": { root: "jcb-card-w", cards: ["jcb-card-w"] } }],
    [
      "a repeated card",
      { "first-card": { root: "jcb-card-w", cards: ["recruit-card", "recruit-card"] } },
    ],
    ["no cards", { "first-card": { root: "jcb-card-w", cards: [] } }],
    ["an extra field", { "first-card": { root: "jcb-card-w", cards: ["recruit-card"], x: 1 } }],
    [
      "a card in two plans",
      {
        "first-card": { root: "jcb-card-w", cards: ["recruit-card"] },
        other: { root: "mizuho-jcb-debit", cards: ["recruit-card"] },
      },
    ],
  ])("refuses %s", (_name, value) => {
    expect(() => parseCardSwitchConfig(JSON.stringify(value), ids)).toThrow();
  });
  test("refuses a derived id that is a configured connection, or a root id with --", () => {
    expect(() =>
      parseCardSwitchConfig(
        JSON.stringify({ a: { root: "jcb-card-w", cards: ["recruit-card"] } }),
        ["a", "a--recruit-card"],
      ),
    ).toThrow();
    expect(() =>
      parseCardSwitchConfig(
        JSON.stringify({ "a--b": { root: "jcb-card-w", cards: ["recruit-card"] } }),
        ["a--b"],
      ),
    ).toThrow();
    expect(() =>
      parseCardSwitchConfig(
        JSON.stringify({ ["a".repeat(60)]: { root: "jcb-card-w", cards: ["recruit-card"] } }),
        ["a".repeat(60)],
      ),
    ).toThrow();
  });
});

describe("labels", () => {
  test("map full-width product labels to exactly one key", () => {
    for (const [key, label] of Object.entries(LABELS))
      expect(cardKeyForLabel(label)).toBe(key as Key);
    expect(cardKeyForLabel("ＪＣＢゴールド")).toBeUndefined();
    expect(cardKeyForLabel("リクルートカード　京銀ＪＣＢデビット")).toBe("ambiguous");
  });
  test("read the card mypage shows from its one user-stage label", () => {
    const page = (labels: string[]) =>
      `<html><body>${labels.map((label) => `<p class="user-stage"><span class="txt">${label}</span></p>`).join("")}</body></html>`;
    expect(currentCardKey(page([LABELS["mizuho-jcb-debit"]]))).toBe("mizuho-jcb-debit");
    expect(currentCardKey(page([]))).toBeUndefined();
    expect(currentCardKey(page([LABELS["jcb-card-w"], LABELS["recruit-card"]]))).toBeUndefined();
  });
});

describe("list and relay shapes", () => {
  test("a list reads as positions and labels", () => {
    expect(
      readCardSwitchList(listHtml([LABELS["recruit-card"], LABELS["kyoto-jcb-debit"]])).items,
    ).toEqual([
      { listNum: 0, label: LABELS["recruit-card"] },
      { listNum: 1, label: LABELS["kyoto-jcb-debit"] },
    ]);
    expect(readCardSwitchList(listHtml([])).items).toEqual([]);
  });
  test.each([
    ["ajaxResult not OK", listHtml(["a"], { ajaxResult: "NG" })],
    ["an error message", listHtml(["a"], { errorMessage: "x" })],
    ["an empty flag that disagrees", listHtml(["a"], { isListEmpty: "true" })],
    ["a missing field", listHtml(["a"]).replace(/<input[^>]*sosalogId[^>]*>/u, "")],
    ["an extra input", `${listHtml(["a"])}<input type="hidden" id="x" name="x" value="">`],
    [
      "a gap in positions",
      listHtml(["a", "b"]).replace("idSwitchLogin('1')", "idSwitchLogin('2')"),
    ],
    [
      "an anchor outside the list",
      `${listHtml(["a"])}<a onclick="idSwitchLogin('1');return false;">b</a>`,
    ],
    ["another onclick", listHtml(["a"]).replace("return false;", "go();")],
    ["an empty label", listHtml([""])],
  ])("a list with %s is refused", (_name, html) => {
    expect(() => readCardSwitchList(html)).toThrow(
      expect.objectContaining({ code: "card-switch-list" }),
    );
  });
  test("the relay yields its one transition id", () => {
    const url = new URL(`${ORIGIN}/iss-pc/member/common/pluralIdChangeRedirect.html`);
    expect(readCardSwitchRelay(relayHtml("Tid+/=09"), url)).toBe("Tid+/=09");
    for (const html of [
      relayHtml("x", "/iss-pc/member/user_manage/other.html"),
      relayHtml("x", "https://evil.example/iss-pc/member/user_manage/userSwitchingIdLogin.html"),
      relayHtml("x", "/iss-pc/member/user_manage/userSwitchingIdLogin.html?x=1"),
      relayHtml("has space"),
      relayHtml("x").replace("</form>", '<input type="hidden" name="y" value="z"></form>'),
      relayHtml("x") + relayHtml("y"),
      relayHtml("x").replace('id="form1"', 'id="form2"'),
    ])
      expect(() => readCardSwitchRelay(html, url)).toThrow(
        expect.objectContaining({ code: "card-switch-relay" }),
      );
  });
});

/** A synthetic MyJCB that keeps which card the session shows. */
function provider(
  options: {
    start?: Key;
    listStatus?: number;
    landOn?: Key;
    landFirstOn?: Key;
    failDebitFor?: Key;
    omit?: Key;
  } = {},
) {
  let current: Key = options.start ?? "jcb-card-w";
  let logins = 0;
  const requests: string[] = [];
  const bodies: string[] = [];
  const html = (text: string, status = 200) =>
    new Response(text, { status, headers: { "content-type": "text/html; charset=utf-8" } });
  const offered = () => ORDER.filter((key) => key !== current && key !== options.omit);
  const fetcher = async (input: unknown, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push(`${method} ${url.pathname}${url.search} @${current}`);
    if (typeof init?.body === "string") bodies.push(init.body);
    switch (url.pathname) {
      case "/iss-pc/member/mypage/mypage.html":
        return html(
          `<html><body><a href="#">ログアウト</a><p class="user-stage"><span class="txt">${LABELS[current]}</span></p><a href="/iss-pc/member/debit/details/debitDetailMenu.html?link_id=myj_main_debitDetailMenu">デビット</a></body></html>`,
        );
      case "/iss-pc/member/common/pluralIdChangeAjaxMypage.html":
        if (options.listStatus) return html("", options.listStatus);
        return html(listHtml(offered().map((key) => LABELS[key])));
      case "/iss-pc/member/common/pluralIdChangeRedirect.html": {
        const form = new URLSearchParams(String(init?.body));
        const target = offered()[Number(form.get("listNum"))]!;
        return html(relayHtml(`tid-${target}`));
      }
      case "/iss-pc/member/user_manage/userSwitchingIdLogin.html": {
        const form = new URLSearchParams(String(init?.body));
        logins += 1;
        current =
          options.landOn ??
          (logins === 1 ? options.landFirstOn : undefined) ??
          (form.get("transitionId")!.slice(4) as Key);
        return new Response(null, {
          status: 302,
          headers: { location: `${ORIGIN}/iss-pc/member/user_manage/userLoginForward.html` },
        });
      }
      case "/iss-pc/member/user_manage/userLoginForward.html":
        return new Response(null, {
          status: 302,
          headers: { location: "/iss-pc/member/mypage/mypage.html" },
        });
      case "/iss-pc/member/debit/details/debitDetailMenu.html":
        if (options.failDebitFor === current) return html("", 500);
        return html(
          '<a href="/iss-pc/member/debit/details/debitDetail.html?seq=0">最新</a><select id="seq" name="seq"><option value=""></option></select>',
        );
      case "/iss-pc/member/debit/details/debitDetail.html":
        return html(
          `<select id="seq" name="seq"><option value="0" selected>2030年1月16日～2030年2月15日分</option></select><div class="pc-disp"><table><tr>${MYJCB_DEBIT_HEADERS.ordinary.map((h) => `<th>${h}</th>`).join("")}</tr><tr>${["本人", "2030/02/04", "架空店舗", "1,200", "", "000001"].map((c) => `<td>${c}</td>`).join("")}</tr></table></div>`,
        );
      default:
        return html("", 404);
    }
  };
  return { requests, bodies, fetcher, current: () => current };
}

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function run(
  fake: ReturnType<typeof provider>,
  extra: Partial<Parameters<typeof collectConnection>[0]> = {},
) {
  spies.push(
    spyOn(globalThis, "fetch").mockImplementation(fake.fetcher as unknown as typeof fetch),
  );
  return collectConnection({
    connectionId: "first-card",
    login: () => syntheticLogin(),
    cardSwitch: {
      root: "jcb-card-w",
      cards: ["recruit-card", "kyoto-jcb-debit", "mufg-jcb-debit", "mizuho-jcb-debit"],
    },
    ...extra,
  });
}

describe("collection through the switch", () => {
  test("each card is its own connection; the list is re-read because positions move", async () => {
    const fake = provider();
    const result = await run(fake);
    expect(result.summary.connectionId).toBe("first-card");
    expect(result.summary.cardSwitch).toEqual({ code: "complete", cardCount: 4, reachedCount: 4 });
    expect(
      result.switched?.map((card) => [card.summary.connectionId, card.summary.status]),
    ).toEqual([
      ["first-card--recruit-card", "success"],
      ["first-card--kyoto-jcb-debit", "success"],
      ["first-card--mufg-jcb-debit", "success"],
      ["first-card--mizuho-jcb-debit", "success"],
    ]);
    for (const card of result.switched ?? [])
      expect(card.summary).toMatchObject({ reachedBy: "switch", rootConnectionId: "first-card" });
    // The list omits the card shown now, so one position names different
    // cards: 1 is Kyoto from Recruit and the root card from Mizuho.
    const selects = fake.bodies.filter((body) => body.startsWith("smpFlg="));
    expect(selects.map((body) => new URLSearchParams(body).get("listNum"))).toEqual([
      "0",
      "1",
      "2",
      "3",
      "1",
    ]);
    // Back on the root card at the end.
    expect(fake.current()).toBe("jcb-card-w");
    // The plan persists: one unit per card plus the switch's own.
    const connections = [result, ...(result.switched ?? [])].map((c) => ({
      summary: c.summary,
      artifacts: c.artifacts,
    }));
    const plan = await myJcbRunPlan({
      schemaVersion: "1",
      runId: "123e4567-e89b-42d3-a456-426614174000",
      startedAt: "2030-03-01T00:00:00Z",
      completedAt: "2030-03-01T00:05:00Z",
      status: "success",
      trigger: "scheduled",
      failures: [],
      connections,
    });
    const unitKeys = plan.run.units.map((unit) => unit.unitKey);
    expect(unitKeys).toContain("first-card:card-switch");
    expect(unitKeys).toContain("first-card--mizuho-jcb-debit");
    expect(plan.run.units.find((unit) => unit.unitKey === "first-card:card-switch")).toMatchObject({
      coverageStatus: "complete",
      artifactCount: 0,
    });
    expect(
      plan.artifacts.some(
        (a) => a.artifactKey === "first-card--kyoto-jcb-debit/debit-detail-00.html",
      ),
    ).toBeTrue();
    const manifest = new TextDecoder().decode(
      (plan.artifacts.find((a) => a.artifactKey === "manifest.json")!.body as { bytes: Uint8Array })
        .bytes,
    );
    for (const label of Object.values(LABELS)) expect(manifest).not.toContain(label);
    expect(manifest).not.toContain("tid-");
    // Each card's discovery record passes the Processor's validator, which
    // admits no key beyond the root connection's.
    for (const card of [result, ...(result.switched ?? [])]) {
      const discovery = card.artifacts.find((a) => a.dataset === "discovery")!;
      expect(
        myJcbEvidenceOnly.parse(new TextEncoder().encode(String(discovery.body)), {
          id: 1,
          sourceId: "myjcb",
          runStatus: "success",
          runFailureCount: 0,
          dataset: "discovery",
          url: null,
          mime: "application/json",
          statementState: null,
          period: null,
          fetchedAt: "2030-03-01T00:01:00.000Z",
          sha256: "0".repeat(64),
          artifactKey: `${card.summary.connectionId}/discovery.json`,
        }),
      ).toEqual({ observations: [], warnings: [] });
    }
  });

  test("a login that lands on another card stops before storing anything", async () => {
    await expect(run(provider({ start: "recruit-card" }))).rejects.toMatchObject({
      code: "card-switch-root",
    });
  });

  test("a card whose page fails is its own failed unit and the next card is still read", async () => {
    const result = await run(provider({ failDebitFor: "kyoto-jcb-debit" }));
    expect(result.switched?.map((card) => card.summary.status)).toEqual([
      "success",
      "failed",
      "success",
      "success",
    ]);
    expect(result.summary.cardSwitch?.code).toBe("complete");
  });

  test("a switch that lands on the wrong card fails that card", async () => {
    const result = await run(provider({ landOn: "recruit-card" }));
    expect(result.switched?.[0]?.summary.status).toBe("success");
    expect(result.switched?.[1]?.summary.stopCode).toBe("card_switch_card_mismatch");
    expect(result.summary.cardSwitch).toMatchObject({ code: "partial", reachedCount: 1 });
  });

  test("a switch that lands on the wrong card still switches back to the root", async () => {
    const fake = provider({ landFirstOn: "mizuho-jcb-debit" });
    const result = await run(fake, {
      cardSwitch: { root: "jcb-card-w", cards: ["recruit-card"] },
    });
    expect(result.switched?.[0]?.summary.stopCode).toBe("card_switch_card_mismatch");
    expect(result.summary.cardSwitch).toEqual({ code: "partial", cardCount: 1, reachedCount: 0 });
    expect(fake.current()).toBe("jcb-card-w");
  });

  test("a session-ending list response stops every card left", async () => {
    const result = await run(provider({ listStatus: 403 }));
    expect(result.switched?.map((card) => card.summary.stopCode)).toEqual([
      "card_switch_stopped",
      "card_switch_stopped",
      "card_switch_stopped",
      "card_switch_stopped",
    ]);
    expect(result.summary.status).toBe("success");
    expect(result.summary.cardSwitch).toEqual({ code: "partial", cardCount: 4, reachedCount: 0 });
  });

  test("no switch starts after the deadline", async () => {
    let now = 0;
    const fake = provider();
    const result = await run(fake, {
      switchDeadline: 2,
      now: () => now++,
    });
    expect(result.switched?.map((card) => card.summary.stopCode ?? card.summary.status)).toEqual([
      "success",
      "success",
      "card_switch_deadline",
      "card_switch_deadline",
    ]);
  });

  test("a card missing from the list is failed with its own code", async () => {
    const result = await run(provider({ omit: "mufg-jcb-debit" }));
    expect(result.switched?.map((card) => card.summary.stopCode ?? card.summary.status)).toEqual([
      "success",
      "success",
      "card_switch_card_missing",
      "success",
    ]);
    expect(result.summary.cardSwitch).toMatchObject({ code: "partial", reachedCount: 3 });
  });
});

describe("the run", () => {
  test("a root that stops leaves a failed unit for every configured card and a failed switch unit", async () => {
    const { FakeR2Bucket } = await import("../../../packages/collection/test/fake-bucket");
    const collector = await import("../src/collector");
    const { alarmCollection } = await import("../src/worker");
    const data = new FakeR2Bucket();
    const collect = spyOn(collector, "collectConnection").mockRejectedValue(
      Object.assign(new Error("synthetic"), {}),
    );
    const quiet = ["log", "warn", "error"].map((level) =>
      spyOn(console, level as "log").mockImplementation(() => {}),
    );
    spies.push(collect, ...quiet);
    const env = {
      COLLECTOR_SCHEMA_VERSION: "myjcb-worker-poc-v1",
      MYJCB_CARD_SWITCH: JSON.stringify({
        "first-card": { root: "jcb-card-w", cards: ["recruit-card", "mizuho-jcb-debit"] },
      }),
      DATA: data,
    } as unknown as Env;
    expect((await alarmCollection(env, "0 21 * * *", Date.now())).status).toBe("failed");
    const terminal = [...data.entries.keys()].find((key) => key.endsWith("/terminal.json"))!;
    const units = JSON.parse(new TextDecoder().decode(data.entries.get(terminal)!.bytes))
      .units as Array<{
      unitKey: string;
      safeErrorCode?: string;
    }>;
    expect(units.map((unit) => [unit.unitKey, unit.safeErrorCode]).sort()).toEqual([
      ["first-card", "unclassified"],
      ["first-card--mizuho-jcb-debit", "card_switch_stopped"],
      ["first-card--recruit-card", "card_switch_stopped"],
      ["first-card:card-switch", "card_switch_stopped"],
    ]);
  });
});

test("the App knows each login's cards as the deployed variable names them (ADR 0159)", async () => {
  const text = await Bun.file(new URL("../wrangler.jsonc", import.meta.url)).text();
  const value = JSON.parse(/"MYJCB_CARD_SWITCH":\s*("(?:[^"\\]|\\.)*")/u.exec(text)![1]!) as string;
  const plans = parseCardSwitchConfig(value, [...MYJCB_ROOT_CARDS.keys()]);
  expect([...plans].map(([connection, plan]) => [connection, plan.root])).toEqual([
    ...MYJCB_ROOT_CARDS,
  ]);
  for (const [connection, { root, cards }] of plans) {
    expect(myJcbCardOfAccount(`myjcb:${connection}:root`)).toBe(root);
    for (const key of cards)
      expect(myJcbCardOfAccount(`myjcb:${connection}--${key}:root`)).toBe(key);
  }
  for (const other of ["myjcb:first-card--gold:root", "myjcb:first-card:j-point:total", "x"])
    expect(myJcbCardOfAccount(other)).toBeUndefined();
});
