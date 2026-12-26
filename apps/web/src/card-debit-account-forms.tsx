// The forms that plan the owner's per-card debit account settings on the
// カード照合 page (ADR 0139): record a bank account for a period of payment due
// dates, end a live setting, or withdraw one that was wrong. Each form only
// makes a plan; the next screen (`/confirm/:planId`) approves and commits it,
// as every decision does (ADR 0081: the page and MCP share one service). The
// bank account choices are the read's own (`bankAccounts`), narrowed to the
// card's issuing currency as the planner checks it; the planner checks again.
//
// When the card provider's newest naming reading names one account (MyJCB's
// 「カード情報」), the record form offers it as a choice to make, never as a
// setting: four visible digits are unique only among the accounts Kogane
// collects.
import { useId, useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import type {
  CardDebitAccountCard,
  CardDebitAccountSetting,
  CardDebitBankAccount,
} from "../../../packages/application/src/query/card-debit-accounts.ts";
import {
  CARD_SETTING_ISSUING_CURRENCY,
  type CardSettingSource,
} from "../../../packages/domain/src/card-debit-account-setting.ts";
import { referenceCurrency } from "../../../packages/domain/src/card-debit-account.ts";
import { useFeatures } from "./api.ts";
import { BusyButton } from "./busy-button.tsx";
import { postCommand, StalePlanError, type ChangePlanView } from "./command-api.ts";
import { PlanRefusal, usePlanRefresh } from "./plan-refresh.tsx";
import { bankSourceLabel } from "./reconciliation-display.tsx";
import { navigate } from "./router.tsx";
import { Notice } from "./ui.tsx";

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const sameReference = (
  a: { bankSourceId: string; bankSourceAccount: string },
  b: { bankSourceId: string; bankSourceAccount: string },
) => a.bankSourceId === b.bankSourceId && a.bankSourceAccount === b.bankSourceAccount;

/** The bank accounts a card's setting can name: no reference states another currency. */
function bankChoices(
  sourceId: CardSettingSource,
  banks: readonly CardDebitBankAccount[],
): CardDebitBankAccount[] {
  const issuing = CARD_SETTING_ISSUING_CURRENCY[sourceId];
  return banks.filter((bank) =>
    bank.references.every((reference) => {
      const currency = referenceCurrency(reference.bankSourceId, reference.bankSourceAccount);
      return currency === null || currency === issuing;
    }),
  );
}

function bankText(bank: CardDebitBankAccount): string {
  const references = bank.references
    .map((reference) => `${bankSourceLabel(reference.bankSourceId)} ${reference.bankSourceAccount}`)
    .join("、");
  return `${bank.label}（${references}）`;
}

/**
 * The card's expected revision as the read shows it: the number of setting
 * rows that name the card, which is the sum of each setting's newest revision.
 */
const cardRevision = (settings: readonly CardDebitAccountSetting[]) =>
  settings.reduce((sum, setting) => sum + setting.revision, 0);

/** Plans one setting command and opens the confirmation; refuses a plan made on another revision. */
function useSettingPlan(cardAccountId: string, settings: readonly CardDebitAccountSetting[]) {
  const refresh = usePlanRefresh();
  return useMutation({
    ...refresh,
    mutationFn: async (input: { kind: string; payload: Record<string, unknown> }) => {
      const value = await postCommand<{ plan: ChangePlanView }>(
        "plan",
        { ...input, baseContextId: `card-debit-accounts:${cardAccountId}` },
        new AbortController().signal,
      );
      if (
        value.plan.expectedRevisions[`card-debit-account:${cardAccountId}`] !==
        cardRevision(settings)
      )
        throw new StalePlanError(
          "このカードの引落口座の設定が更新されています。表示を読み直すので、確認し直してください。",
        );
      return value.plan;
    },
    onSuccess: (plan) => navigate(`/confirm/${plan.planId}`),
  });
}

/** Whether the page may plan a setting for the card at all. */
export function useSettingFormsEnabled(): boolean {
  const features = useFeatures();
  return features.known && features.commands && features.cardSettlementReconciliation;
}

/** Records a bank account for the card, for a period of due dates. */
export function RecordSettingForm({
  item,
  banks,
}: {
  item: CardDebitAccountCard & { card: { accountId: string } };
  banks: readonly CardDebitBankAccount[];
}): ReactNode {
  const { card, stated, latestStatement } = item;
  // Unique per form: two listed cards can resolve to one account, and a
  // reference's characters are not all valid in an id.
  const id = useId();
  const choices = bankChoices(card.sourceId, banks);
  const dueDate =
    latestStatement?.paymentDate?.kind === "local-date" ? latestStatement.paymentDate.value : "";
  const [bankAccountId, setBankAccountId] = useState("");
  const [validFrom, setValidFrom] = useState(dueDate);
  const [validTo, setValidTo] = useState("");
  const [reason, setReason] = useState("");
  const plan = useSettingPlan(card.accountId, item.settings);
  // The provider's last named account, as a choice to make (never a setting).
  const named = stated.lastNamed?.accounts.length === 1 ? stated.lastNamed.accounts[0]! : null;
  const suggested =
    named === null
      ? undefined
      : choices.find((bank) =>
          bank.references.some((reference) => sameReference(reference, named)),
        );
  const ordered =
    DATE.test(validFrom) && (validTo === "" || (DATE.test(validTo) && validFrom <= validTo));
  const enabled =
    choices.some((bank) => bank.accountId === bankAccountId) && ordered && reason.trim().length > 0;
  return (
    <details className="debit-account-setting-form">
      <summary>引落口座を設定する</summary>
      {suggested !== undefined && item.answer.basis !== "owner-setting" ? (
        <Notice inline role="note">
          カード会社の表示（{stated.lastNamed!.observedAt} に取得）は {bankText(suggested)}{" "}
          です。口座番号の一部が一致しただけなので、手元の記録と同じか確かめてから選んでください。{" "}
          <button type="button" onClick={() => setBankAccountId(suggested.accountId)}>
            この口座を選ぶ
          </button>
        </Notice>
      ) : null}
      <div className="field">
        <label htmlFor={`setting-bank-${id}`}>引落口座</label>
        <select
          id={`setting-bank-${id}`}
          value={bankAccountId}
          onChange={(event) => setBankAccountId(event.target.value)}
        >
          <option value="">選んでください</option>
          {choices.map((bank) => (
            <option key={bank.accountId} value={bank.accountId}>
              {bankText(bank)}
            </option>
          ))}
        </select>
        <p className="footnote">
          カードの発行国の通貨（{CARD_SETTING_ISSUING_CURRENCY[card.sourceId]}
          ）以外の口座は選べません。
        </p>
      </div>
      <div className="field">
        <label htmlFor={`setting-from-${id}`}>最初の引落予定日</label>
        <input
          id={`setting-from-${id}`}
          type="date"
          value={validFrom}
          onChange={(event) => setValidFrom(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={`setting-to-${id}`}>最後の引落予定日（空欄は終了日なし）</label>
        <input
          id={`setting-to-${id}`}
          type="date"
          value={validTo}
          onChange={(event) => setValidTo(event.target.value)}
        />
      </div>
      {!ordered && validFrom !== "" ? (
        <Notice tone="bad" inline role="alert">
          最後の引落予定日は最初の引落予定日以降にしてください。
        </Notice>
      ) : null}
      <div className="field">
        <label htmlFor={`setting-reason-${id}`}>根拠（手元の記録など）</label>
        <textarea
          id={`setting-reason-${id}`}
          className="settlement-reason"
          rows={2}
          maxLength={1000}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <div className="button-row">
        <BusyButton
          busy={plan.isPending}
          disabled={!enabled}
          onClick={() =>
            plan.mutate({
              kind: "card-debit-account.record",
              payload: {
                cardAccountId: card.accountId,
                bankAccountId,
                validFrom,
                validTo: validTo === "" ? null : validTo,
                reason: reason.trim(),
              },
            })
          }
        >
          この設定の内容を確認
        </BusyButton>
      </div>
      <PlanRefusal error={plan.error} />
      <p className="footnote">
        期間が重なる設定は記録できません。口座を変えたときは、今の設定を終了してから新しい口座を設定してください。次の画面で承認・確定するまで保存されません。
      </p>
    </details>
  );
}

/** Ends a live setting at a due date, or withdraws it as wrong. */
export function ChangeSettingForm({
  cardAccountId,
  setting,
  settings,
}: {
  cardAccountId: string;
  setting: CardDebitAccountSetting;
  settings: readonly CardDebitAccountSetting[];
}): ReactNode {
  const [validTo, setValidTo] = useState(setting.validTo ?? "");
  const [reason, setReason] = useState("");
  const plan = useSettingPlan(cardAccountId, settings);
  // Unique per form: a setting is listed under every card resolving to its account.
  const id = useId();
  const ends = DATE.test(validTo) && setting.validFrom <= validTo && validTo !== setting.validTo;
  const explained = reason.trim().length > 0;
  return (
    <details className="debit-account-setting-form">
      <summary>この設定を終了・取り消す</summary>
      <div className="field">
        <label htmlFor={`setting-end-${id}`}>最後の引落予定日</label>
        <input
          id={`setting-end-${id}`}
          type="date"
          value={validTo}
          onChange={(event) => setValidTo(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={`setting-change-reason-${id}`}>理由</label>
        <textarea
          id={`setting-change-reason-${id}`}
          className="settlement-reason"
          rows={2}
          maxLength={1000}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
        />
      </div>
      <div className="button-row">
        <BusyButton
          busy={plan.isPending}
          disabled={!ends || !explained}
          onClick={() =>
            plan.mutate({
              kind: "card-debit-account.end",
              payload: { settingId: setting.settingId, validTo, reason: reason.trim() },
            })
          }
        >
          この日で終了する内容を確認
        </BusyButton>
        <BusyButton
          busy={plan.isPending}
          disabled={!explained}
          onClick={() =>
            plan.mutate({
              kind: "card-debit-account.withdraw",
              payload: { settingId: setting.settingId, reason: reason.trim() },
            })
          }
        >
          間違いとして取り消す内容を確認
        </BusyButton>
      </div>
      <PlanRefusal error={plan.error} />
      <p className="footnote">
        終了は、口座を変えたときなど、ある日までは正しかった設定に使います。取り消しは、最初から間違っていた設定に使います。
      </p>
    </details>
  );
}
