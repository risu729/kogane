// The shared schema is the contract. Its shape is pinned here and again in
// services/app/test/conformance.test.ts, so a change to what a
// server accepts or a client sends must be made in the schema and visible in
// both packages' tests; a one-sided edit fails.
import { describe, expect, test } from "bun:test";
import type { ApiMetadata } from "../../../packages/observation-shared/src/api-contract.ts";
import {
  validApiCapabilities,
  validApiResponse,
} from "../../../packages/observation-shared/src/api-validation.ts";
import {
  allowedQueryParameters,
  CENTRAL_STORE_CAPABILITIES,
  LIST_PATH_CAPABILITY,
  LIST_REQUEST_SCHEMA,
  listRequestSearch,
  LOCAL_STORE_CAPABILITIES,
  REWARD_REQUEST_SCHEMA,
  rewardQueryParameters,
  validIdentityReadMode,
  withBalancesV2,
  type ApiCapabilities,
} from "../../../packages/observation-shared/src/api-schema.ts";
import { capabilityState, clientFeatures, NO_FEATURES } from "../src/capabilities.ts";

describe("shared API schema", () => {
  test("the request schema and capability objects match their pinned contract", () => {
    expect(LIST_REQUEST_SCHEMA).toEqual({
      "/api/overview": { detail: "sharedQuery" },
      "/api/transactions": {
        source: "collectionFilters",
        account: "collectionFilters",
        from: "collectionFilters",
        to: "collectionFilters",
        q: "collectionFilters",
        offset: "paginationVersion:offset-v1",
        identityRead: "identityReadModes",
      },
      "/api/balances": {
        source: "collectionFilters",
        account: "collectionFilters",
        instrument: "collectionFilters",
        metric: "collectionFilters",
        view: "measureViews",
        offset: "paginationVersion:offset-v1",
        latestOffset: "paginationVersion:offset-v1",
        identityRead: "identityReadModes",
        detail: "sharedQuery",
      },
      "/api/positions": {
        source: "collectionFilters",
        account: "collectionFilters",
        offset: "paginationVersion:offset-v1",
        identityRead: "identityReadModes",
      },
      "/api/artifacts": { source: "collectionFilters", cursor: "paginationVersion:offset-v1" },
      "/api/filter-options": { kind: "collectionFilters", view: "measureViews" },
      "/api/v2/balances/latest": {
        source: "collectionFilters",
        account: "collectionFilters",
        instrument: "collectionFilters",
        metric: "collectionFilters",
        view: "measureViews",
        identityRead: "identityReadModes",
        cursor: "balancesV2",
        limit: "balancesV2",
        detail: "balancesV2",
      },
      "/api/v2/balances/history": {
        source: "collectionFilters",
        account: "collectionFilters",
        instrument: "collectionFilters",
        metric: "collectionFilters",
        view: "measureViews",
        identityRead: "identityReadModes",
        cursor: "balancesV2",
        limit: "balancesV2",
        detail: "balancesV2",
      },
      "/api/v2/balances/cash": {
        source: "collectionFilters",
        account: "collectionFilters",
        instrument: "collectionFilters",
        identityRead: "identityReadModes",
        cursor: "balancesV2",
        limit: "balancesV2",
      },
    });
    expect(LIST_PATH_CAPABILITY).toEqual({
      "/api/v2/balances/latest": "balancesV2",
      "/api/v2/balances/history": "balancesV2",
      "/api/v2/balances/cash": "balancesV2",
    });
    expect(REWARD_REQUEST_SCHEMA).toEqual({
      "/api/v2/rewards/holdings": ["program", "offset"],
      // U16: `cursor` and `limit` page a published reward snapshot; `offset`
      // stays for the request-time answer of a deployment without one.
      // ADR 0049, amendment of 2026-11-19: a deadline window and a summary.
      "/api/v2/rewards/expiry": [
        "program",
        "offset",
        "cursor",
        "limit",
        "from",
        "before",
        "detail",
      ],
      "/api/v2/rewards/simulations": ["cursor", "limit"],
      "/api/v2/rewards/offers/simulate": ["offer", "version", "quantity", "unit", "goal", "depth"],
    });
    // The whole route group is gated: with rewardsV2 off no parameter is
    // accepted, because the path itself is not served.
    expect(rewardQueryParameters("/api/v2/rewards/holdings", CENTRAL_STORE_CAPABILITIES)).toEqual(
      [],
    );
    expect(
      rewardQueryParameters("/api/v2/rewards/holdings", {
        ...CENTRAL_STORE_CAPABILITIES,
        rewardsV2: true,
      }),
    ).toEqual(["program", "offset"]);
    expect(LOCAL_STORE_CAPABILITIES).toEqual({
      contractVersion: "observation-api-v1",
      readOnly: true,
      rawEvidence: true,
      liveCollectors: false,
      measureViews: [],
      identityReadModes: [],
      paginationVersion: "none",
      balancesV2: false,
      balancesV2Pagination: "none",
      balancesV2ReadModel: "none",
      rewardsV2ReadModel: "none",
      collectionFilters: false,
      organizedDisplay: false,
      financialProducts: false,
      evidenceHistory: false,
      sharedQuery: false,
      rewardsV2: false,
      commands: false,
      cardSettlementReconciliation: false,
      cardOwnershipReview: false,
      cardPurchaseRecognition: false,
      reportedStateOnDate: false,
      reconstructedStateOnDate: false,
      reportArtifacts: false,
      pendingDecisions: false,
      changesSince: false,
      eventsV2: false,
      opsApi: false,
    });
    expect(CENTRAL_STORE_CAPABILITIES).toEqual({
      contractVersion: "observation-api-v1",
      readOnly: true,
      rawEvidence: true,
      liveCollectors: false,
      measureViews: ["balances", "summaries"],
      identityReadModes: ["latest", "as-recorded"],
      paginationVersion: "offset-v1",
      balancesV2: false,
      balancesV2Pagination: "none",
      balancesV2ReadModel: "none",
      rewardsV2ReadModel: "none",
      collectionFilters: true,
      organizedDisplay: true,
      financialProducts: true,
      evidenceHistory: true,
      sharedQuery: true,
      // rewardsV2, commands, eventsV2 and opsApi are default off here: each
      // deployment's own flag decides, and /api/meta reports what the
      // running Worker actually serves.
      rewardsV2: false,
      commands: false,
      cardSettlementReconciliation: false,
      cardOwnershipReview: false,
      cardPurchaseRecognition: false,
      reportedStateOnDate: false,
      reconstructedStateOnDate: false,
      reportArtifacts: false,
      pendingDecisions: false,
      changesSince: false,
      eventsV2: false,
      opsApi: false,
    });
  });

  test("servers derive accepted parameters from the same table the client sends from", () => {
    expect(allowedQueryParameters("/api/balances", CENTRAL_STORE_CAPABILITIES)).toEqual([
      "source",
      "account",
      "instrument",
      "metric",
      "view",
      "offset",
      "latestOffset",
      "identityRead",
      "detail",
    ]);
    expect(allowedQueryParameters("/api/artifacts", CENTRAL_STORE_CAPABILITIES)).toEqual([
      "source",
      "cursor",
    ]);
    // A read mode is sent only when advertised, and only an advertised one.
    const modes = new URLSearchParams("identityRead=as-recorded");
    expect(listRequestSearch("/api/positions", CENTRAL_STORE_CAPABILITIES, modes)).toBe(
      "?identityRead=as-recorded",
    );
    expect(
      listRequestSearch(
        "/api/positions",
        { ...CENTRAL_STORE_CAPABILITIES, identityReadModes: ["latest"] },
        modes,
      ),
    ).toBe("");
    expect(
      listRequestSearch(
        "/api/positions",
        CENTRAL_STORE_CAPABILITIES,
        new URLSearchParams("identityRead=snapshot"),
      ),
    ).toBe("");
    expect(listRequestSearch("/api/positions", LOCAL_STORE_CAPABILITIES, modes)).toBe("");
    expect(validIdentityReadMode("as-recorded", CENTRAL_STORE_CAPABILITIES)).toBe(true);
    expect(validIdentityReadMode("snapshot", CENTRAL_STORE_CAPABILITIES)).toBe(false);
    expect(validIdentityReadMode("latest", LOCAL_STORE_CAPABILITIES)).toBe(false);
    for (const path of Object.keys(LIST_REQUEST_SCHEMA))
      expect(allowedQueryParameters(path, LOCAL_STORE_CAPABILITIES)).toEqual([]);
    for (const path of ["/api/meta", "/api/artifacts/1", "/api/raw/a"])
      expect(allowedQueryParameters(path, CENTRAL_STORE_CAPABILITIES)).toEqual([]);
    // The overview's one parameter is its detail (ADR 0123), where the shared
    // service shapes the summary; the local store answers in full only.
    expect(allowedQueryParameters("/api/overview", CENTRAL_STORE_CAPABILITIES)).toEqual(["detail"]);
    expect(
      listRequestSearch(
        "/api/overview",
        CENTRAL_STORE_CAPABILITIES,
        new URLSearchParams("detail=full&page=2"),
      ),
    ).toBe("?detail=full");
    expect(
      listRequestSearch(
        "/api/overview",
        LOCAL_STORE_CAPABILITIES,
        new URLSearchParams("detail=full"),
      ),
    ).toBe("");
    const params = new URLSearchParams(
      "cursor=1&source=demo-bank&account=x&unexpected=1&view=balances&source=other",
    );
    expect(listRequestSearch("/api/artifacts", CENTRAL_STORE_CAPABILITIES, params)).toBe(
      "?source=demo-bank&cursor=1",
    );
    expect(listRequestSearch("/api/balances", CENTRAL_STORE_CAPABILITIES, params)).toBe(
      "?source=demo-bank&account=x&view=balances",
    );
    expect(listRequestSearch("/api/balances", LOCAL_STORE_CAPABILITIES, params)).toBe("");
    // The balance list's detail (ADR 0123, amendment 2026-11-20) is sent where
    // the shared service shapes its summary, never to the local store.
    expect(
      listRequestSearch(
        "/api/balances",
        CENTRAL_STORE_CAPABILITIES,
        new URLSearchParams("view=summaries&detail=full"),
      ),
    ).toBe("?view=summaries&detail=full");
    expect(
      listRequestSearch(
        "/api/balances",
        LOCAL_STORE_CAPABILITIES,
        new URLSearchParams("view=summaries&detail=full"),
      ),
    ).toBe("");
    const partial: ApiCapabilities = { ...CENTRAL_STORE_CAPABILITIES, measureViews: ["balances"] };
    expect(listRequestSearch("/api/balances", partial, new URLSearchParams("view=summaries"))).toBe(
      "",
    );
    expect(
      listRequestSearch("/api/filter-options", partial, new URLSearchParams("kind=balances&view=")),
    ).toBe("?kind=balances");
  });

  test("the metadata validator rejects capability objects outside the schema", () => {
    const metadata: ApiMetadata = {
      apiVersion: 1,
      source: { kind: "local-store", classification: "unknown" },
      capabilities: LOCAL_STORE_CAPABILITIES,
    };
    expect(validApiResponse("/api/meta", metadata)).toBe(true);
    expect(
      validApiResponse("/api/meta", { ...metadata, capabilities: CENTRAL_STORE_CAPABILITIES }),
    ).toBe(true);
    // The v2 balance routes are advertised only through the enabled variant.
    expect(withBalancesV2(CENTRAL_STORE_CAPABILITIES, true)).toMatchObject({
      balancesV2: true,
      balancesV2Pagination: "keyset-v2",
      balancesV2ReadModel: "core-d1",
      paginationVersion: "offset-v1",
    });
    // U11: which store answered is advertised, never guessed, and it is
    // `none` while the routes are off so the three fields cannot disagree.
    expect(withBalancesV2(CENTRAL_STORE_CAPABILITIES, true, "read-d1")).toMatchObject({
      balancesV2: true,
      balancesV2ReadModel: "read-d1",
    });
    expect(withBalancesV2(CENTRAL_STORE_CAPABILITIES, false, "read-d1")).toMatchObject({
      balancesV2: false,
      balancesV2Pagination: "none",
      balancesV2ReadModel: "none",
    });
    expect(
      validApiResponse("/api/meta", {
        ...metadata,
        capabilities: withBalancesV2(CENTRAL_STORE_CAPABILITIES, true),
      }),
    ).toBe(true);
    const legacy = { readOnly: true, rawEvidence: true, liveCollectors: false };
    expect(validApiResponse("/api/meta", { ...metadata, capabilities: legacy })).toBe(false);
    for (const broken of [
      { contractVersion: "observation-api-v2" },
      { measureViews: ["balances", "balances"] },
      { measureViews: ["totals"] },
      { identityReadModes: ["snapshot"] },
      { identityReadModes: ["latest", "latest"] },
      { paginationVersion: "keyset-v3" },
      { balancesV2: "yes" },
      { balancesV2Pagination: "keyset-v3" },
      { balancesV2ReadModel: "read-d2" },
      { rewardsV2ReadModel: "core-d1" },
      { collectionFilters: "yes" },
      { readOnly: false },
      { liveCollectors: true },
    ])
      expect(validApiCapabilities({ ...CENTRAL_STORE_CAPABILITIES, ...broken })).toBe(false);
    for (const kind of ["central-store", "archive-store", "x"])
      expect(
        validApiResponse("/api/meta", { ...metadata, source: { ...metadata.source, kind } }),
      ).toBe(true);
    for (const kind of ["", "Central Store", "-x", 1])
      expect(
        validApiResponse("/api/meta", { ...metadata, source: { ...metadata.source, kind } }),
      ).toBe(false);
  });
});

