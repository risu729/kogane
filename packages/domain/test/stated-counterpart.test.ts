// What an SBI Shinsei row states about the other side of an own transfer, and
// the engine's link rule over it (ADR 0154). Every value is synthetic.
import { describe, expect, test } from "bun:test";
import { INITIAL_IDENTITY_EPOCH } from "../src/economic-contract.ts";
import {
  OWN_TRANSFER_AUTO_POLICY,
  proposeOwnTransfers,
  validOwnTransferPolicy,
  type OwnTransferRowInput,
} from "../src/own-transfer-proposals.ts";
import {
  SBI_SHINSEI_TRANSFER_PREFIX,
  statedCounterpart,
  type StatedCounterpartRow,
} from "../src/stated-counterpart.ts";

const A = "000000000000001";
const B = "000000000000002";
const debit: StatedCounterpartRow = {
  sourceId: "sbi-shinsei-bank",
  parserName: "sbi-shinsei-savings-activity",
  externalId: "0000000099",
  description: SBI_SHINSEI_TRANSFER_PREFIX + B,
  amount: "-1000",
  extra: { tradeTypeCode: "RAF" },
};
const credit: StatedCounterpartRow = {
  ...debit,
  externalId: "0000000100",
  description: SBI_SHINSEI_TRANSFER_PREFIX + A,
  amount: "1000",
  extra: { tradeTypeCode: "RCM" },
};

describe("statedCounterpart", () => {
  test("a debit names the other account and the next reference, a credit the one before", () => {
    expect(statedCounterpart(debit)).toEqual({
      side: "debit",
      link: { counterpartAccount: `sbi-shinsei:${B}`, counterpartReference: "0000000100" },
    });
    expect(statedCounterpart(credit)).toEqual({
      side: "credit",
      link: { counterpartAccount: `sbi-shinsei:${A}`, counterpartReference: "0000000099" },
    });
  });

  test("anything else states nothing", () => {
    for (const row of [
      { ...debit, sourceId: "smbc-bank" },
      { ...debit, parserName: "sbi-shinsei-top-balances-and-activity" },
      { ...debit, extra: null },
      { ...debit, extra: { tradeTypeCode: "RAH" } },
      { ...debit, extra: { tradeTypeCode: "toString" } },
      // The code and the amount's sign disagree.
      { ...debit, amount: "1000" },
      { ...credit, amount: "-1000" },
      { ...debit, description: null },
      { ...debit, description: SBI_SHINSEI_TRANSFER_PREFIX },
      { ...debit, description: SBI_SHINSEI_TRANSFER_PREFIX + B.slice(1) },
      { ...debit, description: `${SBI_SHINSEI_TRANSFER_PREFIX}${B} ` },
      { ...debit, description: `NET ${SBI_SHINSEI_TRANSFER_PREFIX}${B}` },
      { ...debit, externalId: null },
      { ...debit, externalId: "99" },
      { ...debit, externalId: "000000009A" },
      // No reference follows the last one or precedes the first.
      { ...debit, externalId: "9999999999" },
      { ...credit, externalId: "0000000000" },
    ])
      expect(statedCounterpart(row)).toBeNull();
  });
});

const row = (
  observationId: number,
  account: string,
  stated: StatedCounterpartRow,
  changed: Partial<OwnTransferRowInput> = {},
): OwnTransferRowInput => ({
  observationId,
  parseRunId: 1,
  key: ["sbi-shinsei-bank", "synthetic", "ns", `sbi-shinsei:${account}`, stated.externalId!],
  parserName: stated.parserName,
  extra: {
    ...(stated.extra as object),
    txnReferenceNo: stated.externalId,
    _kogane: { identityOrigin: "provider-id" },
  },
  amount: stated.amount!,
  currency: "JPY",
  postingDate: "2098-01-10",
  link: statedCounterpart(stated)?.link ?? null,
  ...changed,
});

async function pair(rows: OwnTransferRowInput[]) {
  const run = await proposeOwnTransfers({
    rows,
    ownership: {
      version: "synthetic",
      ownershipOf: (_source, account) => ({ state: "self", accountId: `acct-${account}` }),
    },
    policy: OWN_TRANSFER_AUTO_POLICY,
    identityEpoch: INITIAL_IDENTITY_EPOCH,
    held: { keys: [], aliasClasses: [] },
  });
  if (!run.ok) throw new Error(run.refusal);
  return run;
}

describe("the rule's policy", () => {
  test("is a valid policy", () => {
    expect(validOwnTransferPolicy(OWN_TRANSFER_AUTO_POLICY)).toBe(true);
  });

  test("proposes two rows that name each other, with the code that says so", async () => {
    const run = await pair([row(1, A, debit), row(2, B, credit)]);
    expect(run.proposals).toHaveLength(1);
    expect(run.proposals[0]).toMatchObject({
      status: "proposed",
      codes: [
        "both_accounts_self",
        "same_currency",
        "date_within_window",
        "amount_equal",
        "counterpart_stated",
      ],
      policyVersion: "own-transfer-auto-v1",
    });
  });

  test("two equal transfers on one day stay apart by their references", async () => {
    const again = { ...debit, externalId: "0000000201" };
    const back = { ...credit, externalId: "0000000202" };
    const run = await pair([
      row(1, A, debit),
      row(2, B, credit),
      row(3, A, again),
      row(4, B, back),
    ]);
    expect(
      run.proposals
        .map((proposal) => [
          proposal.status,
          proposal.debit.observationId,
          proposal.credit.observationId,
        ])
        .sort((a, b) => Number(a[1]) - Number(b[1])),
    ).toEqual([
      ["proposed", 1, 2],
      ["proposed", 3, 4],
    ]);
  });

  test("refuses a pair whose rows do not both name the other, or that differs in anything", async () => {
    const refusal = async (rows: OwnTransferRowInput[]) => {
      const run = await pair(rows);
      expect(run.proposals).toEqual([]);
      return run.pairRefusals.map((entry) => entry.code);
    };
    const d = row(1, A, debit);
    const c = row(2, B, credit);
    expect(await refusal([d, { ...c, link: null }])).toEqual(["counterpart_not_stated"]);
    expect(await refusal([{ ...d, link: null }, c])).toEqual(["counterpart_not_stated"]);
    // The credit's text names a third account.
    expect(
      await refusal([
        d,
        row(2, B, { ...credit, description: `${SBI_SHINSEI_TRANSFER_PREFIX}000000000000003` }),
      ]),
    ).toEqual(["counterpart_not_stated"]);
    // The references do not follow each other.
    expect(await refusal([d, row(2, B, { ...credit, externalId: "0000000101" })])).toEqual([
      "counterpart_not_stated",
    ]);
    expect(await refusal([d, { ...c, postingDate: "2098-01-11" }])).toEqual([
      "date_outside_window",
    ]);
    expect(await refusal([d, { ...c, currency: "USD" }])).toEqual(["currency_differs"]);
    expect(await refusal([d, row(2, B, { ...credit, amount: "999" })])).toEqual([
      "amount_outside_policy",
    ]);
  });
});
