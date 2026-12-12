// How many accounts a debit's source account can mean (ADR 0139's shadow
// amendment): one for a reference that names one account; for SMBC's scope
// reference, what the confirmed connection reviews pinning it list in its
// currency. And a debit another writer holds (`claim_available`, ADR 0054)
// is never counted as one the rule would accept. Every value is synthetic.
import { expect, test } from "bun:test";
import { CARD_SETTLEMENT_BANK_ROWS_SQL } from "../src/operations/card-settlement-target.ts";
import { cardSettlementCandidate } from "../../domain/src/card-settlement.ts";
import { exactQuantity, integerDecimal } from "../../domain/src/values.ts";
import type { SqlExecutor } from "../../read-model/src/reader.ts";
import { CARD_DEBIT_ACCOUNT_SETTINGS_SQL } from "../src/query/card-debit-accounts.ts";
import {
  CARD_SETTING_AUTOMATION_CANDIDATES_SQL,
  CARD_SETTING_AUTOMATION_SWEEP_SQL,
  debitAccountMeaning,
  reviewCardSettingAutomation,
} from "../src/query/card-setting-automation.ts";

const YEN = "smbc-bank:ordinary-yen";
const AUD = "smbc-bank:ordinary-foreign-aud";
const reviews = (...lists: { sourceId: string; references: string[] }[]) =>
  new Map(
    lists.map((list, n) => [
      "producer\nconnection-" + String(n),
      { sourceId: list.sourceId, references: new Set(list.references) },
    ]),
  );

test("a reference that names one account means one account, without a review", () => {
  expect(debitAccountMeaning("sbi-shinsei-bank", "sbi-shinsei:000000000000001", reviews())).toBe(
    "one",
  );
  expect(debitAccountMeaning("mizuho-bank", "mizuho-bank:ordinary:123-1234567", reviews())).toBe(
    "one",
  );
});

test("SMBC's scope reference needs a review that pins it", () => {
  expect(debitAccountMeaning("smbc-bank", YEN, reviews())).toBe("unreviewed");
  // A review of another source, or one that pins only another account, is not its login's.
  expect(
    debitAccountMeaning("smbc-bank", YEN, reviews({ sourceId: "prestia", references: [YEN] })),
  ).toBe("unreviewed");
  expect(
    debitAccountMeaning("smbc-bank", YEN, reviews({ sourceId: "smbc-bank", references: [AUD] })),
  ).toBe("unreviewed");
});

test("a review that pins one yen account (and an AUD one) means one; another possible yen account makes it several", () => {
  expect(
    debitAccountMeaning(
      "smbc-bank",
      YEN,
      reviews({ sourceId: "smbc-bank", references: [YEN, AUD] }),
    ),
  ).toBe("one");
  // A pinned reference whose currency is not read could be a second yen account.
  expect(
    debitAccountMeaning(
      "smbc-bank",
      YEN,
      reviews(
        { sourceId: "smbc-bank", references: [YEN] },
        { sourceId: "smbc-bank", references: [YEN, "smbc-bank:synthetic-second"] },
      ),
    ),
  ).toBe("several");
});

test("a debit another writer holds is not one the rule would accept", async () => {
  const amount = exactQuantity("JPY", integerDecimal(3000));
  const date = {
    kind: "local-date" as const,
    value: "2099-01-10",
    zone: "Asia/Tokyo",
    basis: "provider" as const,
  };
  const facts = cardSettlementCandidate(
    {
      ref: { kind: "balance", id: "balance:1", revision: "parse_run:1" },
      sourceId: "vpass",
      sourceAccount: "vpass:card-001",
      accountId: "card-a",
      ownerRef: "party:a",
      amount,
      paymentDate: date,
      period: "2099-01",
    },
    {
      ref: { kind: "transaction", id: "transaction:2", revision: "parse_run:2" },
      sourceId: "sbi-shinsei-bank",
      sourceAccount: "sbi-shinsei:000000000000001",
      accountId: "bank-a",
      ownerRef: "party:a",
      amount,
      occurred: date,
    },
    ["ownership:synthetic"],
  )!;
  const bankRow = {
    candidate_id: "cs_a",
    source_id: "smbc-bank",
    parser_name: "smbc-direct-transactions",
    source_account: "smbc-bank:synthetic",
    external_id: "dd-1",
    extra_json: JSON.stringify({
      id: "dd-1",
      _kogane: {
        direction: "outflow",
        amountSignSource: "direction",
        identityOrigin: "provider-id",
      },
    }),
    as_of: "2099-01-10T00:00:00+09:00",
  };
  const reads: string[] = [];
  const read = (claim: number, bankRows: unknown[] = [bankRow]): SqlExecutor => ({
    first: <T>(): Promise<T | null> => Promise.reject(new Error("unexpected keyed read")),
    all: <T>(sql: string, args: readonly unknown[]): Promise<T[]> => {
      reads.push(sql);
      // The debit rows the acceptance writer's ADR 0054 check reads, in one
      // statement for every in-scope pair: an SMBC row with its provider id,
      // which it admits.
      if (sql === CARD_SETTLEMENT_BANK_ROWS_SQL) {
        expect(args).toEqual([JSON.stringify(["cs_a"])]);
        return Promise.resolve(bankRows as T[]);
      }
      if (sql === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
        return Promise.resolve([
          {
            setting_id: "cdas_a",
            action: "record",
            card_account_id: "card-a",
            bank_account_id: "bank-a",
            valid_from: "2099-01-01",
            valid_to: null,
          },
        ] as T[]);
      if (sql === CARD_SETTING_AUTOMATION_SWEEP_SQL) return Promise.resolve([{ clean: 1 }] as T[]);
      if (sql === CARD_SETTING_AUTOMATION_CANDIDATES_SQL)
        return Promise.resolve([
          {
            id: "cs_a",
            bank_key: "debit-a",
            facts_json: JSON.stringify({ ...facts, ownership: "established-same" }),
            status: "proposed",
            created_at: "2099-01-11T00:00:00.000Z",
            statement_current: 1,
            bank_current: 1,
            ownership_current: 1,
            allocation_available: 1,
            claim_available: claim,
          },
        ] as T[]);
      return Promise.reject(new Error("unexpected read"));
    },
  });
  const grant = {
    principal: "synthetic-reader",
    scopes: { sources: "*" as const, accounts: "*" as const },
    capabilities: ["records.read" as const],
    budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
  };
  const free = await reviewCardSettingAutomation({ grant, sql: read(1) });
  expect(free).toMatchObject({ ok: true, review: { totals: { wouldAccept: 1, blocked: 0 } } });
  const held = await reviewCardSettingAutomation({ grant, sql: read(0) });
  expect(held).toMatchObject({ ok: true, review: { totals: { wouldAccept: 0, blocked: 1 } } });
  if (held.ok) expect(held.review.totals.blockers.allocation_unavailable).toBe(1);
  // A debit row the acceptance writer cannot read (or does not admit) blocks too.
  expect(reads.filter((sql) => sql === CARD_SETTLEMENT_BANK_ROWS_SQL)).toHaveLength(2);
  const unread = await reviewCardSettingAutomation({ grant, sql: read(1, []) });
  expect(unread).toMatchObject({ ok: true, review: { totals: { wouldAccept: 0, blocked: 1 } } });
  if (unread.ok) expect(unread.review.totals.blockers.debit_identity_not_admitted).toBe(1);
});
