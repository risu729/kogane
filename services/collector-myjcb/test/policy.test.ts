import { describe, expect, test } from "bun:test";
import { allowedUrl, assertAllowedForm, assertAllowedRequest } from "../src/policy";

describe("MyJCB read-only allowlist", () => {
  test("permits the observed debit sequence range", () => {
    expect(allowedUrl("debit-detail", new URLSearchParams({ seq: "14" })).pathname).toBe(
      "/iss-pc/member/debit/details/debitDetail.html",
    );
  });

  test("permits a debit period's two original files by GET with only its sequence", () => {
    expect(allowedUrl("debit-csv", new URLSearchParams({ seq: "14" })).pathname).toBe(
      "/iss-pc/member/debit/details/debitDetailCsv.html",
    );
    expect(allowedUrl("debit-pdf", new URLSearchParams({ seq: "0" })).pathname).toBe(
      "/iss-pc/member/debit/details/debitDetailPdf.html",
    );
    expect(() => allowedUrl("debit-csv", new URLSearchParams({ seq: "15" }))).toThrow();
    expect(() =>
      allowedUrl("debit-pdf", new URLSearchParams({ seq: "1", output: "pdf" })),
    ).toThrow();
    expect(() =>
      assertAllowedRequest(
        "debit-csv",
        "POST",
        "https://my.jcb.co.jp/iss-pc/member/debit/details/debitDetailCsv.html?seq=1",
      ),
    ).toThrow();
  });

  test("rejects unknown query fields and methods", () => {
    expect(() => allowedUrl("debit-detail", new URLSearchParams({ seq: "15" }))).toThrow();
    expect(() =>
      assertAllowedRequest(
        "debit-detail",
        "POST",
        "https://my.jcb.co.jp/iss-pc/member/debit/details/debitDetail.html?seq=0",
      ),
    ).toThrow();
    expect(() =>
      assertAllowedRequest(
        "mypage",
        "GET",
        "https://evil.example/iss-pc/member/mypage/mypage.html",
      ),
    ).toThrow();
  });

  test("permits only the observed credit read/export contracts", () => {
    expect(
      // Positions count the menu's schedule pages too; the past-month window
      // reached 18 on 2026-11-15, so the bound is 18 (MAX_DETAIL_POSITION).
      allowedUrl("credit-detail", new URLSearchParams({ detailMonth: "18", output: "web" }))
        .pathname,
    ).toBe("/iss-pc/member/details_inquiry/detail.html");
    expect(
      allowedUrl("credit-pdf", new URLSearchParams({ detailMonth: "10", output: "pdf" })).pathname,
    ).toBe("/iss-pc/member/details_inquiry/detailDbPdf.html");
    expect(() =>
      allowedUrl("credit-detail", new URLSearchParams({ detailMonth: "19", output: "web" })),
    ).toThrow();
  });

  test("admits the observed switch forms only, field by field and in order (ADR 0137)", () => {
    const select = new URLSearchParams([
      ["smpFlg", "false"],
      ["listNum", "3"],
      ["ajaxResult", "OK"],
      ["isListEmpty", "false"],
      ["errorMessage", ""],
      ["sosalogId", ""],
    ]);
    expect(() => assertAllowedForm("card-switch-select", select)).not.toThrow();
    const reordered = new URLSearchParams([...select.entries()].reverse());
    expect(() => assertAllowedForm("card-switch-select", reordered)).toThrow();
    const extra = new URLSearchParams(select);
    extra.append("listNum", "2");
    expect(() => assertAllowedForm("card-switch-select", extra)).toThrow();
    const message = new URLSearchParams(select);
    message.set("errorMessage", "x");
    expect(() => assertAllowedForm("card-switch-select", message)).toThrow();
    const listNum = new URLSearchParams(select);
    listNum.set("listNum", "15");
    expect(() => assertAllowedForm("card-switch-select", listNum)).toThrow();
    expect(() =>
      assertAllowedForm("card-switch-login", new URLSearchParams({ transitionId: "Ab9+/=" })),
    ).not.toThrow();
    expect(() =>
      assertAllowedForm("card-switch-login", new URLSearchParams({ transitionId: "a b" })),
    ).toThrow();
    expect(() => assertAllowedForm("card-switch-list", new URLSearchParams())).not.toThrow();
    expect(() => assertAllowedForm("card-switch-list", new URLSearchParams({ a: "" }))).toThrow();
    expect(() => assertAllowedForm("mypage", new URLSearchParams())).toThrow();
    expect(() =>
      assertAllowedRequest(
        "card-switch-forward",
        "GET",
        "https://my.jcb.co.jp/iss-pc/member/user_manage/userLoginForward.html?next=x",
      ),
    ).toThrow();
  });
});
