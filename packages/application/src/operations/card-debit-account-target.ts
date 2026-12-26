// The planner of the per-card debit account setting kinds (ADR 0139, CORE
// 0126). A plan pins the card's subject, `card-debit-account:<card account>`:
// the number of setting rows that name the card, so any other record, end or
// withdrawal of that card between plan and commit writes nothing.
//
// What a record is checked against, here and again by the table's triggers:
//
// - the card is a resolved card account of a card source (`CARD_SETTING_ISSUING_CURRENCY`);
// - the bank account is a resolved deposit account whose references state no
//   other currency than the card's issuing currency;
// - its period overlaps no live setting of the same card.
//
// A record also applies the owner default (ADR 0082) to the card account
// (`liable_party`) and the bank account (`beneficial_owner`) where ADR 0082's
// own checks pass on every current mapping of that account: no ownership
// claim of either role recorded on it, no contradiction touching it, and a
// mapping role and status the owner-default scope admits
// (`cardSettingOwnerDefaults`). The plan pins `ownership:<role>|<account>` for
// each side it applies, and the commit judges the same checks again inside the
// reservation (`cardSettingOwnerDefaultGuard`). A side that fails a check is
// left as it is: a recorded judgement always wins (ADR 0139, amendment of
// 2026-12-12).
//
// Counts and identifiers only; no account label enters the plan.
import type { CardOwnershipRole } from "../../../domain/src/card-ownership-review.ts";
import { OWNER_DEFAULT_PARTY } from "../../../domain/src/ownership-declaration.ts";
import { ownershipRevisionRef } from "../../../domain/src/ownership-review.ts";
import {
  OWNERSHIP_DECLARATION_CONTEXT_SQL,
  ownershipDeclarationBlockers,
  ownershipDeclarationContextBinds,
  type OwnershipDeclarationContext,
} from "../../../read-model/src/ownership-declaration.ts";
import {
  CARD_SETTING_BANK_ROLES,
  CARD_SETTING_BANK_STATUSES,
  CARD_SETTING_CARD_ROLES,
  CARD_SETTING_CARD_STATUSES,
  CARD_SETTING_ISSUING_CURRENCY,
  cardDebitAccountSubject,
  isCardSettingSource,
  settingPeriodsOverlap,
  type CardDebitAccountEndPayload,
  type CardDebitAccountRecordPayload,
  type CardDebitAccountSettingKind,
  type CardDebitAccountWithdrawPayload,
} from "../../../domain/src/card-debit-account-setting.ts";
import { referenceCurrency } from "../../../domain/src/card-debit-account.ts";
import type { ChangePayload, CommandStore, CommitGuard, PlanTarget } from "../command/contract.ts";
import { commandError, type CommandResult } from "../command/errors.ts";
import type { ResolvedPlan } from "./targets.ts";

/**
 * The current mappings onto one account entity (`?1`), with the role each
 * mapping's plan gave it: the rule revision's recorded role
 * (`account_mapping_roles`, CORE 0117), or for a manual revision the newest
 * role recorded for a rule revision of the same reference onto the same
 * entity, else the entity's own (the ownership declaration's reading,
 * packages/read-model/src/ownership-declaration.ts). Bounded: an entity
 * maps a handful of references.
 */
const CARD_SETTING_ACCOUNT_SQL = `SELECT sa.source_id,sa.reference_json,m.status,
 coalesce((SELECT r.role FROM account_mappings p JOIN account_mapping_roles r ON r.account_mapping_id=p.id
   WHERE p.source_account_id=m.source_account_id AND p.account_id=m.account_id
    AND (p.id=m.id OR m.method='manual')
   ORDER BY p.revision DESC LIMIT 1),a.role) AS role
FROM accounts a JOIN current_account_mappings m ON m.account_id=a.id
JOIN source_accounts sa ON sa.id=m.source_account_id
WHERE a.id=?1 AND a.status<>'unresolved' ORDER BY sa.source_id,sa.id LIMIT 100`;

/** The live settings of one card (`?1`), oldest first. */
const CARD_SETTING_LIVE_SQL = `SELECT setting_id,revision,bank_account_id,valid_from,valid_to
FROM current_card_debit_account_settings WHERE card_account_id=?1 ORDER BY valid_from,setting_id`;

