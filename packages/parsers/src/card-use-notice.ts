// The seventh observation kind: "the card issuer mailed that this card was
// used" (ADR 0159), stored in `card_use_notice_observations` (migration 0181),
// append-only like every observation table. It is not a transaction: the card's
// statement lists the same use days later, and only that row is counted. No
// balance, purchase, settlement, identity or release-comparison path reads it.
//
// Declared here, not in `types.ts`, for the reason `scheduled-payment.ts`
// gives: every parser's code digest covers `types.ts`.
import type { CardUseNotice, CardUseNoticeIssuer } from "../../domain/src/card-use-notice.ts";
import type { Observation } from "./types.ts";

export interface CardUseNoticeObservation extends CardUseNotice {
  kind: "card_use_notice";
  /** SHA-256 of the original mail, which Fumi keeps: two rows with one ref are one mail. */
  mailRef: string;
  /** The CORE source whose statement lists the same use later. */
  issuerSourceId: CardUseNoticeIssuer;
  /** The address the mail was delivered to: the same notice at two addresses is one use. */
  deliveredTo: string;
  /** When Fumi received the mail, UTC instant. */
  observedAt: string;
  rawLocator: string;
}

/** The parser contract's `observations` array carrying the notice of one mail. */
export function cardUseNoticeAsObservations(row: CardUseNoticeObservation): Observation[] {
  return [row] as unknown as Observation[];
}
