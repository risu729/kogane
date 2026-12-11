// The per-card debit account answer (ADR 0114, owner settings ADR 0139). Every source account,
// reading and proposal id is made up.
import { expect, test } from "bun:test";
import {
  answerCardDebitAccount,
  compareMatchedDebitAccounts,
  statedDebitAccount,
  type CardDebitAccountSetting,
  type MatchedDebitAccount,
  type StatedReading,
} from "../src/card-debit-account-answer.ts";

const SMBC = { bankSourceId: "smbc-bank", bankSourceAccount: "smbc-bank:synthetic-a" };
const SHINSEI = {
  bankSourceId: "sbi-shinsei-bank",
  bankSourceAccount: "sbi-shinsei:synthetic-b",
};

function reading(
  id: number,
  observedAt: string,
  accounts: StatedReading["accounts"],
  reasons: StatedReading["reasons"] = [],
): StatedReading {
  return {
    readingRef: {
      kind: "typed-claim",
      id: `card_debit_account_statement:${id}`,
      revision: "reader:synthetic-1",
    },
    observedAt,
    accounts,
    visibleDigitCount: accounts.length > 0 ? 4 : null,
    reasons,
  };
}

function matched(
  account: typeof SMBC,
  proposalId: string,
  debitDate: string | null,
  statements = 1,
): MatchedDebitAccount {
  const date =
    debitDate === null
      ? { debitDate: null, debitDateReason: "debit_date_invalid" as const }
      : { debitDate };
  return { ...account, statements, latest: { proposalId, ...date, period: "2098-01" } };
}

test("a source without a reader is absent for that reason, whatever it is given", () => {
  expect(statedDebitAccount(false, [reading(1, "2098-01-01T00:00:00Z", [SMBC])])).toEqual({
    status: "absent",
    reason: "source_has_no_debit_account_statement",
    latest: null,
    lastNamed: null,
  });
  expect(statedDebitAccount(true, [])).toMatchObject({
    status: "absent",
    reason: "evidence_not_recorded",
  });
});

test("the newest reading decides the status; the newest naming one is kept when it is older", () => {
  const old = reading(1, "2098-01-01T00:00:00Z", [SMBC]);
  const ambiguous = reading(2, "2098-02-01T00:00:00Z", [], ["ambiguous_accounts"]);
  const stated = statedDebitAccount(true, [ambiguous, old]);
  expect(stated).toEqual({ status: "not_named", reason: null, latest: ambiguous, lastNamed: old });
  const conflicting = reading(3, "2098-03-01T00:00:00Z", [SHINSEI, SMBC]);
  expect(statedDebitAccount(true, [old, conflicting])).toMatchObject({
    status: "conflicting",
    lastNamed: old,
  });
  // Same capture time: the greater reading id is newer.
  const twin = reading(4, "2098-01-01T00:00:00Z", [SHINSEI]);
  expect(statedDebitAccount(true, [twin, old])).toMatchObject({
    status: "named",
    latest: twin,
    lastNamed: twin,
  });
});

test("a stated account answers first, with notes on what disagrees with it", () => {
  const stated = statedDebitAccount(true, [reading(1, "2098-01-01T00:00:00Z", [SMBC])]);
  expect(answerCardDebitAccount(stated, [matched(SMBC, "p-1", "2098-01-10")], [])).toEqual({
    basis: "provider-stated",
    account: SMBC,
    readingRef: stated.lastNamed!.readingRef,
    observedAt: "2098-01-01T00:00:00Z",
    codes: [],
  });
  const settledElsewhere = answerCardDebitAccount(
    stated,
    [matched(SMBC, "p-1", "2098-01-10"), matched(SHINSEI, "p-2", "2098-02-10")],
    [],
  );
  expect(settledElsewhere).toMatchObject({
    basis: "provider-stated",
    account: SMBC,
    codes: ["settled_account_differs"],
  });
  const newerUnresolved = statedDebitAccount(true, [
    reading(1, "2098-01-01T00:00:00Z", [SMBC]),
    reading(2, "2098-02-01T00:00:00Z", [], ["no_matching_account"]),
  ]);
  expect(answerCardDebitAccount(newerUnresolved, [], [])).toMatchObject({
    basis: "provider-stated",
    account: SMBC,
    codes: ["newer_reading_unresolved"],
  });
});

test("without a stated account, the newest accepted settlement answers", () => {
  const vpass = statedDebitAccount(false, []);
  expect(
    answerCardDebitAccount(
      vpass,
      [matched(SMBC, "p-1", "2098-01-10", 3), matched(SHINSEI, "p-2", "2098-02-10")],
      [matched(SMBC, "p-9", "2098-03-10")],
    ),
  ).toEqual({
    basis: "accepted-settlement",
    account: SHINSEI,
    proposalId: "p-2",
    debitDate: "2098-02-10",
    codes: ["settled_accounts_differ"],
  });
  const conflicting = statedDebitAccount(true, [
    reading(1, "2098-01-01T00:00:00Z", [SMBC, SHINSEI]),
  ]);
  expect(answerCardDebitAccount(conflicting, [matched(SMBC, "p-1", "2098-01-10")], [])).toEqual({
    basis: "accepted-settlement",
    account: SMBC,
    proposalId: "p-1",
    debitDate: "2098-01-10",
    codes: ["stated_reading_conflicting"],
  });
});

test("an accepted settlement without a civil debit date answers with that date's reason, never a bare null (INV05)", () => {
  const vpass = statedDebitAccount(false, []);
  expect(answerCardDebitAccount(vpass, [matched(SMBC, "p-1", null)], [])).toEqual({
    basis: "accepted-settlement",
    account: SMBC,
    proposalId: "p-1",
    debitDate: null,
    debitDateReason: "debit_date_invalid",
    codes: [],
  });
  // A dated answer carries no reason at all.
  expect(
    answerCardDebitAccount(vpass, [matched(SMBC, "p-1", "2098-01-10")], []),
  ).not.toHaveProperty("debitDateReason");
});