/** The sources the card (`?1`) and the bank account (`?2`) are mapped from. */
const CARD_SETTING_SCOPES_SQL = `SELECT DISTINCT sa.source_id AS scope
FROM current_account_mappings m JOIN source_accounts sa ON sa.id=m.source_account_id
WHERE m.account_id IN (?1,?2) ORDER BY 1 LIMIT 50`;

/** The card's setting rows (`?1`): its expected revision. */
const CARD_SETTING_REVISION_SQL = `SELECT count(*) AS revision
FROM card_debit_account_settings WHERE card_account_id=?1`;

/** One setting's newest row (`?1` the setting id), live or withdrawn. */
export const CARD_SETTING_HEAD_SQL = `SELECT setting_id,revision,action,card_account_id,bank_account_id,valid_from,valid_to
FROM card_debit_account_settings WHERE setting_id=?1 ORDER BY revision DESC LIMIT 1`;

/** The references currently mapped onto one account (`?1`); past 100 none is judged. */
const CARD_SETTING_MAPPINGS_SQL = `SELECT source_account_id FROM current_account_mappings
WHERE account_id=?1 ORDER BY source_account_id LIMIT 101`;

/** The `ownership:<role>|<account>` revision: relations of the role (`?1`) on the account (`?2`). */
const OWNERSHIP_ROLE_REVISION_SQL = `SELECT count(*) AS revision FROM entity_relations
WHERE kind=?1 AND from_ref IN (?2,'account:'||?2)`;

/** The most references one account may map for a record to judge its owner default. */
const OWNER_DEFAULT_MAPPINGS_MAX = 100;

/** One side of a record's owner default (ADR 0082). */
export interface CardSettingOwnerDefault {
  role: CardOwnershipRole;
  accountId: string;
  /** `ownership:<role>|<account>`'s current revision. */
  revision: number;
  /** Every current mapping, each judged; empty or past the bound: not applied. */
  sourceAccountIds: string[];
  /** ADR 0082's closed codes, deduplicated; empty: the default applies. */
  blockers: string[];
}

/**
 * The owner default each side of a record would apply: the card account as
 * `liable_party`, the bank account as `beneficial_owner`. ADR 0082's checks
 * (`ownershipDeclarationBlockers`) run once per current mapping of the
 * account, so a reference outside the owner-default scope, a claim of either
 * role or a contradiction on any of them leaves the side as it is.
 */
export async function cardSettingOwnerDefaults(
  store: Pick<CommandStore, "all" | "first">,
  cardAccountId: string,
  bankAccountId: string,
): Promise<CardSettingOwnerDefault[]> {
  const sides: [CardOwnershipRole, string][] = [
    ["liable_party", cardAccountId],
    ["beneficial_owner", bankAccountId],
  ];
  const out: CardSettingOwnerDefault[] = [];
  for (const [role, accountId] of sides) {
    const mappings = (
      await store.all<{ source_account_id: string }>(CARD_SETTING_MAPPINGS_SQL, [accountId])
    ).map((row) => row.source_account_id);
    const blockers = new Set<string>();
    if (mappings.length === 0 || mappings.length > OWNER_DEFAULT_MAPPINGS_MAX)
      blockers.add("single_account_scope_unconfirmed");
    else
      for (const sourceAccountId of mappings) {
        const context = await store.first<OwnershipDeclarationContext>(
          OWNERSHIP_DECLARATION_CONTEXT_SQL,
          ownershipDeclarationContextBinds(accountId, sourceAccountId, [], role, "owner-default"),
        );
        for (const code of context
          ? ownershipDeclarationBlockers(context)
          : ["single_account_scope_unconfirmed"])
          blockers.add(code);
      }
    const revision =
      (await store.first<{ revision: number }>(OWNERSHIP_ROLE_REVISION_SQL, [role, accountId]))
        ?.revision ?? 0;
    out.push({
      role,
      accountId,
      revision,
      sourceAccountIds: mappings.length > OWNER_DEFAULT_MAPPINGS_MAX ? [] : mappings,
      blockers: [...blockers].sort(),
    });
  }
  return out;
}

/**
 * The commit's term for the sides a record applies, judged inside the
 * reservation: each account still maps exactly the references the writer
 * judged at commit and each of them still passes ADR 0082's checks. The plan's
 * `ownership:<role>|<account>` pin covers a claim of the same role; this
 * covers the other role, a contradiction and a remapping.
 */
