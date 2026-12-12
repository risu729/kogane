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
  CARD_SETTING_AUTOMATION_READINESS_SQL,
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
            statement_key: "statement-a",
            bank_key: "debit-a",
            facts_json: JSON.stringify({ ...facts, ownership: "established-same" }),
            status: "proposed",
            created_at: "2099-01-11T00:00:00.000Z",
            statement_observation_id: 1,
            statement_parse_run_id: 1,
            bank_observation_id: 2,
            bank_parse_run_id: 2,
          },
        ] as T[]);
      if (sql === CARD_SETTING_AUTOMATION_READINESS_SQL) {
        expect(args).toEqual([JSON.stringify(["cs_a"])]);
        return Promise.resolve([
          {
            id: "cs_a",
            statement_current: 1,
            bank_current: 1,
            ownership_current: 1,
            allocation_available: 1,
            claim_available: claim,
          },
        ] as T[]);
      }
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

test("readiness is read for each pair's newest undecided candidate first, and for the pair's older ones only when it is not current", async () => {
  const amount = exactQuantity("JPY", integerDecimal(3000));
  const date = {
    kind: "local-date" as const,
    value: "2099-01-10",
    zone: "Asia/Tokyo",
    basis: "provider" as const,
  };
  const facts = (statement: number) =>
    cardSettlementCandidate(
      {
        ref: { kind: "balance", id: `balance:${String(statement)}`, revision: "parse_run:1" },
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
  // Three captures of one pair, newest first, each on its own statement capture and on one
  // debit capture; `current` names those whose statement flag says current, `debitCurrent`
  // whether the debit capture is.
  const store = (current: ReadonlySet<string>, debitCurrent = true) => {
    const reads: string[][] = [];
    const sql: SqlExecutor = {
      first: <T>(): Promise<T | null> => Promise.reject(new Error("unexpected keyed read")),
      all: <T>(text: string, args: readonly unknown[]): Promise<T[]> => {
        if (text === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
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
        if (text === CARD_SETTING_AUTOMATION_SWEEP_SQL)
          return Promise.resolve([{ clean: 1 }] as T[]);
        if (text === CARD_SETTING_AUTOMATION_CANDIDATES_SQL)
          return Promise.resolve(
            ["cs_3", "cs_2", "cs_1"].map((id, n) => ({
              id,
              statement_key: "statement-a",
              bank_key: "debit-a",
              facts_json: JSON.stringify({ ...facts(3 - n), ownership: "established-same" }),
              status: "proposed",
              created_at: `2099-01-1${String(3 - n)}T00:00:00.000Z`,
              statement_observation_id: 3 - n,
              statement_parse_run_id: 1,
              bank_observation_id: 2,
              bank_parse_run_id: 2,
            })) as T[],
          );
        if (text === CARD_SETTING_AUTOMATION_READINESS_SQL) {
          const ids = JSON.parse(args[0] as string) as string[];
          reads.push(ids);
          return Promise.resolve(
            ids.map((id) => ({
              id,
              statement_current: current.has(id) ? 1 : 0,
              bank_current: debitCurrent ? 1 : 0,
              ownership_current: 1,
              allocation_available: 1,
              claim_available: 1,
            })) as T[],
          );
        }
        // The debit rows the ADR 0054 check reads: an SBI Shinsei row it admits by its provider id.
        if (text === CARD_SETTLEMENT_BANK_ROWS_SQL) return Promise.resolve([] as T[]);
        return Promise.reject(new Error("unexpected read"));
      },
    };
    return { sql, reads };
  };
  const grant = {
    principal: "synthetic-reader",
    scopes: { sources: "*" as const, accounts: "*" as const },
    capabilities: ["records.read" as const],
    budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
  };
  // The newest is current: nothing older is read, and it stands for the pair.
  const fresh = store(new Set(["cs_3", "cs_2", "cs_1"]));
  const freshRead = await reviewCardSettingAutomation({ grant, sql: fresh.sql });
  expect(fresh.reads).toEqual([["cs_3"]]);
  if (!freshRead.ok) throw new Error("refused");
  expect(freshRead.review.totals.statements).toBe(1);
  // The newest is not current: the older ones are read, and the newest current one stands.
  const stale = store(new Set(["cs_2", "cs_1"]));
  const staleRead = await reviewCardSettingAutomation({ grant, sql: stale.sql });
  expect(stale.reads).toEqual([["cs_3"], ["cs_1", "cs_2"]]);
  if (!staleRead.ok) throw new Error("refused");
  expect(staleRead.review.totals.blockers.statement_changed).toBe(0);
  // None is current: the newest stands, stale.
  const none = store(new Set());
  const noneRead = await reviewCardSettingAutomation({ grant, sql: none.sql });
  expect(none.reads).toEqual([["cs_3"], ["cs_1", "cs_2"]]);
  if (!noneRead.ok) throw new Error("refused");
  expect(noneRead.review.totals.blockers.statement_changed).toBe(1);
  // The newest's debit capture is stale, and every older candidate cites it: none is read.
  const debit = store(new Set(["cs_3", "cs_2", "cs_1"]), false);
  const debitRead = await reviewCardSettingAutomation({ grant, sql: debit.sql });
  expect(debit.reads).toEqual([["cs_3"]]);
  if (!debitRead.ok) throw new Error("refused");
  expect(debitRead.review.totals.blockers.bank_debit_changed).toBe(1);
});

test("on random stores the readiness it reads gives the answer reading every candidate's would", async () => {
  // A seeded generator: the same stores on every run.
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % n;
  };
  const date = {
    kind: "local-date" as const,
    value: "2099-01-10",
    zone: "Asia/Tokyo",
    basis: "provider" as const,
  };
  const amount = exactQuantity("JPY", integerDecimal(3000));
  const admittedRow = {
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
  const grant = {
    principal: "synthetic-reader",
    scopes: { sources: "*" as const, accounts: "*" as const },
    capabilities: ["records.read" as const],
    budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
  };
  const decided = ["proposed", "proposed", "proposed", "accepted", "rejected", "withdrawn"];
  const undecided = ["proposed", "proposed", "proposed", "proposed", "proposed", "rejected"];
  let laterReads = 0;
  let accepted = 0;
  for (let store = 0; store < 300; store++) {
    // Dense pairs (one period, two bank keys) so that later reads, shared stale
    // captures and current accepted candidates all occur.
    // Half the stores settle nothing, so that statements can be accepted.
    const statuses = next(2) === 0 ? decided : undecided;
    const rows = Array.from({ length: 1 + next(40) }, (_, n) => {
      // A null account id whose source account equals another candidate's account id.
      const card = ["card-a", "card-b", null][next(3)]!;
      const statementCapture = next(6);
      const facts = cardSettlementCandidate(
        {
          ref: {
            kind: "balance",
            id: `balance:${String(statementCapture)}`,
            revision: "parse_run:1",
          },
          sourceId: "vpass",
          sourceAccount: card ?? "card-a",
          accountId: card,
          ownerRef: "party:a",
          amount,
          paymentDate: date,
          period: "2099-01",
        },
        {
          ref: { kind: "transaction", id: "transaction:2", revision: "parse_run:2" },
          sourceId: "sbi-shinsei-bank",
          sourceAccount: "sbi-shinsei:000000000000001",
          accountId: ["bank-a", "bank-b"][next(2)]!,
          ownerRef: "party:a",
          amount,
          occurred: date,
        },
        ["ownership:synthetic"],
      )!;
      return {
        id: `cs_${String(n).padStart(2, "0")}`,
        bank_key: `debit-${String(next(2))}`,
        facts_json: JSON.stringify({ ...facts, ownership: "established-same" }),
        status: statuses[next(statuses.length)]!,
        created_at: `2099-03-01T00:00:${String(59 - n).padStart(2, "0")}.000Z`,
        statement_observation_id: statementCapture,
        statement_parse_run_id: 1,
        bank_observation_id: 10 + next(6),
        bank_parse_run_id: 2,
        // Any candidate can share its statement key with any other: the
        // statement each stands for then follows the key's newest resolved one.
        statement_key: `statement-${String(next(3))}`,
      };
    });
    // Each currency flag a function of its capture; the others per candidate.
    const statementCurrent = new Map<string, number>();
    const debitCurrent = new Map<number, number>();
    const flags = new Map(
      rows.map((row) => {
        const accountId = (
          JSON.parse(row.facts_json) as { statement: { accountId: string | null } }
        ).statement.accountId;
        const statementKey = JSON.stringify([row.statement_observation_id, accountId]);
        if (!statementCurrent.has(statementKey))
          statementCurrent.set(statementKey, next(3) > 0 ? 1 : 0);
        if (!debitCurrent.has(row.bank_observation_id))
          debitCurrent.set(row.bank_observation_id, next(3) > 0 ? 1 : 0);
        return [
          row.id,
          {
            id: row.id,
            statement_current: statementCurrent.get(statementKey)!,
            bank_current: debitCurrent.get(row.bank_observation_id)!,
            ownership_current: next(4) > 0 ? 1 : 0,
            allocation_available: next(4) > 0 ? 1 : 0,
            claim_available: next(4) > 0 ? 1 : 0,
          },
        ];
      }),
    );
    let reads = 0;
    const sql: SqlExecutor = {
      first: <T>(): Promise<T | null> => Promise.reject(new Error("unexpected keyed read")),
      all: <T>(text: string, args: readonly unknown[]): Promise<T[]> => {
        if (text === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
          // Every other store sets only card-a's account, so that card-b's
          // candidates compete without being assessed.
          return Promise.resolve(
            (store % 2 === 0 ? ["card-a", "card-b"] : ["card-a"]).map((card) => ({
              setting_id: `cdas_${card}`,
              action: "record",
              card_account_id: card,
              bank_account_id: "bank-a",
              valid_from: "2099-01-01",
              valid_to: null,
            })) as T[],
          );
        if (text === CARD_SETTING_AUTOMATION_SWEEP_SQL)
          return Promise.resolve([{ clean: 1 }] as T[]);
        if (text === CARD_SETTING_AUTOMATION_CANDIDATES_SQL) return Promise.resolve(rows as T[]);
        if (text === CARD_SETTING_AUTOMATION_READINESS_SQL) {
          reads += 1;
          return Promise.resolve(
            (JSON.parse(args[0] as string) as string[]).map((id) => flags.get(id)!) as T[],
          );
        }
        // Every debit row one the acceptance writer admits, so that statements
        // can be accepted and the chosen candidate shows.
        if (text === CARD_SETTLEMENT_BANK_ROWS_SQL)
          return Promise.resolve(
            (JSON.parse(args[0] as string) as string[]).map((id) => ({
              ...admittedRow,
              candidate_id: id,
            })) as T[],
          );
        return Promise.reject(new Error("unexpected read"));
      },
    };
    const needed = await reviewCardSettingAutomation({ grant, sql });
    if (reads > 1) laterReads += 1;
    if (needed.ok) accepted += needed.review.totals.wouldAccept;
    const every = await reviewCardSettingAutomation({ grant, sql, readiness: "every" });
    expect(needed).toEqual(every);
  }
  // The later reads were exercised, not only each pair's newest candidate, and
  // statements were accepted, so the candidate each one is accepted by shows.
  expect(laterReads).toBeGreaterThan(30);
  expect(accepted).toBeGreaterThan(10);
});

test("a current accepted candidate of another statement competes even when that pair's newest proposed one is stale", async () => {
  const amount = exactQuantity("JPY", integerDecimal(3000));
  const date = {
    kind: "local-date" as const,
    value: "2099-01-10",
    zone: "Asia/Tokyo",
    basis: "provider" as const,
  };
  const facts = (card: string) =>
    cardSettlementCandidate(
      {
        ref: { kind: "balance", id: "balance:1", revision: "parse_run:1" },
        sourceId: "vpass",
        sourceAccount: `vpass:${card}`,
        accountId: card,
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
  // card-b's statement: its newest proposed candidate is stale, an older accepted one is
  // current, on the same debit as card-a's only candidate.
  const rows = [
    ["cs_a", "card-a", "proposed", 1],
    ["cs_b_new", "card-b", "proposed", 2],
    ["cs_b_old", "card-b", "accepted", 3],
  ].map(([id, card, status, capture]) => ({
    id,
    statement_key: `statement-${String(card)}`,
    bank_key: "debit-a",
    facts_json: JSON.stringify({ ...facts(card as string), ownership: "established-same" }),
    status,
    created_at: `2099-01-1${String(capture)}T00:00:00.000Z`,
    statement_observation_id: capture,
    statement_parse_run_id: 1,
    bank_observation_id: 10,
    bank_parse_run_id: 2,
  }));
  const sql: SqlExecutor = {
    first: <T>(): Promise<T | null> => Promise.reject(new Error("unexpected keyed read")),
    all: <T>(text: string, args: readonly unknown[]): Promise<T[]> => {
      if (text === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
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
      if (text === CARD_SETTING_AUTOMATION_SWEEP_SQL) return Promise.resolve([{ clean: 1 }] as T[]);
      if (text === CARD_SETTING_AUTOMATION_CANDIDATES_SQL) return Promise.resolve(rows as T[]);
      if (text === CARD_SETTING_AUTOMATION_READINESS_SQL)
        return Promise.resolve(
          (JSON.parse(args[0] as string) as string[]).map((id) => ({
            id,
            statement_current: id === "cs_b_new" ? 0 : 1,
            bank_current: 1,
            ownership_current: 1,
            allocation_available: 1,
            claim_available: 1,
          })) as T[],
        );
      if (text === CARD_SETTLEMENT_BANK_ROWS_SQL) return Promise.resolve([] as T[]);
      return Promise.reject(new Error("unexpected read"));
    },
  };
  const grant = {
    principal: "synthetic-reader",
    scopes: { sources: "*" as const, accounts: "*" as const },
    capabilities: ["records.read" as const],
    budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
  };
  const read = await reviewCardSettingAutomation({ grant, sql });
  if (!read.ok) throw new Error("refused");
  expect(read.review.totals.blockers.debit_has_multiple_statements).toBe(1);
  expect(await reviewCardSettingAutomation({ grant, sql, readiness: "every" })).toEqual(read);
});

test.each([
  { where: "the same statement key as", unresolvedKey: "statement-a", others: 0 },
  { where: "another statement key than", unresolvedKey: "statement-other", others: 1 },
])(
  "a candidate proposed before its card account was resolved, on $where the resolved one, counts $others other statements",
  async ({ unresolvedKey, others }) => {
    const amount = exactQuantity("JPY", integerDecimal(3000));
    const date = {
      kind: "local-date" as const,
      value: "2099-01-10",
      zone: "Asia/Tokyo",
      basis: "provider" as const,
    };
    const facts = (accountId: string | null) =>
      cardSettlementCandidate(
        {
          ref: { kind: "balance", id: "balance:1", revision: "parse_run:1" },
          sourceId: "vpass",
          sourceAccount: "vpass:card-a",
          accountId,
          ownerRef: accountId === null ? null : "party:a",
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
    // The same capture of one statement, proposed while its account was not
    // resolved (and so never acceptable), then again once it was; both current.
    const rows = [
      ["cs_resolved", "card-a", "statement-a", 2],
      ["cs_unresolved", null, unresolvedKey, 1],
    ].map(([id, card, key, order]) => ({
      id,
      statement_key: key,
      bank_key: "debit-a",
      facts_json: JSON.stringify({
        ...facts(card as string | null),
        ownership: "established-same",
      }),
      status: "proposed",
      created_at: `2099-01-1${String(order)}T00:00:00.000Z`,
      statement_observation_id: 1,
      statement_parse_run_id: 1,
      bank_observation_id: 10,
      bank_parse_run_id: 2,
    }));
    const sql: SqlExecutor = {
      first: <T>(): Promise<T | null> => Promise.reject(new Error("unexpected keyed read")),
      all: <T>(text: string, args: readonly unknown[]): Promise<T[]> => {
        if (text === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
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
        if (text === CARD_SETTING_AUTOMATION_SWEEP_SQL)
          return Promise.resolve([{ clean: 1 }] as T[]);
        if (text === CARD_SETTING_AUTOMATION_CANDIDATES_SQL) return Promise.resolve(rows as T[]);
        if (text === CARD_SETTING_AUTOMATION_READINESS_SQL)
          return Promise.resolve(
            (JSON.parse(args[0] as string) as string[]).map((id) => ({
              id,
              statement_current: 1,
              bank_current: 1,
              ownership_current: id === "cs_resolved" ? 1 : 0,
              allocation_available: 1,
              claim_available: 1,
            })) as T[],
          );
        if (text === CARD_SETTLEMENT_BANK_ROWS_SQL) return Promise.resolve([] as T[]);
        return Promise.reject(new Error("unexpected read"));
      },
    };
    const grant = {
      principal: "synthetic-reader",
      scopes: { sources: "*" as const, accounts: "*" as const },
      capabilities: ["records.read" as const],
      budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
    };
    const read = await reviewCardSettingAutomation({ grant, sql });
    if (!read.ok) throw new Error("refused");
    expect(read.review.totals.statements).toBe(1);
    expect(read.review.totals.assessed).toBe(1);
    expect(read.review.totals.blockers.debit_has_multiple_statements).toBe(others);
    expect(await reviewCardSettingAutomation({ grant, sql, readiness: "every" })).toEqual(read);
  },
);

test.each([
  {
    rejected: "the candidate proposed before the account was resolved",
    resolved: "proposed",
    unresolved: "rejected",
    others: 1,
  },
  {
    rejected: "the candidate proposed after the account was resolved",
    resolved: "rejected",
    unresolved: "proposed",
    others: 0,
  },
])(
  "a decision on $rejected of a competing statement leaves $others other statements",
  async ({ resolved, unresolved, others }) => {
    const amount = exactQuantity("JPY", integerDecimal(3000));
    const date = {
      kind: "local-date" as const,
      value: "2099-01-10",
      zone: "Asia/Tokyo",
      basis: "provider" as const,
    };
    const facts = (sourceAccount: string, accountId: string | null) =>
      cardSettlementCandidate(
        {
          ref: { kind: "balance", id: "balance:1", revision: "parse_run:1" },
          sourceId: "vpass",
          sourceAccount,
          accountId,
          ownerRef: accountId === null ? null : "party:a",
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
    // card-a's statement, current, on the debit card-b's statement also matches:
    // one of its two candidates (from before and after its account was resolved)
    // was rejected. Only a rejection of the resolved one retires the statement.
    const rows = [
      ["cs_a", "vpass:card-a", "card-a", "statement-a", resolved, 3],
      ["cs_b", "vpass:card-b", "card-b", "statement-b", "proposed", 2],
      ["cs_a_unresolved", "vpass:card-a", null, "statement-a", unresolved, 1],
    ].map(([id, sourceAccount, card, key, status, order]) => ({
      id,
      statement_key: key,
      bank_key: "debit-a",
      facts_json: JSON.stringify({
        ...facts(sourceAccount as string, card as string | null),
        ownership: "established-same",
      }),
      status,
      created_at: `2099-01-1${String(order)}T00:00:00.000Z`,
      statement_observation_id: order,
      statement_parse_run_id: 1,
      bank_observation_id: 10,
      bank_parse_run_id: 2,
    }));
    const sql: SqlExecutor = {
      first: <T>(): Promise<T | null> => Promise.reject(new Error("unexpected keyed read")),
      all: <T>(text: string, args: readonly unknown[]): Promise<T[]> => {
        if (text === CARD_DEBIT_ACCOUNT_SETTINGS_SQL)
          return Promise.resolve([
            {
              setting_id: "cdas_b",
              action: "record",
              card_account_id: "card-b",
              bank_account_id: "bank-a",
              valid_from: "2099-01-01",
              valid_to: null,
            },
          ] as T[]);
        if (text === CARD_SETTING_AUTOMATION_SWEEP_SQL)
          return Promise.resolve([{ clean: 1 }] as T[]);
        if (text === CARD_SETTING_AUTOMATION_CANDIDATES_SQL) return Promise.resolve(rows as T[]);
        if (text === CARD_SETTING_AUTOMATION_READINESS_SQL)
          return Promise.resolve(
            (JSON.parse(args[0] as string) as string[]).map((id) => ({
              id,
              statement_current: 1,
              bank_current: 1,
              ownership_current: id === "cs_a_unresolved" ? 0 : 1,
              allocation_available: 1,
              claim_available: 1,
            })) as T[],
          );
        if (text === CARD_SETTLEMENT_BANK_ROWS_SQL) return Promise.resolve([] as T[]);
        return Promise.reject(new Error("unexpected read"));
      },
    };
    const grant = {
      principal: "synthetic-reader",
      scopes: { sources: "*" as const, accounts: "*" as const },
      capabilities: ["records.read" as const],
      budget: { maxRows: 1000, maxProposalTargets: 1, maxExplainDepth: 6 },
    };
    const read = await reviewCardSettingAutomation({ grant, sql });
    if (!read.ok) throw new Error("refused");
    expect(read.review.totals.assessed).toBe(1);
    expect(read.review.totals.blockers.debit_has_multiple_statements).toBe(others);
    expect(await reviewCardSettingAutomation({ grant, sql, readiness: "every" })).toEqual(read);
  },
);