describe("client behaviour depends on capabilities, never on the connection name", () => {
  const metadata = (kind: string, capabilities: ApiCapabilities): ApiMetadata => ({
    apiVersion: 1,
    source: { kind, classification: "financial" },
    capabilities,
  });
  test("renaming the source kind leaves every feature and request unchanged", () => {
    for (const capabilities of [CENTRAL_STORE_CAPABILITIES, LOCAL_STORE_CAPABILITIES]) {
      const named = capabilityState(metadata("central-store", capabilities));
      const renamed = capabilityState(metadata("renamed-store", capabilities));
      const local = capabilityState(metadata("local-store", capabilities));
      expect(named.known && renamed.known && local.known).toBe(true);
      expect(clientFeatures(renamed.capabilities!)).toEqual(clientFeatures(named.capabilities!));
      expect(clientFeatures(local.capabilities!)).toEqual(clientFeatures(named.capabilities!));
      const params = new URLSearchParams("source=demo-bank&view=summaries");
      expect(listRequestSearch("/api/balances", renamed.capabilities!, params)).toBe(
        listRequestSearch("/api/balances", named.capabilities!, params),
      );
    }
  });
  test("different capabilities under the same name behave differently", () => {
    const central = clientFeatures(CENTRAL_STORE_CAPABILITIES);
    const local = clientFeatures(LOCAL_STORE_CAPABILITIES);
    expect(central).toEqual({
      serverFilters: true,
      serverPaging: true,
      identities: true,
      evidenceHistory: true,
      // Off until the store advertises the v2 balance routes.
      balanceReadModel: false,
      sharedQuery: true,
      // Off in the pinned contract; each deployment overlays its own flag.
      rewards: false,
      // The change lifecycle is a deployment flag, not a shared constant.
      commands: false,
      cardSettlementReconciliation: false,
      cardOwnershipReview: false,
      cardPurchaseRecognition: false,
      reportedStateOnDate: false,
      reconstructedStateOnDate: false,
      economicEvents: false,
      reportArtifacts: false,
      pendingDecisions: false,
      changesSince: false,
    });
    expect(clientFeatures(withBalancesV2(CENTRAL_STORE_CAPABILITIES, true)).balanceReadModel).toBe(
      true,
    );
    expect(clientFeatures({ ...CENTRAL_STORE_CAPABILITIES, rewardsV2: true }).rewards).toBe(true);
    expect(clientFeatures({ ...CENTRAL_STORE_CAPABILITIES, commands: true }).commands).toBe(true);
    expect(local).toEqual(NO_FEATURES);
    expect(
      clientFeatures({ ...CENTRAL_STORE_CAPABILITIES, identityReadModes: [] }).identities,
    ).toBe(false);
  });
  test("capabilities are unknown while metadata is loading and no feature is assumed", () => {
    expect(capabilityState(undefined)).toEqual({ known: false });
    expect(NO_FEATURES).toEqual({
      serverFilters: false,
      serverPaging: false,
      identities: false,
      evidenceHistory: false,
      balanceReadModel: false,
      sharedQuery: false,
      rewards: false,
      commands: false,
      cardSettlementReconciliation: false,
      cardOwnershipReview: false,
      cardPurchaseRecognition: false,
      reportedStateOnDate: false,
      reconstructedStateOnDate: false,
      economicEvents: false,
      reportArtifacts: false,
      pendingDecisions: false,
      changesSince: false,
    });
  });
});
