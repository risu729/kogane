// What an SBI Shinsei row states about the other side of an own transfer, and
// the engine's link rule over it (ADR 0154). Every value is synthetic.
import { describe, expect, test } from "bun:test";
import { INITIAL_IDENTITY_EPOCH } from "../src/economic-contract.ts";
import {
  OWN_TRANSFER_AUTO_POLICY,
  OWN_TRANSFER_HOLDER_POLICY,
  proposeOwnTransfers,
  validOwnTransferPolicy,
  type OwnTransferRowInput,
} from "../src/own-transfer-proposals.ts";
import {
  SBI_SHINSEI_TRANSFER_PREFIX,
  statedCounterpart,
  statedHolder,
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

async function pair(rows: OwnTransferRowInput[], policy = OWN_TRANSFER_AUTO_POLICY) {
  const run = await proposeOwnTransfers({
    rows,
    ownership: {
      version: "synthetic",
      ownershipOf: (_source, account) => ({ state: "self", accountId: `acct-${account}` }),
    },
    policy,
    identityEpoch: INITIAL_IDENTITY_EPOCH,
    held: { keys: [], aliasClasses: [] },
  });
  if (!run.ok) throw new Error(run.refusal);
  return run;
}

const HOLDER = "\uff83\uff7d\uff84 \uff80\uff9b\uff73";
const SMBC_ROW = { sourceId: "smbc-bank", parserName: "smbc-direct-transactions", extra: {} };
const SHINSEI_ROW = {
  sourceId: "sbi-shinsei-bank",
  parserName: "sbi-shinsei-savings-activity",
};

describe("statedHolder", () => {
  const smbc = (description: string, amount = "-1") =>
    statedHolder({ ...SMBC_ROW, description, amount });
  const shinsei = (tradeTypeCode: string, description: string, amount = "1") =>
    statedHolder({ ...SHINSEI_ROW, extra: { tradeTypeCode }, description, amount });
  const states = (side: "debit" | "credit", route: "transfer" | "kotora") => ({
    side,
    link: { counterpartHolder: HOLDER, route },
  });

  test("reads the holder after each known text, as printed", () => {
    expect(smbc(`\u30d1\u30bd\u30b3\u30f3\u632f\u8fbc ${HOLDER}`)).toEqual(
      states("debit", "transfer"),
    );
    expect(smbc(`CT ${HOLDER}`)).toEqual(states("debit", "kotora"));
    expect(smbc(`CT ${HOLDER}`, "1")).toEqual(states("credit", "kotora"));
    expect(shinsei("REB", `\u632f\u8fbc\u30fb\u632f\u66ff:${HOLDER}`)).toEqual(
      states("credit", "transfer"),
    );
    expect(smbc(`\u632f\u8fbc\u3000${HOLDER}`, "1")).toEqual(states("credit", "transfer"));
    expect(shinsei("RCE", `\u3053\u3068\u3089 ${HOLDER}`)).toEqual(states("credit", "kotora"));
    expect(shinsei("RAH", `\u3053\u3068\u3089 ${HOLDER}`, "-1")).toEqual(states("debit", "kotora"));
  });

  test("reads nothing from another text, side, code, bank or shape of name", () => {
    expect(smbc(`\u632f\u8fbc\u3000${HOLDER}`)).toBeNull();
    expect(smbc(`\u30d1\u30bd\u30b3\u30f3\u632f\u8fbc ${HOLDER}`, "1")).toBeNull();
    expect(smbc("CT \uff83\uff7d\uff84")).toBeNull();
    expect(smbc("CT \u30c6\u30b9\u30c8 \u30bf\u30ed\u30a6")).toBeNull();
    expect(shinsei("REB", `\u3053\u3068\u3089 ${HOLDER}`)).toBeNull();
    expect(shinsei("RAH", `\u3053\u3068\u3089 ${HOLDER}`)).toBeNull();
    expect(
      statedHolder({ ...SHINSEI_ROW, extra: {}, description: `CT ${HOLDER}`, amount: "-1" }),
    ).toBeNull();
    expect(smbc("")).toBeNull();
  });

  test("the policy pairs two banks' rows of one holder, and never two of one bank", async () => {
    const side = (
      id: number,
      source: "smbc" | "shinsei",
      amount: string,
      holder = HOLDER,
      route: "transfer" | "kotora" = "kotora",
    ) =>
      ({
        observationId: id,
        parseRunId: id,
        key:
          source === "smbc"
            ? ["smbc-bank", "synthetic", null, `smbc-bank:${id}`, `r${id}`]
            : ["sbi-shinsei-bank", "synthetic", null, `sbi-shinsei:${id}`, `r${id}`],
        parserName: source === "smbc" ? SMBC_ROW.parserName : SHINSEI_ROW.parserName,
        extra: {
          ...(source === "smbc" ? { id: `r${id}` } : { txnReferenceNo: `r${id}` }),
          _kogane: { identityOrigin: "provider-id" },
        },
        amount,
        currency: "JPY",
        postingDate: "2098-01-10",
        link: { counterpartHolder: holder, route },
      }) satisfies OwnTransferRowInput;
    const run = (rows: OwnTransferRowInput[]) => pair(rows, OWN_TRANSFER_HOLDER_POLICY);
    const found = await run([side(1, "smbc", "-5"), side(2, "shinsei", "5")]);
    expect(found.proposals.map((proposal) => [proposal.status, proposal.codes])).toEqual([
      [
        "proposed",
        [
          "both_accounts_self",
          "same_currency",
          "date_within_window",
          "amount_equal",
          "counterpart_holder_equal",
        ],
      ],
    ]);
    for (const rows of [
      [side(1, "smbc", "-5"), side(2, "smbc", "5")],
      [side(1, "smbc", "-5"), side(2, "shinsei", "5", `${HOLDER}A`)],
      [side(1, "smbc", "-5"), side(2, "shinsei", "5", HOLDER, "transfer")],
      [side(1, "smbc", "-5"), { ...side(2, "shinsei", "5"), link: null }],
    ])
      expect((await run(rows)).pairRefusals.map((entry) => entry.code)).toEqual([
        "counterpart_not_stated",
      ]);
  });
});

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
