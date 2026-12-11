// The planner of the per-card debit account setting kinds (ADR 0139, CORE
// 0126). A plan pins the card's subject, `card-debit-account:<card account>`:
// the number of setting rows that name the card, so any other record, end or
// withdrawal of that card between plan and commit writes nothing.
//
// What a record is checked against, here and again by the table's triggers:
//
// - the card is a resolved card account of a card source (Vpass or MyJCB);
// - the bank account is a resolved deposit account whose references state no
//   other currency than the card's issuing currency;
// - its period overlaps no live setting of the same card.
//
// Counts and identifiers only; no account label enters the plan.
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
import type { ChangePayload, CommandStore, PlanTarget } from "../command/contract.ts";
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
  const liveAfter =
    live.length +
    (kind === "card-debit-account.record" ? 1 : 0) -
    (kind === "card-debit-account.withdraw" ? 1 : 0);
  return {
    ok: true,
    resolved: {
      targets: [target],
      expectedRevisions: { [subjectRef]: revision },
      simulation: {
        kind,
        targets: [target],
        // The card's live settings before and after.
        before: { attributedObservations: 0, relations: live.length },
        after: { attributedObservations: 0, relations: liveAfter },
        invalidations: ["read-model:card-debit-accounts"],
        affectedScopes: scopes,
        affectedParseRuns: 0,
        // No projection reads a setting yet: the row closes as soon as it is
        // dispatched, so the receipt is published.
        outboxTargets: ["agent-notify"],
      },
    },
  };
}