export function cardSettingOwnerDefaultGuard(
  sides: readonly CardSettingOwnerDefault[],
): CommitGuard | null {
  if (sides.length === 0) return null;
  const terms: string[] = [];
  const binds: unknown[] = [];
  for (const side of sides) {
    terms.push(
      `(SELECT count(*) FROM current_account_mappings WHERE account_id=?)=?`,
      `(SELECT count(*) FROM current_account_mappings WHERE account_id=? AND source_account_id IN (SELECT value FROM json_each(?)))=?`,
    );
    binds.push(
      side.accountId,
      side.sourceAccountIds.length,
      side.accountId,
      JSON.stringify(side.sourceAccountIds),
      side.sourceAccountIds.length,
    );
    for (const sourceAccountId of side.sourceAccountIds) {
      terms.push(
        `NOT EXISTS(SELECT 1 FROM (${OWNERSHIP_DECLARATION_CONTEXT_SQL}) WHERE ownership_claims<>0 OR contrary_claims<>0 OR single_account_scope<>1)`,
      );
      binds.push(
        ...ownershipDeclarationContextBinds(
          side.accountId,
          sourceAccountId,
          [],
          side.role,
          "owner-default",
        ),
      );
    }
  }
  return { sql: terms.join(" AND "), binds };
}

interface AccountRow {
  source_id: string;
  reference_json: string;
  status: string;
  role: string;
}
interface LiveRow {
  setting_id: string;
  revision: number;
  bank_account_id: string;
  valid_from: string;
  valid_to: string | null;
}
export interface SettingHeadRow extends LiveRow {
  action: "record" | "end" | "withdraw";
  card_account_id: string;
}

/** The single text of a reference key (`["smbc-bank:ordinary-yen"]`), else null. */
function referenceText(json: string): string | null {
  try {
    const key: unknown = JSON.parse(json);
    return Array.isArray(key) && key.length === 1 && typeof key[0] === "string" ? key[0] : null;
  } catch {
    return null;
  }
}

/** Why a record's accounts cannot carry a setting, or the card's source. */
export async function cardSettingAccounts(
  store: Pick<CommandStore, "all">,
  cardAccountId: string,
  bankAccountId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const card = await store.all<AccountRow>(CARD_SETTING_ACCOUNT_SQL, [cardAccountId]);
  const cardRows = card.filter(
    (row) =>
      isCardSettingSource(row.source_id) &&
      (CARD_SETTING_CARD_ROLES as readonly string[]).includes(row.role) &&
      (CARD_SETTING_CARD_STATUSES as readonly string[]).includes(row.status),
  );
  const sources = [...new Set(cardRows.map((row) => row.source_id))];
  // A card entity is one source's; one mapped from two card sources is not
  // a card this setting can name.
  if (sources.length !== 1) return { ok: false, reason: "card_account_not_card" };
  const issuing =
    CARD_SETTING_ISSUING_CURRENCY[sources[0] as keyof typeof CARD_SETTING_ISSUING_CURRENCY];
  const bank = await store.all<AccountRow>(CARD_SETTING_ACCOUNT_SQL, [bankAccountId]);
  const bankRows = bank.filter(
    (row) =>
      (CARD_SETTING_BANK_ROLES as readonly string[]).includes(row.role) &&
      (CARD_SETTING_BANK_STATUSES as readonly string[]).includes(row.status),
  );
  if (bankRows.length === 0) return { ok: false, reason: "bank_account_not_deposit" };
  // A reference that states a currency states the account's; none may differ
  // from the card's issuing currency. One that states none (SBI Shinsei) is
  // not read as any currency.
  for (const row of bankRows) {
    const reference = referenceText(row.reference_json);
    const currency = reference === null ? null : referenceCurrency(row.source_id, reference);
    if (currency !== null && currency !== issuing)
      return { ok: false, reason: "bank_account_currency_differs" };
  }
  return { ok: true };
}

