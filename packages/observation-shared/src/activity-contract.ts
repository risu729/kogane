// The wire shape of `GET /api/v2/activity` narrowed by a filter (ADR 0081,
// amendments of 2026-11-20 and 2026-12-24), checked by the browser before the
// 振替・売買の記録 page renders it. The page always asks for one event kind, so
// the unfiltered list, paged by offset, is not an answer it accepts.
import {
  ECONOMIC_EVENT_KINDS,
  EVENT_STATE_FAMILIES,
  LEG_ROLES,
  RECOGNITION_BASES,
  validSourceFactRef,
  type EconomicEventKind,
  type LegRole,
  type RecognitionBasis,
  type SourceFactRef,
} from "../../domain/src/events.ts";
import { validTemporalValue, type TemporalValue } from "../../domain/src/time.ts";
import { validQuantity, type Quantity } from "../../domain/src/values.ts";

export const ACTIVITY_PATH = "/api/v2/activity";
/** `EVENTS_PAGE_SIZE` of the route. */
const PAGE_LIMIT = 200;

export interface ActivityLeg {
  legIndex: number;
  subjectRef: string;
  role: LegRole;
  basis: RecognitionBasis;
  quantity: Quantity;
}
/** The fields of one listed revision that the page shows. */
export interface ActivityEvent {
  eventId: string;
  revision: number;
  kind: EconomicEventKind;
  state: string;
  effectiveTime: TemporalValue;
  legs: ActivityLeg[];
  evidence: SourceFactRef[];
  decisionRevisionRef: string;
}
export interface FilteredActivity {
  apiVersion: 2;
  basis: RecognitionBasis;
  filters: { kind: EconomicEventKind | null };
  items: ActivityEvent[];
  nextCursor: string | null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const oneOf = (values: readonly string[], value: unknown): boolean =>
  typeof value === "string" && values.includes(value);

const validLeg = (value: unknown): boolean =>
  record(value) &&
  count(value.legIndex) &&
  text(value.subjectRef) &&
  oneOf(LEG_ROLES, value.role) &&
  oneOf(RECOGNITION_BASES, value.basis) &&
  validQuantity(value.quantity);

/** Validate the wire shape only; fields the page does not show are left to the server. */
export function validFilteredActivity(value: unknown): value is FilteredActivity {
  if (!record(value) || !record(value.filters) || !Array.isArray(value.items)) return false;
  const { basis, filters, items } = value;
  return (
    value.apiVersion === 2 &&
    oneOf(RECOGNITION_BASES, basis) &&
    (filters.kind === null || oneOf(ECONOMIC_EVENT_KINDS, filters.kind)) &&
    (value.nextCursor === null || text(value.nextCursor)) &&
    items.length <= PAGE_LIMIT &&
    items.every(
      (item: unknown) =>
        record(item) &&
        text(item.eventId) &&
        count(item.revision) &&
        item.revision > 0 &&
        oneOf(ECONOMIC_EVENT_KINDS, item.kind) &&
        // What was asked for is what is listed: one kind, on one basis.
        (filters.kind === null || item.kind === filters.kind) &&
        oneOf(EVENT_STATE_FAMILIES[item.kind as EconomicEventKind], item.state) &&
        validTemporalValue(item.effectiveTime) &&
        Array.isArray(item.legs) &&
        item.legs.every(validLeg) &&
        item.legs.some((leg: ActivityLeg) => leg.basis === basis) &&
        Array.isArray(item.evidence) &&
        item.evidence.every(validSourceFactRef) &&
        text(item.decisionRevisionRef),
    )
  );
}
