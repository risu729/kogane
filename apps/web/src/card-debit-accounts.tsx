// The カード照合 page's list of each card's debit account (docs/card-settlements.md,
// Debit account per card; ADR 0114). The read is the server's
// (`GET /api/v2/reconciliation/card-debit-accounts`, the same service as
// `kogane_card-settlements_debit-accounts`); `getJson` checks its shape before
// it renders, and the page shows the server's answer, which kind of evidence it
// rests on and the evidence on each side, and the owner's own settings (ADR
// 0139), which answer first. Its only actions plan a setting's record, end or
// withdrawal (./card-debit-account-forms.tsx); an undecided candidate is
// listed, never used as the answer.
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { getJson, useFeatures } from "./api.ts";
import type {
  CardDebitAccountCard,
  CardDebitAccountSetting,
  CardDebitAccountsReview,
  CardDebitBankAccount,
  DebitBankAccount,
  MatchedDebitAccount,
  StatedReading,
} from "../../../packages/application/src/query/card-debit-accounts.ts";
import { CARD_DEBIT_ACCOUNTS_PATH } from "../../../packages/observation-shared/src/card-debit-accounts-contract.ts";
import {
  bankSourceLabel,
  cardSourceLabel,
  debitAccountReason,
  NullableDate,
  SettlementQuantity,
} from "./reconciliation-display.tsx";
import {
  ChangeSettingForm,
  RecordSettingForm,
  useSettingFormsEnabled,
} from "./card-debit-account-forms.tsx";
import { Link } from "./router.tsx";
import { Badge, Nullable, QueryBoundary } from "./ui.tsx";

function useCardDebitAccounts() {
  const features = useFeatures();
  return useQuery({
    queryKey: ["card-settlements", "debit-accounts"],
    enabled: features.known && features.cardSettlementReconciliation,
    // getJson checks the shape (`validApiResponse`) before anything renders.
    queryFn: ({ signal }) => getJson<CardDebitAccountsReview>(CARD_DEBIT_ACCOUNTS_PATH, signal),
    retry: false,
  });
}

/** Each closed code, in words. A code the page does not know is shown as stored. */
const UNKNOWN_REASONS: Record<string, string> = {
  stated_reading_conflicting: "カード会社の表示に合う口座が複数あり、一つに決まりません。",
  only_unreviewed_candidates:
    "金額と日付が一致する出金の候補はありますが、まだ誰も採用していません。候補は判断に使いません。",
  no_debit_account_evidence: "引落口座を示す記録がありません。",
};
const ANSWER_CODES: Record<string, string> = {
  settled_account_differs: "最新の採用済み照合は別の口座から引き落とされています。",
  newer_reading_unresolved:
    "より新しいカード情報ではこの口座を確認できませんでした。表示しているのはそれ以前に取得した明細の口座で、引落口座が変わった可能性があります。",
  settled_accounts_differ: "採用済みの照合に、別の口座からの引落もあります。",
  stated_reading_conflicting: "カード会社の最新の表示に合う口座が複数あります。",
  setting_differs_from_provider: "カード会社の表示は設定とは別の口座です。",
  setting_differs_from_settled:
    "設定の期間に、設定とは別の口座から引き落とされた採用済みの照合があります。",
};
const STATED_STATUS: Record<string, string> = {
  named: "口座を特定",
  conflicting: "合う口座が複数",
  not_named: "口座を特定できず",
  absent: "記録なし",
};
const label = (labels: Record<string, string>, code: string): string =>
  Object.hasOwn(labels, code) ? labels[code]! : code;
/** Why a card's debit account is unknown, in words; shared with 次回の引落. */
export const debitAccountUnknownReason = (code: string): string => label(UNKNOWN_REASONS, code);

function Account({ account }: { account: DebitBankAccount }): ReactNode {
  return (
    <span>
      {bankSourceLabel(account.bankSourceId)} · <code>{account.bankSourceAccount}</code>
    </span>
  );
}