export async function cardDebitAccountSettingPlan(
  store: CommandStore,
  kind: CardDebitAccountSettingKind,
  payload: ChangePayload,
): Promise<CommandResult<{ resolved: ResolvedPlan }>> {
  let cardAccountId: string;
  let period: { validFrom: string; validTo: string | null } | null;
  let settingId: string | null = null;
  let bankAccountId: string;
  let ownerDefaults: CardSettingOwnerDefault[] = [];
  if (kind === "card-debit-account.record") {
    const record = payload as CardDebitAccountRecordPayload;
    cardAccountId = record.cardAccountId;
    bankAccountId = record.bankAccountId;
    period = { validFrom: record.validFrom, validTo: record.validTo };
    const accounts = await cardSettingAccounts(store, cardAccountId, bankAccountId);
    if (!accounts.ok)
      return commandError("needs_scope_resolution", [
        cardDebitAccountSubject(cardAccountId),
        accounts.reason,
      ]);
    ownerDefaults = (await cardSettingOwnerDefaults(store, cardAccountId, bankAccountId)).filter(
      (side) => side.blockers.length === 0,
    );
  } else {
    const named = payload as CardDebitAccountEndPayload | CardDebitAccountWithdrawPayload;
    settingId = named.settingId;
    const head = await store.first<SettingHeadRow>(CARD_SETTING_HEAD_SQL, [settingId]);
    if (!head) return commandError("target_missing", [`card-debit-account-setting:${settingId}`]);
    if (head.action === "withdraw")
      return commandError("stale_context", [`card-debit-account-setting:${settingId}`]);
    cardAccountId = head.card_account_id;
    bankAccountId = head.bank_account_id;
    if (kind === "card-debit-account.end") {
      const validTo = (payload as CardDebitAccountEndPayload).validTo;
      if (validTo < head.valid_from || validTo === head.valid_to)
        return commandError("invalid_command", [`card-debit-account-setting:${settingId}`]);
      period = { validFrom: head.valid_from, validTo };
    } else period = null;
  }
  const subjectRef = cardDebitAccountSubject(cardAccountId);
  const live = await store.all<LiveRow>(CARD_SETTING_LIVE_SQL, [cardAccountId]);
  if (period !== null) {
    const overlapping = live.find(
      (row) =>
        row.setting_id !== settingId &&
        settingPeriodsOverlap(period, { validFrom: row.valid_from, validTo: row.valid_to }),
    );
    if (overlapping)
      return commandError("needs_scope_resolution", [
        subjectRef,
        "setting_overlaps",
        `card-debit-account-setting:${overlapping.setting_id}`,
      ]);
  }
  const revision =
    (await store.first<{ revision: number }>(CARD_SETTING_REVISION_SQL, [cardAccountId]))
      ?.revision ?? 0;
  const scopes = (
    await store.all<{ scope: string }>(CARD_SETTING_SCOPES_SQL, [cardAccountId, bankAccountId])
  ).map((row) => row.scope);
  const target: PlanTarget = {
    subjectRef,
    currentRevision: revision,
    currentTargetRef: settingId === null ? null : `card-debit-account-setting:${settingId}`,
    proposedTargetRef:
      kind === "card-debit-account.withdraw" ? "withdrawn" : `account:${bankAccountId}`,
  };
  // The owner default each side applies, pinned at the revision judged.
  const ownershipTargets: PlanTarget[] = ownerDefaults.map((side) => ({
    subjectRef: ownershipRevisionRef(side.role, side.accountId),
    currentRevision: side.revision,
    currentTargetRef: null,
    proposedTargetRef: OWNER_DEFAULT_PARTY,
  }));
  const targets = [target, ...ownershipTargets];
  const applies = ownershipTargets.length > 0;
  const liveAfter =
    live.length +
    (kind === "card-debit-account.record" ? 1 : 0) -
    (kind === "card-debit-account.withdraw" ? 1 : 0);
  return {
    ok: true,
    resolved: {
      targets,
      expectedRevisions: Object.fromEntries(
        targets.map((planned) => [planned.subjectRef, planned.currentRevision]),
      ),
      simulation: {
        kind,
        targets,
        // The card's live settings before and after.
        before: { attributedObservations: 0, relations: live.length },
        after: { attributedObservations: 0, relations: liveAfter },
        invalidations: [
          "read-model:card-debit-accounts",
          ...(applies
            ? ["read-model:relations", "read-model:card-settlements", "review:card-ownership"]
            : []),
        ],
        affectedScopes: scopes,
        affectedParseRuns: 0,
        // No projection reads a setting: the row closes as soon as it is
        // dispatched, so the receipt is published. An owner default is an
        // ownership relation, dispatched as the ownership review's is.
        outboxTargets: applies ? ["identity-projection"] : ["agent-notify"],
      },
    },
  };
}
