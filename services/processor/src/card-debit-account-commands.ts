// The per-card debit account setting commands' writes (ADR 0139, CORE 0126),
// planned for the change lifecycle's commit batch:
//
//   decision_operations row → decision revision of the setting
//   (`card-debit-account-setting:<id>`) → the setting row.
//
// Every statement is joined to the commit's guard, so nothing is written
// unless this operation's receipt was reserved, and the reservation holds
// only while the card's expected revision (`card-debit-account:<card>`) is
// the one the plan read. The table's own triggers refuse a broken revision
// chain, a decision that is not this row's, and an overlap, so a commit that
// raced past the plan's checks rolls back whole.
import {
  commandKey,
  type MutationPlanner,
  type PreparedWrite,
} from "../../../packages/application/src/command/contract.ts";
import {
  CARD_SETTING_HEAD_SQL,
  cardSettingAccounts,
  type SettingHeadRow,
} from "../../../packages/application/src/operations/card-debit-account-target.ts";
import {
  cardDebitAccountSettingDecisionSubject,
  cardDebitAccountSubject,
  isCardDebitAccountSettingKind,
  type CardDebitAccountEndPayload,
  type CardDebitAccountRecordPayload,
  type CardDebitAccountWithdrawPayload,
} from "../../../packages/domain/src/card-debit-account-setting.ts";

/** The decision each kind records about the setting. */
const DECISION_KIND = {
  "card-debit-account.record": "accept",
  "card-debit-account.end": "supersede",
  "card-debit-account.withdraw": "reject",
} as const;

export const cardDebitAccountSettingMutation: MutationPlanner = async (input) => {
  const { store, plan, principal, operationId, now, guard } = input;
  if (!isCardDebitAccountSettingKind(plan.kind)) return null;
  let row: {
    settingId: string;
    revision: number;
    action: "record" | "end" | "withdraw";
    cardAccountId: string;
    bankAccountId: string;
    validFrom: string;
    validTo: string | null;
  };
  if (plan.kind === "card-debit-account.record") {
    const payload = plan.payload as CardDebitAccountRecordPayload;
    // The accounts are judged again: a remapping since the plan would
    // otherwise store a setting about an account that is no longer a card
    // or a deposit. Overlap is the trigger's and the revision guard's.
    if (!(await cardSettingAccounts(store, payload.cardAccountId, payload.bankAccountId)).ok)
      return null;
    row = {
      settingId: await commandKey("cdas", [operationId]),
      revision: 1,
      action: "record",
      cardAccountId: payload.cardAccountId,
      bankAccountId: payload.bankAccountId,
      validFrom: payload.validFrom,
      validTo: payload.validTo,
    };
  } else {
    const payload = plan.payload as CardDebitAccountEndPayload | CardDebitAccountWithdrawPayload;
    const head = await store.first<SettingHeadRow>(CARD_SETTING_HEAD_SQL, [payload.settingId]);
    if (!head || head.action === "withdraw") return null;
    const end = plan.kind === "card-debit-account.end";
    row = {
      settingId: head.setting_id,
      revision: head.revision + 1,
      action: end ? "end" : "withdraw",
      cardAccountId: head.card_account_id,
      bankAccountId: head.bank_account_id,
      validFrom: head.valid_from,
      validTo: end ? (payload as CardDebitAccountEndPayload).validTo : head.valid_to,
    };
  }
  const expected = plan.expectedRevisions[cardDebitAccountSubject(row.cardAccountId)];
  if (expected === undefined) return null;
  const decisionId = await commandKey("dr", ["card-debit-account", operationId]);
  const result = {
    settingId: row.settingId,
    action: row.action,
    revision: row.revision,
    cardAccountId: row.cardAccountId,
    bankAccountId: row.bankAccountId,
    validFrom: row.validFrom,
    validTo: row.validTo,
    decisionRevisionId: decisionId,
  };
  const writes: PreparedWrite[] = [];
  const add = (sql: string, binds: unknown[]) =>
    writes.push({ sql: sql + " AND " + guard.sql, binds: [...binds, ...guard.binds] });
  add(
    `INSERT INTO decision_operations(operation_id,actor_id,actor_verification,action,payload_digest,result_json,created_at)
 SELECT ?,?,'server',?,?,?,? WHERE 1`,
    [operationId, principal.id, plan.kind, plan.planId, JSON.stringify(result), now],
  );
  add(
    `INSERT INTO decision_revisions(id,subject_kind,subject_ref,revision,decision_kind,method,actor_id,operation_id,reason,evidence_refs_json,previous_revision,created_at)
 SELECT ?,'relation',?,?,?,'manual',?,?,?,'[]',?,? WHERE 1`,
    [
      decisionId,
      cardDebitAccountSettingDecisionSubject(row.settingId),
      row.revision,
      DECISION_KIND[plan.kind],
      principal.id,
      operationId,
      plan.payload.reason,
      row.revision > 1 ? row.revision - 1 : null,
      now,
    ],
  );
  add(
    `INSERT INTO card_debit_account_settings(setting_id,revision,action,card_account_id,bank_account_id,valid_from,valid_to,decision_revision_id,created_at)
 SELECT ?,?,?,?,?,?,?,?,? WHERE 1`,
    [
      row.settingId,
      row.revision,
      row.action,
      row.cardAccountId,
      row.bankAccountId,
      row.validFrom,
      row.validTo,
      decisionId,
      now,
    ],
  );
  return { writes, decisionRevisionId: decisionId, result };
};
