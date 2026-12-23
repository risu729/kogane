// A one-page projection for a browser that already shows the approved member
// inquiry. No navigation, sign-in, request, storage or import is performed.
import type { Page } from "playwright";
import {
  readRecruitPointBalances,
  RECRUIT_LIMITED_SITES,
} from "../../../packages/domain/src/recruit-point.ts";

const balanceUrl = "https://point.recruit.co.jp/point/balanceRef/";

export async function readRecruitPointInquiry(page: Pick<Page, "url" | "evaluate">) {
  try {
    if (page.url() !== balanceUrl) return null;
    const candidate = await page.evaluate(
      ({ url, sites }) => {
        if (
          location.href !== url ||
          window !== window.top ||
          document.querySelector(
            'input[type="password"], input[autocomplete="one-time-code"], iframe[src*="captcha" i], .g-recaptcha, .h-captcha, .cf-turnstile',
          )
        )
          return null;
        // Self-contained in the page. No unknown label, markup or link leaves
        // this scope, including when a linked programme shows its own points.
        const dom = {
          shown(element: Element | undefined): HTMLElement {
            if (
              !(element instanceof HTMLElement) ||
              !element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ||
              !element.getBoundingClientRect().width ||
              !element.getBoundingClientRect().height
            )
              throw new Error("unavailable");
            return element;
          },
          one(root: ParentNode, selector: string): HTMLElement {
            const nodes = root.querySelectorAll(selector);
            if (nodes.length !== 1) throw new Error("unavailable");
            return this.shown(nodes[0]);
          },
          text(node: HTMLElement, expected: string | RegExp): string {
            const value = node.innerText.trim();
            if (
              value.length > 64 ||
              (typeof expected === "string" ? value !== expected : !expected.test(value))
            )
              throw new Error("unavailable");
            return value;
          },
        };
        const summary = dom.one(document, ".pc-left > .total-point > .block-shadow");
        const list = dom.one(summary, ":scope > ul.list");
        if (list.children.length !== 2) return null;
        const common = dom.one(list, ":scope > li.ins-recruit-point");
        const limited = dom.one(list, ":scope > li:not(.ins-recruit-point)");
        const siteList = dom.one(document, ".site-list");
        const head = dom.one(siteList, ".list-head > .list-item");
        const headers = ["サイト名", "期間限定ポイント", "最短の有効期限", "合計ポイント", ""];
        if (head.children.length !== headers.length) return null;
        for (const [i, name] of headers.entries()) {
          const cell = dom.shown(head.children[i]);
          if (cell.tagName !== "DIV") return null;
          dom.text(cell, name);
        }
        const body = dom.one(siteList, "ul.list-body");
        if (body.children.length !== sites.length) return null;
        const numbers = /^[0-9][0-9,]*$/u;
        return {
          total: {
            label: dom.text(dom.one(summary, ".point-total .text"), "ポイント合計"),
            points: dom.text(dom.one(summary, ".point-total .pt-val-l"), numbers),
          },
          common: {
            label: dom.text(dom.one(common, ".list-left .list-point-type"), "リクルートポイント"),
            points: dom.text(dom.one(common, ".list-right .pt-val-s"), numbers),
            expiry: dom.text(dom.one(common, ".list-limit"), /^（\d{4}\/\d{2}\/\d{2}まで）$/u),
          },
          limited: {
            label: dom.text(
              dom.one(limited, ".list-left .list-point-type"),
              "期間限定ポイント合計",
            ),
            points: dom.text(dom.one(limited, ".list-right .pt-val-s"), numbers),
          },
          headers,
          sites: Array.from(body.children, (child) => {
            const row = dom.shown(child);
            if (!row.matches("li.list-item") || row.children.length !== headers.length)
              throw new Error("unavailable");
            const site = dom.one(row, ".site .logo img").getAttribute("alt");
            if (site === null || !sites.includes(site)) throw new Error("unavailable");
            return {
              site,
              points: dom.text(dom.one(row, ".limited-point .pt-val-s"), numbers),
              earliestExpiry: dom.text(
                dom.one(row, ".date-shortest"),
                /^(?:\d{4}\/\d{2}\/\d{2})?$/u,
              ),
              noPoint: row.classList.contains("no-point"),
            };
          }),
        };
      },
      { url: balanceUrl, sites: RECRUIT_LIMITED_SITES.map(({ label }): string => label) },
    );
    if (!candidate || page.url() !== balanceUrl) return null;
    // Reconcile both totals and require all five exact sites before releasing
    // any cells to the caller. A zero requires the provider's explicit marker.
    readRecruitPointBalances(candidate);
    return candidate;
  } catch {
    // A locator or navigation exception may include private values.
    return null;
  }
}