test("undecided candidates never answer; the reason says they are all there is", () => {
  const vpass = statedDebitAccount(false, []);
  expect(answerCardDebitAccount(vpass, [], [matched(SMBC, "p-1", "2098-01-10")])).toEqual({
    basis: "unknown",
    reason: "only_unreviewed_candidates",
  });
  expect(answerCardDebitAccount(vpass, [], [])).toEqual({
    basis: "unknown",
    reason: "no_debit_account_evidence",
  });
  const conflicting = statedDebitAccount(true, [
    reading(1, "2098-01-01T00:00:00Z", [SMBC, SHINSEI]),
  ]);
  expect(answerCardDebitAccount(conflicting, [], [matched(SMBC, "p-1", "2098-01-10")])).toEqual({
    basis: "unknown",
    reason: "stated_reading_conflicting",
  });
});

test("matched accounts are ordered newest debit first, a missing date last", () => {
  const sorted = [
    matched(SMBC, "p-1", null),
    matched(SHINSEI, "p-2", "2098-01-10"),
    matched(SMBC, "p-3", "2098-02-10"),
    matched(SHINSEI, "p-4", "2098-02-10"),
  ].sort(compareMatchedDebitAccounts);
  expect(sorted.map((entry) => entry.latest.proposalId)).toEqual(["p-4", "p-3", "p-2", "p-1"]);
});

function setting(
  over: Partial<CardDebitAccountSetting> = {},
  accounts: CardDebitAccountSetting["accounts"] = [SMBC],
): CardDebitAccountSetting {
  return {
    settingId: "cdas_" + "a".repeat(64),
    revision: 1,
    status: "live",
    bankAccountId: "account-synthetic-bank",
    accounts,
    validFrom: "2098-01-01",
    validTo: null,
    decisionRevisionId: "decision-revision-synthetic",
    recordedAt: "2098-01-01T00:00:00.000Z",
    changedAt: "2098-01-01T00:00:00.000Z",
    ...over,
  };
}

test("a live setting whose period covers the due date answers first, inclusive at both ends", () => {
  const stated = statedDebitAccount(true, [reading(1, "2098-01-01T00:00:00Z", [SMBC])]);
  const settled = [matched(SMBC, "proposal-1", "2098-01-27")];
  const live = setting({ validTo: "2098-02-27" });
  for (const due of ["2098-01-01", "2098-02-27"])
    expect(answerCardDebitAccount(stated, settled, [], [live], due)).toEqual({
      basis: "owner-setting",
      account: SMBC,
      bankAccountId: "account-synthetic-bank",
      settingId: live.settingId,
      validFrom: "2098-01-01",
      validTo: "2098-02-27",
      codes: [],
    });
  // Outside the period, without a due date, withdrawn, or naming no
  // reference: the next basis answers.
  for (const [settings, due] of [
    [[live], "2097-12-31"],
    [[live], "2098-02-28"],
    [[live], null],
    [[setting({ status: "withdrawn", revision: 2 })], "2098-01-27"],
    [[setting({}, [])], "2098-01-27"],
  ] as const)
    expect(answerCardDebitAccount(stated, settled, [], settings, due)).toMatchObject({
      basis: "provider-stated",
    });
});

test("a setting says where the provider or the newest settlement names another account", () => {
  const stated = statedDebitAccount(true, [reading(1, "2098-01-01T00:00:00Z", [SHINSEI])]);
  const settled = [
    matched(SMBC, "proposal-1", "2098-01-27"),
    matched(SHINSEI, "proposal-2", "2098-02-27"),
  ];
  expect(answerCardDebitAccount(stated, settled, [], [setting()], "2098-03-27")).toMatchObject({
    basis: "owner-setting",
    account: SMBC,
    codes: ["setting_differs_from_provider", "setting_differs_from_settled"],
  });
  // Any reference of the setting's bank account counts as the same account.
  expect(
    answerCardDebitAccount(stated, settled, [], [setting({}, [SMBC, SHINSEI])], "2098-03-27"),
  ).toMatchObject({ basis: "owner-setting", account: SMBC, codes: [] });
  // A settlement debited before the setting's first due date paid an earlier
  // bill: a change of bank is not a disagreement.
  expect(
    answerCardDebitAccount(
      statedDebitAccount(true, []),
      settled,
      [],
      [setting({ validFrom: "2098-03-01" })],
      "2098-03-27",
    ),
  ).toMatchObject({ basis: "owner-setting", codes: [] });
  // Any settlement in the period counts, not only the newest one.
  const switched = [
    matched(SMBC, "proposal-1", "2098-03-27"),
    matched(SHINSEI, "proposal-2", "2098-02-27"),
  ];
  for (const [validFrom, codes] of [
    ["2098-02-28", []],
    ["2098-02-27", ["setting_differs_from_settled"]],
  ] as const)
    expect(
      answerCardDebitAccount(
        statedDebitAccount(true, []),
        switched,
        [],
        [setting({ validFrom }, [SMBC])],
        "2098-03-27",
      ),
    ).toMatchObject({ basis: "owner-setting", codes });
  // An undecided candidate never makes a code.
  expect(
    answerCardDebitAccount(
      statedDebitAccount(true, []),
      [],
      [matched(SHINSEI, "proposal-3", "2098-03-27")],
      [setting()],
      "2098-03-27",
    ),
  ).toMatchObject({ basis: "owner-setting", codes: [] });
});
