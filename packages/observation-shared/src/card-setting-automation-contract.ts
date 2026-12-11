// The wire shape of `GET /api/v2/reconciliation/card-debit-accounts?view=automation`
// (docs/card-settlements.md, Shadow counts; ADR 0139's shadow amendment):
// what automatic settlement would do under the owner's debit-account
// settings. Every code is checked against the domain's closed list, and each
// card's and the totals' counts against each other, so a count is never shown
// that its parts do not add up to.
import {
  CARD_SETTING_AUTOMATION_POLICY,
  SETTING_AUTOMATION_BLOCKERS,
} from "../../domain/src/card-setting-automation.ts";

const record = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const COUNTS = [
  "statements",
  "settled",
  "notCovered",
  "assessed",
  "wouldAccept",
  "blocked",
] as const;

function validCounts(value: Record<string, any>): boolean {
  return (
    COUNTS.every((key) => count(value[key])) &&
    value.statements === value.settled + value.notCovered + value.assessed &&
    value.assessed === value.wouldAccept + value.blocked &&
    record(value.blockers) &&
    Object.keys(value.blockers).join() === SETTING_AUTOMATION_BLOCKERS.join() &&
    SETTING_AUTOMATION_BLOCKERS.every(
      (code) => count(value.blockers[code]) && value.blockers[code] <= value.blocked,
    ) &&
    // A blocked statement has at least one code.
    (value.blocked === 0 || SETTING_AUTOMATION_BLOCKERS.some((code) => value.blockers[code] > 0))
  );
}

function validCard(value: unknown): boolean {
  return (
    record(value) &&
    text(value.cardAccountId) &&
    (value.sourceId === null) === (value.sourceAccount === null) &&
    (value.sourceId === null || (text(value.sourceId) && text(value.sourceAccount))) &&
    count(value.liveSettings) &&
    validCounts(value) &&
    Array.isArray(value.wouldAcceptProposalIds) &&
    value.wouldAcceptProposalIds.length === value.wouldAccept &&
    value.wouldAcceptProposalIds.every(text)
  );
}

/** Validate the wire shape of the automation view. */
export function validCardSettingAutomation(value: unknown): boolean {
  if (
    !record(value) ||
    value.schemaVersion !== "kogane-card-setting-automation-shadow-v1" ||
    value.view !== "automation" ||
    !record(value.manifest) ||
    value.manifest.policy !== CARD_SETTING_AUTOMATION_POLICY ||
    value.manifest.mode !== "shadow" ||
    !count(value.manifest.candidatesMax) ||
    !count(value.manifest.settingsMax) ||
    !Array.isArray(value.manifest.blockers) ||
    value.manifest.blockers.join() !== SETTING_AUTOMATION_BLOCKERS.join() ||
    typeof value.candidateSetComplete !== "boolean" ||
    typeof value.candidatesTruncated !== "boolean" ||
    typeof value.settingsTruncated !== "boolean" ||
    !Array.isArray(value.cards) ||
    !value.cards.every(validCard) ||
    !record(value.totals) ||
    !validCounts(value.totals)
  )
    return false;
  // Past a bound nothing is assessed, and nothing is listed as if it were.
  if ((value.candidatesTruncated || value.settingsTruncated) && value.cards.length > 0)
    return false;
  return (
    COUNTS.every(
      (key) =>
        value.totals[key] ===
        value.cards.reduce((sum: number, card: Record<string, any>) => sum + card[key], 0),
    ) &&
    SETTING_AUTOMATION_BLOCKERS.every(
      (code) =>
        value.totals.blockers[code] ===
        value.cards.reduce(
          (sum: number, card: Record<string, any>) => sum + card.blockers[code],
          0,
        ),
    )
  );
}