function Answer({ item }: { item: CardDebitAccountCard }): ReactNode {
  const { answer } = item;
  if (answer.basis === "unknown")
    return (
      <p>
        <Badge tone="neutral">引落口座は不明</Badge> {debitAccountUnknownReason(answer.reason)}
      </p>
    );
  if (answer.basis === "owner-setting")
    return (
      <>
        <p>
          <Badge tone={answer.codes.length === 0 ? "ok" : "warn"}>設定した口座</Badge>{" "}
          <Account account={answer.account} />
          <span className="dim">
            {" "}
            · <Period validFrom={answer.validFrom} validTo={answer.validTo} />
          </span>
        </p>
        {answer.codes.length > 0 ? (
          <ul>
            {answer.codes.map((code) => (
              <li key={code}>{label(ANSWER_CODES, code)}</li>
            ))}
          </ul>
        ) : null}
      </>
    );
  return (
    <>
      <p>
        {answer.basis === "provider-stated" ? (
          // A note (a newer reading that does not confirm the account, or an
          // accepted debit from another one) makes the stated answer a warning.
          <Badge tone={answer.codes.length === 0 ? "ok" : "warn"}>カード会社の表示</Badge>
        ) : (
          <Badge tone="warn">採用済みの照合から</Badge>
        )}{" "}
        <Account account={answer.account} />
        {answer.basis === "provider-stated" ? (
          <span className="dim"> · {answer.observedAt} に取得した明細</span>
        ) : (
          <span className="dim">
            {" "}
            · 引落日{" "}
            <NullableDate
              value={answer.debitDate}
              reason={answer.debitDate === null ? answer.debitDateReason : undefined}
            />{" "}
            · <Link to={`/reconciliation/${answer.proposalId}`}>照合を見る</Link>
          </span>
        )}
      </p>
      {answer.basis === "accepted-settlement" ? (
        <p className="footnote">
          金額と日付で照合し、採用された出金の口座です。カード会社が示す口座ではありません。
        </p>
      ) : null}
      {answer.codes.length > 0 ? (
        <ul>
          {answer.codes.map((code) => (
            <li key={code}>{label(ANSWER_CODES, code)}</li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function Period({ validFrom, validTo }: { validFrom: string; validTo: string | null }): ReactNode {
  return (
    <span>
      引落予定日 {validFrom} から{validTo === null ? "" : ` ${validTo} まで`}
    </span>
  );
}

/**
 * A card's settings; `cardAccountId` is shown for a card the page does not
 * list. Past the bound (`truncated`) none was read, so none is not "none".
 */
function Settings({
  settings,
  truncated = false,
  changeFor = null,
}: {
  settings: (CardDebitAccountSetting & { cardAccountId?: string })[];
  truncated?: boolean;
  /** A listed card's account: each of its live settings offers its end and withdrawal. */
  changeFor?: string | null;
}): ReactNode {
  if (settings.length === 0)
    return (
      <span className="dim">{truncated ? "設定が多いため表示していません" : "ありません"}</span>
    );
  return (
    <ul>
      {settings.map((setting) => (
        <li key={setting.settingId}>
          {setting.cardAccountId === undefined ? null : (
            <>
              カード <code>{setting.cardAccountId}</code> ·{" "}
            </>
          )}
          {setting.status === "withdrawn" ? <Badge tone="neutral">取り消し済み</Badge> : null}{" "}
          {setting.accounts.length === 0 ? (
            <code>{setting.bankAccountId}</code>
          ) : (
            setting.accounts.map((account, index) => (
              <span key={account.bankSourceId + "\n" + account.bankSourceAccount}>
                {index > 0 ? "、" : null}
                <Account account={account} />
              </span>
            ))
          )}{" "}
          · <Period validFrom={setting.validFrom} validTo={setting.validTo} />
          <span className="dim">
            {" "}
            · {setting.recordedAt} に記録
            {setting.revision > 1 ? ` · ${setting.changedAt} に変更` : null}
          </span>
          {changeFor !== null && setting.status === "live" ? (
            <ChangeSettingForm cardAccountId={changeFor} setting={setting} settings={settings} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Reading({ reading }: { reading: StatedReading }): ReactNode {
  return (
    <span>
      {reading.observedAt} に取得
      {reading.accounts.length > 0 ? (
        <>
          {" · "}
          {reading.accounts.map((account, index) => (
            <span key={account.bankSourceId + "\n" + account.bankSourceAccount}>
              {index > 0 ? "、" : null}
              <Account account={account} />
            </span>
          ))}
          {reading.visibleDigitCount === null
            ? null
            : `（口座番号の先頭${reading.visibleDigitCount}桁が一致）`}
        </>
      ) : null}
      {reading.reasons.length > 0
        ? ` · ${reading.reasons.map((reason) => debitAccountReason(reason)).join("、")}`
        : null}
    </span>
  );
}

function Matched({ entries, empty }: { entries: MatchedDebitAccount[]; empty: string }): ReactNode {
  if (entries.length === 0) return <span className="dim">{empty}</span>;
  return (
    <ul>
      {entries.map((entry) => (
        <li key={entry.bankSourceId + "\n" + entry.bankSourceAccount}>
          <Account account={entry} /> · 請求 {entry.statements}件 · 最新の引落日{" "}
          <NullableDate
            value={entry.latest.debitDate}
            reason={entry.latest.debitDate === null ? entry.latest.debitDateReason : undefined}
          />{" "}
          · <Link to={`/reconciliation/${entry.latest.proposalId}`}>照合候補</Link>
        </li>
      ))}
    </ul>
  );
}

function CardRow({
  item,
  settingsTruncated,
  formsEnabled,
  banks,
}: {
  item: CardDebitAccountCard;
  settingsTruncated: boolean;
  formsEnabled: boolean;
  /** The bank choices, or null past their bound: then only a new record is not planned. */
  banks: readonly CardDebitBankAccount[] | null;
}): ReactNode {
  const { card, latestStatement: statement, stated } = item;
  // A setting names the card's CORE account; one the page has not read in
  // full (past the settings bound) is not planned from it.
  const plannable = formsEnabled && !settingsTruncated && card.accountId !== null;
  return (
    <li className="debit-account-card">
      <p>
        <strong>{cardSourceLabel(card.sourceId)}</strong> ·{" "}
        {card.label === null ? null : <>{card.label} · </>}
        <code>{card.sourceAccount}</code>
        {statement === null ? (
          <span className="dim"> · 現在の請求なし</span>
        ) : (
          <span className="dim">
            {" "}
            · 最新の請求 <Nullable value={statement.period} /> · 請求総額{" "}
            <SettlementQuantity value={statement.amount} /> · 引落予定日{" "}
            <NullableDate value={statement.paymentDate} reason={statement.paymentDateReason} />
          </span>
        )}
      </p>
      <Answer item={item} />
      <dl className="debit-account-evidence">
        <dt>設定した引落口座</dt>
        <dd>
          <Settings
            settings={item.settings}
            truncated={settingsTruncated}
            changeFor={plannable ? card.accountId : null}
          />
          {plannable && banks !== null && card.accountId !== null ? (
            <RecordSettingForm
              item={{ ...item, card: { ...card, accountId: card.accountId } }}
              banks={banks}
            />
          ) : null}
        </dd>
        <dt>カード会社が示す引落口座</dt>
        <dd>
          <Badge tone="neutral">{label(STATED_STATUS, stated.status)}</Badge>{" "}
          {stated.latest === null ? (
            debitAccountReason(stated.reason ?? "evidence_not_recorded")
          ) : (
            <Reading reading={stated.latest} />
          )}
          {stated.lastNamed !== null &&
          stated.lastNamed.readingRef.id !== stated.latest?.readingRef.id ? (
            <p className="footnote">
              口座を特定できた最後の明細: <Reading reading={stated.lastNamed} />
            </p>
          ) : null}
        </dd>
        <dt>採用済みの照合</dt>
        <dd>
          <Matched entries={item.settled} empty="ありません" />
        </dd>
        <dt>未判断の照合候補（判断には使いません）</dt>
        <dd>
          <Matched entries={item.proposed} empty="ありません" />
        </dd>
      </dl>
    </li>
  );
}

/** The section above the statements without a candidate. */
export function CardDebitAccounts(): ReactNode {
  const query = useCardDebitAccounts();
  const formsEnabled = useSettingFormsEnabled();
  return (
    <section className="panel" aria-labelledby="card-debit-accounts">
      <div className="panel-head">
        <h2 id="card-debit-accounts">カードの引落口座</h2>
      </div>
      <div className="panel-body">
        <QueryBoundary
          query={query}
          label="カードの引落口座"
          isEmpty={(data) =>
            data.items.length === 0 && data.otherSettings.length === 0 && !data.settingsTruncated
          }
          empty="請求のあるカードはありません。"
        >
          {(data) => (
            <>
              <ul className="debit-account-list">
                {data.items.map((item) => (
                  <CardRow
                    key={item.card.sourceId + "\n" + item.card.sourceAccount}
                    item={item}
                    settingsTruncated={data.settingsTruncated}
                    formsEnabled={formsEnabled}
                    banks={data.bankAccountsTruncated ? null : data.bankAccounts}
                  />
                ))}
              </ul>
              {data.otherSettings.length > 0 ? (
                <>
                  <h3>請求が表示されていないカードの設定</h3>
                  <Settings settings={data.otherSettings} />
                </>
              ) : null}
              {data.bankAccountsTruncated ? (
                <p className="footnote" role="note">
                  口座が多いため、引落口座の設定をこの画面から記録できません。
                </p>
              ) : null}
              {data.settingsTruncated ? (
                <p className="footnote" role="note">
                  引落口座の設定が多いため、設定を表示せず、回答にも使っていません。
                </p>
              ) : null}
              {data.cardsTruncated ? (
                <p className="footnote" role="note">
                  {`カードが多いため、先頭の${data.items.length}枚だけを表示しています。`}
                </p>
              ) : null}
            </>
          )}
        </QueryBoundary>
      </div>
    </section>
  );
}
