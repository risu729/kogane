// The sixth observation kind: what an aggregator says about one of its links
// to a financial institution (ADR 0132). MoneyForward ME's accounts index
// shows, per linked institution, its update state (正常, 設定エラー, ...) and
// when MoneyForward last fetched from it. It is stored in
// `aggregator_link_status_observations` (migration 0113), append-only like
// every observation table. It is neither a transaction nor a balance: no
// balance, purchase, settlement, identity or release-comparison path reads it.
//
// Declared here, not in `types.ts`, for the reason `scheduled-payment.ts`
// gives: every parser's code digest covers `types.ts`. Only
// `moneyforward-link-status` imports this module, and the processor, which
// persists the kind.
import type { Observation } from "./types.ts";

/** Closed: the link's state as the aggregator shows it. */
export const AGGREGATOR_LINK_STATES = ["ok", "error", "unrecognized"] as const;
export type AggregatorLinkState = (typeof AGGREGATOR_LINK_STATES)[number];

/**
 * Closed: why a link is in `error`. Never provider text; the page keeps it.
 *   setting_error_access_expired  設定エラー, "アクセス許可が失効したため連携を再設定…"
 *   setting_error_other           設定エラー with any other sentence
 *   error_other                   an error title other than 設定エラー
 */
export const AGGREGATOR_LINK_REASONS = [
  "setting_error_access_expired",
  "setting_error_other",
  "error_other",
] as const;
export type AggregatorLinkReason = (typeof AGGREGATOR_LINK_REASONS)[number];

/** "The aggregator says: this link is in this state, last fetched then." */
export interface AggregatorLinkStatusObservation {
  kind: "aggregator_link_status";
  /**
   * 1-based position of the link's account id among the page's sorted
   * distinct detail-link ids (`moneyForwardIndexAccountIds`). It names an
   * account only together with the same fetch run's `account-detail-NN.html`
   * (ADR 0132); it is never compared across runs.
   */
  ordinal: number;
  linkState: AggregatorLinkState;
  /** Set exactly when `linkState` is `error`. */
  reason: AggregatorLinkReason | null;
  /**
   * When the aggregator last fetched from the institution, UTC ISO instant,
   * or null when the page's last-fetch line does not read as a minute.
   */
  providerLastFetchedAt: string | null;
  /** When the failing update happened, as the error says, UTC ISO instant. */
  providerFailedAt: string | null;
  observedAt: string;
  rawLocator: string;
}

/**
 * The parser contract's `observations` array carrying link statuses. The
 * processor persists them by `kind` (`services/processor/src/worker.ts`
 * `fields`); nothing else reads a parse result.
 */
export function linkStatusesAsObservations(
  rows: readonly AggregatorLinkStatusObservation[],
): Observation[] {
  return [...rows] as unknown as Observation[];
}
