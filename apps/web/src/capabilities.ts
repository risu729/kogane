// What the UI does with the capabilities the API advertises. Pure: no React,
// no DOM, so unit tests can prove behaviour depends on capabilities alone.
//
// `source.kind` never appears here. It is a label (see app.tsx); renaming a
// connection must leave every feature decision below unchanged.
import type {
  ApiCapabilities,
  ApiMetadata,
} from "../../../packages/observation-shared/src/api-contract.ts";

/**
 * "Capabilities loading" and "capabilities known" are distinct states. While
 * unknown, dependent requests are not sent with guessed defaults; hooks stay
 * disabled and pages show their loading state.
 */
export type CapabilityState =
  | { readonly known: false; readonly capabilities?: undefined }
  | { readonly known: true; readonly capabilities: ApiCapabilities };

export function capabilityState(metadata: ApiMetadata | undefined): CapabilityState {
  return metadata === undefined
    ? { known: false }
    : { known: true, capabilities: metadata.capabilities };
}

export interface ClientFeatures {
  /** Server filters over all stored records replace client-side record controls. */
  readonly serverFilters: boolean;
  /** Lists are server pages; client-side sorting of a page window is misleading. */
  readonly serverPaging: boolean;
  /** Identity pages read the current mapping revision. */
  readonly identities: boolean;
  /** The sealed raw-run history route is available. */
  readonly evidenceHistory: boolean;
  /**
   * Latest balances and balance history are separate keyset-paged routes over
   * a fixed snapshot, with adoption states and reason codes.
   */
  readonly balanceReadModel: boolean;
  /** Summary figures come from the shared query service, not a page-local sum. */
  readonly sharedQuery: boolean;
  /** The reward programme pages are available. */
  readonly rewards: boolean;
  /** The change lifecycle is served, so confirmation screens may act. */
  readonly commands: boolean;
  /** Cross-source card settlement review is advertised by the server. */
  readonly cardSettlementReconciliation: boolean;
  readonly cardOwnershipReview: boolean;
  /** Recognised card purchases are explained through statement and bank debit. */
  readonly cardPurchaseRecognition: boolean;
  /** The reported state of every account on a chosen date is served. */
  readonly reportedStateOnDate: boolean;
  /** One account's balances reconstructed from adopted events beside the reported ones. */
  readonly reconstructedStateOnDate: boolean;
  /** The recorded economic events (transfers, trades) are listed. */
  readonly economicEvents: boolean;
  /** The stored fixed report artifacts are listed and re-displayed. */
  readonly reportArtifacts: boolean;
  /** What waits for the owner's decision is served (the ホーム page's 判断待ち). */
  readonly pendingDecisions: boolean;
  /** What was recorded since a time is served (the ホーム page's 最近の変化). */
  readonly changesSince: boolean;
}

/** Every feature is off until capabilities are known. */
export const NO_FEATURES: ClientFeatures = {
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
};

export function clientFeatures(capabilities: ApiCapabilities): ClientFeatures {
  return {
    serverFilters: capabilities.collectionFilters,
    serverPaging: capabilities.paginationVersion !== "none",
    identities: capabilities.identityReadModes.includes("latest"),
    evidenceHistory: capabilities.evidenceHistory,
    // Either store serves the same contract, so the UI feature follows the
    // routes and their paging, not which database answered (U11).
    balanceReadModel:
      capabilities.balancesV2 &&
      capabilities.balancesV2Pagination === "keyset-v2" &&
      capabilities.balancesV2ReadModel !== "none",
    sharedQuery: capabilities.sharedQuery,
    rewards: capabilities.rewardsV2,
    commands: capabilities.commands,
    cardSettlementReconciliation: capabilities.cardSettlementReconciliation === true,
    cardOwnershipReview: capabilities.cardOwnershipReview === true,
    cardPurchaseRecognition: capabilities.cardPurchaseRecognition === true,
    reportedStateOnDate: capabilities.reportedStateOnDate === true,
    reconstructedStateOnDate: capabilities.reconstructedStateOnDate === true,
    economicEvents: capabilities.eventsV2,
    reportArtifacts: capabilities.reportArtifacts === true,
    pendingDecisions: capabilities.pendingDecisions === true,
    changesSince: capabilities.changesSince === true,
  };
}
