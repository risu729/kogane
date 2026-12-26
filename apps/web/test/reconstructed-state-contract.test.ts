// The wire contract of `GET /api/v2/reconstructed-state` against answers the
// service itself produces (packages/application/test/reconstructed-state-world.ts):
// every world's answer passes, and an answer that carries an adjustment, a
// total or a net worth, an unknown code, or a computed figure without its
// reasons is refused rather than displayed. The contract's restated code lists
// are pinned to the query's own, and the page has words for every code.
import { describe, expect, test } from "bun:test";
import {
  LATE_UNAVAILABLE_REASONS,
  RECONSTRUCTION_ACCOUNTS_MAX,
  RECONSTRUCTED_STATE_BASES,
  RECONSTRUCTED_STATE_QUERY_SCHEMA,
  RECONSTRUCTED_STATE_REASONS,
  RECONSTRUCTED_STATE_STATUS_REASONS,
  RECONSTRUCTED_STATE_STATUSES,
} from "../../../packages/application/src/query/reconstructed-state.ts";
import { LISTED_ROWS_REASONS } from "../../../packages/domain/src/listed-rows.ts";
import { RECONSTRUCTED_STATE_REFUSAL_CODES } from "../../../packages/application/src/query/reconstructed-state-read.ts";
import {
  reconstructedStateOutcome,
  reconstructedStateWorlds,
  WORLD_BANK,
  WORLD_BROKER,
  WORLD_CARD,
  WORLD_EMPTY_LOG,
  WORLD_FROM,
  WORLD_NO_GUARD,
  WORLD_PRE_LOG,
  WORLD_SCOPE_BANK,
  WORLD_SCOPE_SAVINGS,
  WORLD_TO,
} from "../../../packages/application/test/reconstructed-state-world.ts";
import { CENTRAL_STORE_CAPABILITIES } from "../../../packages/observation-shared/src/api-schema.ts";
import {
  validApiCapabilities,
  validApiResponse,
} from "../../../packages/observation-shared/src/api-validation.ts";
import {
  RECONSTRUCTED_STATE_LATE_UNAVAILABLE,
  RECONSTRUCTED_STATE_STATUS_GROUPS,
  RECONSTRUCTED_STATE_WIRE_ACCOUNTS_MAX,
  RECONSTRUCTED_STATE_WIRE_BASES,
  RECONSTRUCTED_STATE_QUERY_SCHEMA as WIRE_SCHEMA,
  RECONSTRUCTED_STATE_WIRE_REASONS,
  RECONSTRUCTED_STATE_WIRE_STATUSES,
  statusOfReasons,
  validReconstructedState,
} from "../../../packages/observation-shared/src/reconstructed-state-contract.ts";
import { clientFeatures } from "../src/capabilities.ts";
import {
  LISTED_ROWS_REASON_LABELS,
  RECONSTRUCTION_REASON_LABELS,
  RECONSTRUCTION_REFUSAL_MESSAGES,
} from "../src/pages/ReconstructedState.tsx";
import { formProblem } from "../src/reconstruction-form.ts";
import { reconstructedStateSearch } from "../src/reconstructed-state-api.ts";
import { matchRoute } from "../src/router.tsx";

const PATH = "/api/v2/reconstructed-state";
const NOW = "2026-04-30T00:00:00.000Z";

// Every answer only reads its world. Building the worlds takes most of a test's
// time, so they are built once and not for each answer.
const worlds = reconstructedStateWorlds();

async function answer(...accounts: string[]) {
  return answerOn("cash", ...accounts);
}
async function answerOn(basis: string, ...accounts: string[]) {
  const search = new URLSearchParams({ basis });
  for (const account of accounts) search.append("account", account);
  search.set("from", WORLD_FROM);
  search.set("to", WORLD_TO);
  const outcome = await reconstructedStateOutcome(worlds, search, NOW);
  if (!outcome.ok) throw new Error(outcome.refusal);
  return outcome.body;
}

