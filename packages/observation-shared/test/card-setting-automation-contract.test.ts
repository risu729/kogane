import { expect, test } from "bun:test";
import { SETTING_AUTOMATION_BLOCKERS } from "../../domain/src/card-setting-automation.ts";
import { validCardSettingAutomation } from "../src/card-setting-automation-contract.ts";

const blockers = (counts: Partial<Record<string, number>> = {}) =>
  Object.fromEntries(SETTING_AUTOMATION_BLOCKERS.map((code) => [code, counts[code] ?? 0]));
const card = {
  cardAccountId: "account_synthetic",
  sourceId: "vpass",
  sourceAccount: "vpass:card-001",
  liveSettings: 1,
  statements: 3,
  settled: 1,
  notCovered: 0,
  assessed: 2,
  wouldAccept: 1,
  blocked: 1,
  blockers: blockers({ ownership_not_established: 1 }),
  wouldAcceptProposalIds: ["cs_synthetic"],
};
const answer = {
  schemaVersion: "kogane-card-setting-automation-shadow-v1",
  view: "automation",
  manifest: {
    policy: "card-setting-automation-shadow-v2",
    mode: "shadow",
    candidatesMax: 1000,
    settingsMax: 500,
    blockers: [...SETTING_AUTOMATION_BLOCKERS],
  },
  candidateSetComplete: true,
  candidatesTruncated: false,
  settingsTruncated: false,
  cards: [card],
  totals: { ...card, cardAccountId: undefined },
};

test("an answer whose counts add up is valid", () => {
  expect(validCardSettingAutomation(answer)).toBe(true);
});

test("counts that do not add up, unknown codes and listed cards past a bound are refused", () => {
  expect(
    validCardSettingAutomation({ ...answer, totals: { ...answer.totals, statements: 4 } }),
  ).toBe(false);
  expect(
    validCardSettingAutomation({ ...answer, cards: [{ ...card, wouldAcceptProposalIds: [] }] }),
  ).toBe(false);
  expect(
    validCardSettingAutomation({
      ...answer,
      cards: [{ ...card, blockers: { ...card.blockers, other_code: 0 } }],
    }),
  ).toBe(false);
  // A blocked statement names at least one code.
  expect(
    validCardSettingAutomation({
      ...answer,
      cards: [{ ...card, blockers: blockers() }],
      totals: { ...answer.totals, blockers: blockers() },
    }),
  ).toBe(false);
  expect(validCardSettingAutomation({ ...answer, candidatesTruncated: true })).toBe(false);
  expect(
    validCardSettingAutomation({
      ...answer,
      candidatesTruncated: true,
      cards: [],
      totals: {
        ...answer.totals,
        statements: 0,
        settled: 0,
        assessed: 0,
        wouldAccept: 0,
        blocked: 0,
        blockers: blockers(),
      },
    }),
  ).toBe(true);
});
