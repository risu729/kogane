// The pending-link rule's decision (`pendingLinkVerdict`, ADR 0002's
// amendment of 2026-12-11): which pending-to-posted pair the purchase lane
// takes itself, and why it leaves every other pair to review. Synthetic
// events only.
import { expect, test } from "bun:test";
import { pendingLinkVerdict, type SameDayEvent } from "../src/card-purchase-pending-link.ts";
import { q } from "./helpers.ts";

const RETIRED_AT = "2026-06-10T00:05:00.000Z";
const LATER_PASS = "2026-06-10T01:00:00.000Z";

function event(overrides: Partial<SameDayEvent> & { eventId: string }): SameDayEvent {
  return {
    revision: 2,
    kind: "purchase",
    state: "captured",
    unknownReason: null,
    createdAt: RETIRED_AT,
    usageDate: "2026-05-03",
    amount: q("JPY", "1160"),
    roles: ["posted"],
    counterparties: ["架空店舗　本店"],
    ...overrides,
  };
}

const pending = event({
  eventId: "purchase_pending",
  state: "unknown",
  unknownReason: "provider_status_absent",
  roles: ["pending"],
  counterparties: ["架空店舗  本店"],
});
const posted = event({ eventId: "purchase_posted" });
const verdict = (events: SameDayEvent[] | null, completed: string | null = LATER_PASS) =>
  pendingLinkVerdict({
    pendingEventId: pending.eventId,
    postedEventId: posted.eventId,
    events,
    completedCycleStartedAt: completed,
  });

test("a retired pending event and its one posted twin are linked", () => {
  expect(verdict([pending, posted])).toEqual({ ok: true });
  // Other purchases that day change nothing.
  const other = event({ eventId: "purchase_other", amount: q("JPY", "700") });
  const refund = event({ eventId: "refund_same", kind: "refund" });
  expect(verdict([pending, posted, other, refund])).toEqual({ ok: true });
});

test("an authorized or reviewer-split pending event is not taken", () => {
  for (const changed of [
    { state: "authorized", unknownReason: null },
    { state: "unknown", unknownReason: "conflicting_evidence" },
    { roles: ["posted", "pending"] },
  ])
    expect(verdict([{ ...pending, ...changed }, posted])).toEqual({
      ok: false,
      reason: "pending_not_retired",
    });
  expect(verdict([posted])).toEqual({ ok: false, reason: "pending_not_retired" });
});

test("a posted event that is not a single captured row is not taken", () => {
  for (const changed of [
    { state: "unknown" },
    { roles: ["posted", "pending"] },
    { roles: ["pending"] },
  ])
    expect(verdict([pending, { ...posted, ...changed }])).toEqual({
      ok: false,
      reason: "posted_not_captured",
    });
});

test("another amount, day, kind or merchant, or a missing merchant, is not taken", () => {
  for (const changed of [
    { amount: q("JPY", "1161") },
    { amount: q("USD", "1160") },
    { usageDate: "2026-05-04" },
    { kind: "refund" },
    { counterparties: ["架空店舗 支店"] },
    { counterparties: [null] },
  ])
    expect(verdict([pending, { ...posted, ...changed }])).toEqual({
      ok: false,
      reason: "facts_differ",
    });
  expect(verdict([{ ...pending, counterparties: [null] }, posted])).toEqual({
    ok: false,
    reason: "facts_differ",
  });
});

test("SC03: a second event with the same facts on either side, of any state, is not unique", () => {
  const twins = [
    event({ eventId: "purchase_twin_posted" }),
    { ...pending, eventId: "purchase_twin_pending" },
    event({ eventId: "purchase_twin_authorized", state: "authorized", roles: ["pending"] }),
    // An earlier purchase already merged with its own pending row.
    event({
      eventId: "purchase_twin_merged",
      roles: ["posted", "pending"],
      counterparties: ["架空店舗 本店", null],
    }),
    // A posted purchase whose row left the display.
    event({
      eventId: "purchase_twin_retired",
      state: "unknown",
      unknownReason: "provider_status_absent",
    }),
  ];
  for (const twin of twins)
    expect(verdict([pending, posted, twin])).toEqual({ ok: false, reason: "not_unique" });
  // A day the read could not hold whole proves nothing.
  expect(verdict(null)).toEqual({ ok: false, reason: "not_unique" });
});

test("the pair waits until a recognition pass that started after the retirement has completed", () => {
  expect(verdict([pending, posted], null)).toEqual({
    ok: false,
    reason: "recognition_pass_pending",
  });
  expect(verdict([pending, posted], RETIRED_AT)).toEqual({
    ok: false,
    reason: "recognition_pass_pending",
  });
  expect(verdict([pending, posted], "2026-06-10T00:00:00.000Z")).toEqual({
    ok: false,
    reason: "recognition_pass_pending",
  });
});