describe("reconstructed state HTTP contract", () => {
  test("every world's answer is valid", async () => {
    for (const account of [WORLD_BANK, WORLD_CARD, WORLD_PRE_LOG, WORLD_EMPTY_LOG, WORLD_NO_GUARD])
      expect([account, validApiResponse(PATH, await answer(account))]).toEqual([account, true]);
    for (const scope of [
      [WORLD_SCOPE_BANK, WORLD_SCOPE_SAVINGS],
      [WORLD_BANK, WORLD_CARD],
    ])
      expect([scope, validApiResponse(PATH, await answer(...scope))]).toEqual([scope, true]);
  });

  test("an answer has one basis throughout, and a holdings answer leaves none out", async () => {
    expect([...RECONSTRUCTED_STATE_WIRE_BASES]).toEqual([...RECONSTRUCTED_STATE_BASES]);
    const holdings = await answerOn("trade-date", WORLD_BROKER);
    const cash = await answer(WORLD_BROKER);
    expect(validApiResponse(PATH, holdings)).toBe(true);
    expect(validApiResponse(PATH, cash)).toBe(true);
    expect(cash.reported!.positionsNotFolded).toBeGreaterThan(0);
    const mutate = (body: object, change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReconstructedState(copy);
    };
    for (const change of [
      (copy: Record<string, any>) => (copy["basis"] = "cash"),
      (copy: Record<string, any>) => (copy["basis"] = "settlement-date"),
      (copy: Record<string, any>) => (copy["reconstruction"]["basis"] = "cash"),
      (copy: Record<string, any>) => (copy["manifest"]["basis"] = "cash"),
      (copy: Record<string, any>) => (copy["reported"]["positionsNotFolded"] = 1),
      (copy: Record<string, any>) => delete copy["manifest"]["instrumentUnits"],
      (copy: Record<string, any>) => delete copy["manifest"]["tradeDateLeads"],
      // One identifier is one instrument, and a holding is not a balance.
      (copy: Record<string, any>) =>
        copy["manifest"]["instrumentUnits"].push(copy["manifest"]["instrumentUnits"][0]),
      (copy: Record<string, any>) => (copy["reconstruction"]["cells"][0]["measure"] = "balance"),
      // What was left out is counted exactly when it is named.
      (copy: Record<string, any>) => (copy["reported"]["balancesNotFolded"] = 1),
      (copy: Record<string, any>) => copy["reasons"].push("positions_not_folded"),
    ])
      expect(mutate(holdings, change)).toBe(false);
    // A cash answer restates no trade.
    expect(mutate(cash, (copy) => copy["manifest"]["instrumentUnits"].push(["a", "b"]))).toBe(
      false,
    );
  });

  test("a scope is named once, sorted, the same in the answer, the fold and the manifest", async () => {
    const body = await answer(WORLD_SCOPE_SAVINGS, WORLD_SCOPE_BANK);
    expect(body.accounts).toEqual([WORLD_SCOPE_BANK, WORLD_SCOPE_SAVINGS]);
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReconstructedState(copy);
    };
    expect(mutate(() => {})).toBe(true);
    expect(mutate((copy) => copy["accounts"].reverse())).toBe(false);
    expect(mutate((copy) => (copy["accounts"] = [WORLD_SCOPE_BANK, WORLD_SCOPE_BANK]))).toBe(false);
    expect(mutate((copy) => (copy["accounts"] = []))).toBe(false);
    expect(mutate((copy) => (copy["accounts"] = WORLD_SCOPE_BANK))).toBe(false);
    expect(mutate((copy) => (copy["account"] = WORLD_SCOPE_BANK))).toBe(false);
    // The answer, the fold and the manifest name the same accounts.
    expect(mutate((copy) => copy["accounts"].pop())).toBe(false);
    expect(mutate((copy) => copy["manifest"]["accounts"].pop())).toBe(false);
    expect(mutate((copy) => copy["reconstruction"]["accounts"].pop())).toBe(false);
    expect(RECONSTRUCTED_STATE_WIRE_ACCOUNTS_MAX).toBe(RECONSTRUCTION_ACCOUNTS_MAX);
  });

  test("the manifest pins each account's mapped sources, sorted, within the scope", async () => {
    const body = await answer(WORLD_BANK, WORLD_CARD);
    const pairs = body.manifest!.accountSources;
    expect(pairs.map((pair) => pair[0])).toEqual(expect.arrayContaining([WORLD_BANK, WORLD_CARD]));
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReconstructedState(copy);
    };
    expect(mutate(() => {})).toBe(true);
    expect(mutate((copy) => delete copy["manifest"]["accountSources"])).toBe(false);
    expect(mutate((copy) => copy["manifest"]["accountSources"].reverse())).toBe(false);
    expect(
      mutate((copy) => copy["manifest"]["accountSources"].push([...pairs[pairs.length - 1]!])),
    ).toBe(false);
    expect(mutate((copy) => copy["manifest"]["accountSources"].push(["zz-other", "x"]))).toBe(
      false,
    );
    expect(mutate((copy) => (copy["manifest"]["accountSources"][0] = [WORLD_BANK]))).toBe(false);
    // An account mapped to no source is listed by no reported container.
    expect(
      mutate(
        (copy) =>
          (copy["manifest"]["accountSources"] = pairs.filter((pair) => pair[0] !== WORLD_BANK)),
      ),
    ).toBe(false);
  });

  test("a figure, a code or a shape the contract does not name is refused", async () => {
    const body = await answer(WORLD_BANK);
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReconstructedState(copy);
    };
    expect(mutate(() => {})).toBe(true);
    const cell = (copy: Record<string, any>) => copy["reconstruction"]["cells"][0];
    // No adjustment absorbs a difference; no total or net worth is added.
    expect(mutate((copy) => (cell(copy)["explanation"]["adjustment"] = "500"))).toBe(false);
    expect(mutate((copy) => (cell(copy)["adjusted"] = cell(copy)["reconstructed"]))).toBe(false);
    expect(mutate((copy) => (copy["total"] = "9000"))).toBe(false);
    expect(mutate((copy) => (copy["reconstruction"]["netWorth"] = "9000"))).toBe(false);
    // Closed codes.
    expect(mutate((copy) => (copy["status"] = "ok"))).toBe(false);
    expect(mutate((copy) => copy["reasons"].push("looks_fine"))).toBe(false);
    expect(mutate((copy) => (cell(copy)["explanation"]["status"] = "adjusted"))).toBe(false);
    expect(mutate((copy) => cell(copy)["gaps"].push("unknown_gap"))).toBe(false);
    expect(mutate((copy) => (copy["cutStanding"] = "maybe"))).toBe(false);
    // A computed answer says why it is not complete, and a complete one has no reason.
    expect(mutate((copy) => (copy["reasons"] = []))).toBe(false);
    expect(mutate((copy) => (copy["status"] = "complete"))).toBe(false);
    // The difference is a quantity, never a bare number.
    expect(mutate((copy) => (cell(copy)["explanation"]["remainder"] = -500))).toBe(false);
    expect(mutate((copy) => delete copy["manifest"])).toBe(false);
    expect(mutate((copy) => (copy["late"] = null))).toBe(false);
  });

  test("an explanation's status is tied to its figures, and the status to its reasons", async () => {
    const body = await answer(WORLD_BANK);
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      const copy = structuredClone(body) as Record<string, any>;
      change(copy);
      return validReconstructedState(copy);
    };
    const cell = (copy: Record<string, any>) => copy["reconstruction"]["cells"][0];
    /** The cell as the fold gives it once coverage is declared: complete, no gap. */
    const compared = (copy: Record<string, any>, status: string) => {
      copy["status"] = "complete";
      copy["reasons"] = [];
      cell(copy)["gaps"] = [];
      cell(copy)["partition"] = "complete";
      cell(copy)["explanation"]["status"] = status;
      cell(copy)["explanation"]["reasonCode"] = null;
    };
    // The bank cell's remainder is −500: unexplained, never matched.
    expect(mutate((copy) => compared(copy, "difference_unexplained"))).toBe(true);
    expect(mutate((copy) => compared(copy, "reconciled"))).toBe(false);
    expect(mutate((copy) => compared(copy, "consistent_with_boundary_exclusion"))).toBe(false);
    const zero = (copy: Record<string, any>) =>
      (cell(copy)["explanation"]["remainder"]["value"]["value"] = { coefficient: "0", scale: 0 });
    expect(
      mutate((copy) => {
        compared(copy, "reconciled");
        zero(copy);
      }),
    ).toBe(true);
    expect(
      mutate((copy) => {
        compared(copy, "difference_unexplained");
        zero(copy);
      }),
    ).toBe(false);
    // An unexplained difference has no gap, a complete cell, no reason and the reported end.
    expect(
      mutate((copy) => {
        compared(copy, "difference_unexplained");
        cell(copy)["gaps"] = ["history_gap"];
      }),
    ).toBe(false);
    expect(
      mutate((copy) => {
        compared(copy, "difference_unexplained");
        cell(copy)["partition"] = "partial-verified-scope";
      }),
    ).toBe(false);
    expect(
      mutate((copy) => {
        compared(copy, "difference_unexplained");
        cell(copy)["explanation"]["reasonCode"] = "reconstruction_incomplete";
      }),
    ).toBe(false);
    expect(
      mutate((copy) => {
        compared(copy, "difference_unexplained");
        cell(copy)["explanation"]["reported"] = null;
      }),
    ).toBe(false);
    // A status that does not compare names its reason.
    expect(mutate((copy) => (cell(copy)["explanation"]["reasonCode"] = null))).toBe(false);
    // ... from its own list.
    expect(
      mutate((copy) => (cell(copy)["explanation"]["reasonCode"] = "no_reported_container")),
    ).toBe(false);
    expect(
      mutate((copy) => {
        cell(copy)["explanation"]["status"] = "unavailable";
        cell(copy)["explanation"]["reasonCode"] = null;
      }),
    ).toBe(false);
    // The status is the group of the first reason, the reasons in the query's order.
    expect(mutate((copy) => (copy["status"] = "needs_review"))).toBe(false);
    expect(mutate((copy) => (copy["reasons"] = [...copy["reasons"]].reverse()))).toBe(false);
    expect(
      mutate((copy) => {
        copy["status"] = "unavailable";
        copy["reasons"] = ["economic_guard_missing", ...copy["reasons"]];
      }),
    ).toBe(false);
  });

  test("the status groups are the query's precedence", async () => {
    expect(statusOfReasons([])).toBe("complete");
    expect(statusOfReasons(["family_not_evented"])).toBe("incomplete");
    expect(statusOfReasons(["writer_unsupported", "family_not_evented"])).toBe("needs_review");
    expect(statusOfReasons(["family_not_evented", "writer_unsupported"])).toBeNull();
    const groups = Object.values(RECONSTRUCTED_STATE_STATUS_GROUPS).flat() as string[];
    expect(groups).toEqual([...RECONSTRUCTED_STATE_REASONS].slice(0, groups.length) as string[]);
    expect(Object.keys(RECONSTRUCTED_STATE_STATUS_GROUPS)).toEqual(
      [...RECONSTRUCTED_STATE_STATUSES].slice(0, 3),
    );
    for (const [status, group] of Object.entries(RECONSTRUCTED_STATE_STATUS_GROUPS))
      expect([status, [...group]]).toEqual([
        status,
        [
          ...RECONSTRUCTED_STATE_STATUS_REASONS[
            status as keyof typeof RECONSTRUCTED_STATE_STATUS_GROUPS
          ],
        ],
      ]);
  });

  test("an answer without a reconstruction must be the missing guard, with nothing else", async () => {
    const body = await answer(WORLD_NO_GUARD);
    expect(validReconstructedState(body)).toBe(true);
    expect(validReconstructedState({ ...body, reasons: ["no_reported_container"] })).toBe(false);
    expect(validReconstructedState({ ...body, status: "incomplete" })).toBe(false);
    const bank = await answer(WORLD_BANK);
    expect(validReconstructedState({ ...bank, reconstruction: null })).toBe(false);
  });

  test("a change split by the bank's list adds up, and there is one per balance", async () => {
    const body = await answer(WORLD_BANK);
    expect(body.listedRows![0]!.split!.rows).toHaveLength(2);
    const mutate = (change: (copy: Record<string, any>) => void): boolean => {
      // As the wire has it: structuredClone would keep one quantity shared by two places.
      const copy = JSON.parse(JSON.stringify(body)) as Record<string, any>;
      change(copy);
      return validReconstructedState(copy);
    };
    const coefficient = (quantity: Record<string, any>, text: string) =>
      (quantity["value"]["value"]["coefficient"] = text);
    expect(mutate(() => undefined)).toBe(true);
    for (const change of [
      (copy: Record<string, any>) => delete copy["listedRows"],
      (copy: Record<string, any>) => (copy["listedRows"] = null),
      (copy: Record<string, any>) => (copy["listedRows"] = []),
      (copy: Record<string, any>) => copy["listedRows"].push(copy["listedRows"][0]),
      (copy: Record<string, any>) => (copy["listedRows"][0]["accountId"] = WORLD_CARD),
      (copy: Record<string, any>) => (copy["listedRows"][0]["reason"] = "row_gone"),
      (copy: Record<string, any>) => (copy["listedRows"][0]["split"] = null),
      (copy: Record<string, any>) => (copy["listedRows"][0]["start"] = null),
      (copy: Record<string, any>) => (copy["listedRows"][0]["split"]["recorded"]["count"] = 2),
      // A row moved to the other side, dropped, or a total that is not its rows'.
      (copy: Record<string, any>) => (copy["listedRows"][0]["split"]["rows"][0]["events"] = ["x"]),
      (copy: Record<string, any>) => copy["listedRows"][0]["split"]["rows"].pop(),
      (copy: Record<string, any>) =>
        coefficient(copy["listedRows"][0]["split"]["unrecorded"]["total"], "-501"),
      (copy: Record<string, any>) => coefficient(copy["listedRows"][0]["split"]["change"], "-1501"),
      (copy: Record<string, any>) => coefficient(copy["listedRows"][0]["split"]["remainder"], "1"),
      // A balance the fold's own snapshot states otherwise, the figures adjusted to it.
      (copy: Record<string, any>) => {
        const [entry] = copy["listedRows"];
        coefficient(entry["start"]["amount"], "20000");
        coefficient(entry["split"]["change"], "-11500");
        coefficient(entry["split"]["remainder"], "-10000");
      },
      (copy: Record<string, any>) => (copy["manifest"]["listedRows"] = []),
      (copy: Record<string, any>) =>
        copy["manifest"]["listedRows"].push([WORLD_CARD, "JPY", [1], [2]]),
      (copy: Record<string, any>) => delete copy["manifest"]["listedRows"],
      (copy: Record<string, any>) => delete copy["manifest"]["listedRowsRelease"],
    ])
      expect(mutate(change)).toBe(false);
    expect(
      mutate((copy) => {
        copy["listedRows"][0]["split"] = null;
        copy["listedRows"][0]["reason"] = "unheard_of";
      }),
    ).toBe(false);
    // A balance said to be missing beside the balance itself.
    expect(
      mutate((copy) => {
        copy["listedRows"][0]["split"] = null;
        copy["listedRows"][0]["reason"] = "start_balance_missing";
      }),
    ).toBe(false);
    // A long description is the bank's own text.
    expect(
      mutate((copy) => {
        copy["listedRows"][0]["split"]["rows"][0]["description"] = "x".repeat(5_000);
      }),
    ).toBe(true);
    expect(
      mutate((copy) => {
        copy["listedRows"][0]["split"] = null;
        copy["listedRows"][0]["reason"] = "row_gone";
      }),
    ).toBe(true);
  });

  test("the contract's code lists are the query's own, and the page has words for each", () => {
    expect(WIRE_SCHEMA).toBe(RECONSTRUCTED_STATE_QUERY_SCHEMA);
    expect([...RECONSTRUCTED_STATE_WIRE_STATUSES]).toEqual([...RECONSTRUCTED_STATE_STATUSES]);
    expect([...RECONSTRUCTED_STATE_WIRE_REASONS] as string[]).toEqual([
      ...RECONSTRUCTED_STATE_REASONS,
    ]);
    expect([...RECONSTRUCTED_STATE_LATE_UNAVAILABLE]).toEqual([...LATE_UNAVAILABLE_REASONS]);
    for (const code of RECONSTRUCTED_STATE_REASONS)
      expect([code, Object.hasOwn(RECONSTRUCTION_REASON_LABELS, code)]).toEqual([code, true]);
    expect(Object.keys(LISTED_ROWS_REASON_LABELS).sort()).toEqual([...LISTED_ROWS_REASONS].sort());
    expect(Object.keys(RECONSTRUCTION_REFUSAL_MESSAGES).sort()).toEqual(
      [...RECONSTRUCTED_STATE_REFUSAL_CODES].sort(),
    );
  });

  test("the capability, the feature, the route and the query string", () => {
    expect(
      validApiCapabilities({ ...CENTRAL_STORE_CAPABILITIES, reconstructedStateOnDate: true }),
    ).toBe(true);
    expect(clientFeatures(CENTRAL_STORE_CAPABILITIES).reconstructedStateOnDate).toBe(false);
    expect(
      clientFeatures({ ...CENTRAL_STORE_CAPABILITIES, reconstructedStateOnDate: true })
        .reconstructedStateOnDate,
    ).toBe(true);
    expect(matchRoute("/reconstruction")).toEqual({ name: "reconstructedState" });
    expect(matchRoute("/reconstruction/acct")).toEqual({
      name: "notFound",
      path: "/reconstruction/acct",
    });
    const base = { accounts: [WORLD_BANK], from: WORLD_FROM, to: WORLD_TO, basis: "cash" as const };
    expect(reconstructedStateSearch({ ...base, cut: { kind: "latest" } }).toString()).toBe(
      `account=${WORLD_BANK}&from=${WORLD_FROM}&to=${WORLD_TO}&basis=cash`,
    );
    expect(
      reconstructedStateSearch({
        ...base,
        accounts: [WORLD_CARD, WORLD_BANK],
        basis: "trade-date",
        cut: { kind: "latest" },
      }).toString(),
    ).toBe(
      `account=${WORLD_CARD}&account=${WORLD_BANK}&from=${WORLD_FROM}&to=${WORLD_TO}&basis=trade-date`,
    );
    expect(
      reconstructedStateSearch({
        ...base,
        cut: { kind: "sequence", coreEpoch: "core-epoch-1", commitSeq: "2" },
      }).get("commitSeq"),
    ).toBe("2");
    expect(
      reconstructedStateSearch({
        ...base,
        cut: { kind: "instant", coreEpoch: "core-epoch-1", instant: NOW },
      }).get("instant"),
    ).toBe(NOW);
  });

  test("the form refuses a date that is not a calendar day, as the route does", () => {
    const today = "2026-04-30";
    const draft = { accounts: ["acct"], basis: "cash", cut: { kind: "latest" } } as const;
    const problem = (from: string, to: string) =>
      formProblem({ ...draft, accounts: [...draft.accounts], from, to }, today);
    expect(problem("2026-03-01", "2026-03-31")).toBeNull();
    expect(problem("2024-02-29", "2024-03-01")).toBeNull();
    const impossible: [string, string][] = [
      ["2026-02-30", "2026-03-10"],
      ["2026-02-01", "2026-02-29"],
      ["2026-01-32", "2026-02-10"],
      ["2026-00-10", "2026-02-10"],
      ["2026-03-01", "2026-04-31"],
      ["2026-03-01", "2026-13-01"],
    ];
    for (const [from, to] of impossible)
      expect(problem(from, to)).toBe("日付を 2026-03-31 のように指定してください。");
  });
});
