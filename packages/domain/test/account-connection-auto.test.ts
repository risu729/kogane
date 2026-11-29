// Rule `account-connection-auto-v1` on synthetic reviews and rows: every
// producer, key and account id is invented.
import { describe, expect, test } from "bun:test";
import type { ConnectionReviewFact } from "../src/account-candidates.ts";
import {
  ACCOUNT_CONNECTION_AUTO_ACTOR,
  planConnectionDecisions,
  type ContainmentRow,
} from "../src/account-connection-auto.ts";

const review = (over: Partial<ConnectionReviewFact> = {}): ConnectionReviewFact => ({
  producerId: "collector-a",
  connectionKey: "key-1",
  revision: 1,
  status: "confirmed",
  evidenceEligible: true,
  label: "架空銀行（MoneyForward連携）",
  relatedSourceId: "bank-x",
  directProducerId: "collector-x",
  directSourceAccountIds: ["sa-x"],
  artifactIds: [1, 2],
  ...over,
});

const row = (over: Partial<ContainmentRow>): ContainmentRow => ({
  id: "rel-1",
  fromRef: "connection:collector-a/key-1",
  toRef: "source_account:sa-x",
  status: "accepted",
  createdAt: "2099-01-01T00:00:00.000Z",
  actorId: ACCOUNT_CONNECTION_AUTO_ACTOR,
  ...over,
});

const later = (over: Partial<ContainmentRow>): ContainmentRow =>
  row({ id: "rel-2", createdAt: "2099-01-02T00:00:00.000Z", actorId: "operator:x", ...over });

describe("account-connection-auto-v1", () => {
  test("accepts a pinned account nobody decided about, once per identity value", () => {
    const result = planConnectionDecisions([review(), review({ producerId: "collector-b" })], []);
    expect(result.accept).toEqual([
      {
        fromRef: "connection:collector-a/key-1",
        producerId: "collector-a",
        connectionKey: "key-1",
        toRef: "source_account:sa-x",
        directSourceAccountId: "sa-x",
        rows: 0,
        newestOnDirect: null,
        evidenceRefs: [
          "account-connection-review:collector-a/key-1@1",
          "fetch_artifact:1",
          "fetch_artifact:2",
        ],
        reviewRevision: 1,
      },
    ]);
    expect(result.withdraw).toEqual([]);
  });

  test("never accepts when anyone decided about the account, under any connection", () => {
    for (const status of ["accepted", "rejected", "released"] as const)
      expect(
        planConnectionDecisions(
          [review()],
          [row({ fromRef: "connection:collector-z/other", status, actorId: "operator:x" })],
        ).accept,
      ).toEqual([]);
  });

  test("a proposal is not a decision", () => {
    const proposal = row({ status: "proposed", actorId: "agent:x" });
    expect(
      planConnectionDecisions([review()], [proposal]).accept.map((d) => [d.toRef, d.rows]),
    ).toEqual([["source_account:sa-x", 1]]);
    // A proposal after the rule's acceptance does not keep a stale acceptance.
    expect(
      planConnectionDecisions(
        [review({ status: "unresolved", directSourceAccountIds: [] })],
        [row({}), later({ status: "proposed", actorId: "agent:x" })],
      ).withdraw.map((d) => [d.toRef, d.rows, d.newestOnDirect]),
    ).toEqual([["source_account:sa-x", 2, "2099-01-01T00:00:00.000Z"]]);
  });

  test("holds: ineligible evidence, unresolved, and an account two identity values pin", () => {
    expect(planConnectionDecisions([review({ evidenceEligible: false })], []).accept).toEqual([]);
    expect(planConnectionDecisions([review({ status: "unresolved" })], []).accept).toEqual([]);
    expect(
      planConnectionDecisions([review(), review({ connectionKey: "key-2" })], []).accept,
    ).toEqual([]);
  });

  test("withdraws only its own acceptance that no current review of the value pins", () => {
    const own = row({});
    const gone = review({ status: "unresolved", directSourceAccountIds: [] });
    expect(planConnectionDecisions([gone], [own]).withdraw).toMatchObject([
      { fromRef: own.fromRef, toRef: own.toRef, rows: 1, newestOnDirect: own.createdAt },
    ]);
    expect(
      planConnectionDecisions([review({ directSourceAccountIds: ["sa-y"] })], [own]).withdraw,
    ).toHaveLength(1);
    // Still pinned, evidence gone from the views, a connection the run did
    // not list, or a person's acceptance: kept.
    expect(planConnectionDecisions([review()], [own]).withdraw).toEqual([]);
    expect(
      planConnectionDecisions([review({ status: "unresolved", evidenceEligible: false })], [own])
        .withdraw,
    ).toEqual([]);
    expect(planConnectionDecisions([], [own]).withdraw).toEqual([]);
    expect(planConnectionDecisions([gone], [row({ actorId: "operator:x" })]).withdraw).toEqual([]);
    // Another producer's review of the same identity value still pins it.
    expect(
      planConnectionDecisions([gone, review({ producerId: "collector-b" })], [own]).withdraw,
    ).toEqual([]);
    // A later decision by anyone stops the rule.
    expect(planConnectionDecisions([gone], [own, later({ status: "rejected" })]).withdraw).toEqual(
      [],
    );
  });
});
