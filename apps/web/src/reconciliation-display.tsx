import type { ReactNode } from "react";
import type { CardSettingSource } from "../../../packages/domain/src/card-debit-account-setting.ts";
import type { Quantity } from "../../../packages/domain/src/values.ts";
import type { TemporalValue } from "../../../packages/domain/src/time.ts";
import type { SourceFactRef } from "../../../packages/domain/src/events.ts";
import type { CardSettlementNextPage } from "../../../packages/domain/src/card-settlement-review.ts";
import type { CardSettlementReview } from "./reconciliation-api.ts";
import { Link } from "./router.tsx";
import { formatDecimal } from "./money.ts";
import { Badge, Kv, KvRow, Notice, Nullable } from "./ui.tsx";

export const SETTLEMENT_STATUS = {
  proposed: "確認待ち",
  accepted: "採用済み",
  rejected: "却下済み",
  withdrawn: "採用を解除済み",
} as const;

const REASONS: Record<string, string> = {
  authoritative_statement_total: "カード会社が報告した請求総額",
  observed_bank_debit: "銀行の出金明細を取得済み",
  amount_equal: "請求額と出金額が一致",
  date_within_window: "引落予定日と出金日が照合対象期間内",
  statement_changed: "請求の原本が更新された場合は再確認",
  bank_debit_changed: "銀行明細が更新された場合は再確認",
  allocation_already_used: "同じ請求・出金を別の決済へ配賦済みの場合は採用不可",
  owner_not_established: "両方の口座が同じ保有者のものだと確認できていません",
  owner_differs: "口座の保有者が一致しません",
  account_not_resolved: "口座の対応付けが未解決です",
  ownership_changed: "候補作成後に口座・保有者の対応付けが変わっています",
  settlement_not_eligible: "採用に必要な条件が揃っていません",
};

/**
 * The bank a settlement debit came from, by the adapter's source id
 * (docs/card-settlements.md, Bank adapters). An id without a label is shown
 * as stored.
 */
const BANK_SOURCES: Record<string, string> = {
  "smbc-bank": "三井住友銀行",
  "sbi-shinsei-bank": "SBI新生銀行",
};

/**
 * What the card provider's own statement of the debit account says about the
 * candidate (docs/card-settlements.md, Provider-stated debit accounts). It is
 * evidence to read before accepting, never a blocker or an owner.
 */
const DEBIT_ACCOUNT_REASONS: Record<string, string> = {
  statement_invalid: "引落口座の記録が読めません",
  bank_not_resolved: "表示された銀行名が既知の銀行に対応しません",
  account_type_not_resolved: "表示された預金種目が普通・当座のどちらでもありません",
  account_digits_not_shown: "口座番号の先頭桁が表示されていません",
  no_comparable_bank_account: "その銀行の口座番号を比較できる口座がありません",
  no_matching_account: "預金種目と口座番号の先頭桁が一致する口座がありません",
  ambiguous_accounts: "預金種目と口座番号の先頭桁が一致する口座が複数あります",
  uncomparable_account_at_bank:
    "その銀行に口座番号を比較できない口座もあるため、一意と判断できません",
  source_has_no_debit_account_statement: "このカード会社の画面からは引落口座を読み取っていません",
  evidence_not_recorded: "この候補についての判定はまだ記録されていません",
  // The page's 「カード情報」 table was refused under the current reader.
  card_information_absent: "明細に「カード情報」がありません",
  card_information_ambiguous: "明細に「カード情報」が複数あります",
  card_information_table_missing: "「カード情報」の表がありません",
  card_information_table_invalid: "「カード情報」の表の形が想定と異なります",
  card_information_name_invalid: "金融機関名または支店名を読み取れません",
  card_information_account_invalid: "科目・口座番号を読み取れません",
  page_not_utf8: "明細の原本を文字として読めません",
  raw_object_unreadable: "明細の原本を読み出せません",
};

export function debitAccountReason(code: string): string {
  return Object.hasOwn(DEBIT_ACCOUNT_REASONS, code) ? DEBIT_ACCOUNT_REASONS[code]! : code;
}

function DebitAccountEvidence({
  evidence,
}: {
  evidence: CardSettlementReview["debitAccount"];
}): ReactNode {
  if (evidence.outcome === "not_proposed" || evidence.outcome === "absent")
    return (
      <span>
        {evidence.outcome === "not_proposed" ? "判定なし" : "記録なし"}（
        {debitAccountReason(evidence.reason)}）
      </span>
    );
  const bank = `${bankSourceLabel(evidence.bankSourceId)} · ${evidence.bankSourceAccount}`;
  return evidence.outcome === "supports" ? (
    <span>
      <Badge tone="ok">照合した銀行口座と同じ</Badge> · {bank}（口座番号の先頭
      {evidence.visibleDigitCount}桁が一致）
    </span>
  ) : (
    <span>
      <Badge tone="warn">照合した銀行口座とは別の口座</Badge> · {bank}
    </span>
  );
}

const CARD_SOURCES: Record<string, string> = {
  vpass: "Vpass",
  myjcb: "MyJCB",
  "mufg-card": "My Digital Connect",
} satisfies Record<CardSettingSource, string>;

export function cardSourceLabel(sourceId: string): string {
  return Object.hasOwn(CARD_SOURCES, sourceId) ? CARD_SOURCES[sourceId]! : sourceId;
}

export function bankSourceLabel(sourceId: string): string {
  return Object.hasOwn(BANK_SOURCES, sourceId) ? BANK_SOURCES[sourceId]! : sourceId;
}

export function settlementReason(code: string): string {
  return Object.hasOwn(REASONS, code) ? REASONS[code]! : code;
}

export function SettlementQuantity({ value }: { value: Quantity }): ReactNode {
  return value.value.status === "exact" ? (
    <span>
      {formatDecimal(value.value.value)} {value.unitRef}
    </span>
  ) : (
    <Nullable value={null} placeholder={`不明（${value.value.reasonCode}） · ${value.unitRef}`} />
  );
}

/**
 * A change between two quantities as the server computed it, exact, with its
 * sign always written (`+2.5`, `-3.5`, `±0`); the row names its unit. A
 * change that is not exact is shown as unknown, never as a number.
 */
export function QuantityChange({ value }: { value: Quantity }): ReactNode {
  if (value.value.status !== "exact")
    return <Nullable value={null} placeholder={`不明（${value.value.reasonCode}）`} />;
  const text = formatDecimal(value.value.value);
  return <span>{text === "0" ? "±0" : text.startsWith("-") ? text : `+${text}`}</span>;
}

export function DateValue({ value }: { value: TemporalValue }): ReactNode {
  if (value.kind === "unknown")
    return <Nullable value={null} placeholder={`不明（${value.reasonCode}）`} />;
  if (value.kind === "period")
    return (
      <span>
        {value.start} ～ {value.end}
      </span>
    );
  return <time dateTime={value.value}>{value.value}</time>;
}

/**
 * A due or debit date the server sends as a civil date, or as null with the
 * closed reason beside it (`paymentDateReason`, `debitDateReason`): null shows
 * 不明（reason）, as `DateValue` shows an unknown time. A null that came with
 * no reason names what is missing in words and claims no reason the answer
 * does not carry (INV05).
 */
export function NullableDate({
  value,
  reason,
}: {
  value: TemporalValue | string | null;
  reason?: string | undefined;
}): ReactNode {
  if (value === null)
    return (
      <Nullable
        value={null}
        placeholder={reason === undefined ? "年月日として読める記録なし" : `不明（${reason}）`}
      />
    );
  return typeof value === "string" ? <>{value}</> : <DateValue value={value} />;
}

function FactLink({ fact, label }: { fact: SourceFactRef; label: string }): ReactNode {
  const match = /^(balance|transaction):([0-9]+)$/u.exec(fact.id);
  return (
    <span>
      {match && match[1] === fact.kind ? (
        <Link to={`/observations/${match[1]}/${match[2]}`}>{label}</Link>
      ) : (
        <span>
          {label}: <code>{fact.id}</code>
        </span>
      )}
      <span className="dim"> · 解析版: {fact.revision}</span>
    </span>
  );
}

export function CardSettlementDetails({ review }: { review: CardSettlementReview }): ReactNode {
  const { facts, impact } = review;
  return (
    <div className="settlement-details">
      <Kv>
        <KvRow label="状態">
          <Badge tone={review.status === "accepted" ? "ok" : "neutral"}>
            {SETTLEMENT_STATUS[review.status]}
          </Badge>{" "}
          · 判断の版 {review.revision}
        </KvRow>
        <KvRow label="カードの取得元">
          {cardSourceLabel(facts.statement.sourceId)} · {facts.statement.sourceAccount}
        </KvRow>
        <KvRow label="請求対象期間">
          <Nullable value={facts.statement.period} />
        </KvRow>
        <KvRow label="カード会社の請求総額">
          <SettlementQuantity value={facts.statement.amount} />
        </KvRow>
        <KvRow label="引落予定日">
          <DateValue value={facts.statement.paymentDate} />
        </KvRow>
        <KvRow label="銀行の取得元">
          {bankSourceLabel(facts.bankDebit.sourceId)} · {facts.bankDebit.sourceAccount}
        </KvRow>
        <KvRow label="銀行明細の出金額">
          <SettlementQuantity value={facts.bankDebit.amount} />
        </KvRow>
        <KvRow label="銀行の出金日">
          <DateValue value={facts.bankDebit.occurred} />
        </KvRow>
        <KvRow label="口座の保有者">
          {facts.ownership === "established-same"
            ? "同一保有者の根拠あり"
            : facts.ownership === "different"
              ? "一致しない"
              : "未確認"}
        </KvRow>
        <KvRow label="カード会社が示す引落口座">
          <DebitAccountEvidence evidence={review.debitAccount} />
        </KvRow>
        <KvRow label="原本への経路">
          <FactLink fact={facts.statement.ref} label="請求の記録と原本" />
          {" / "}
          <FactLink fact={facts.bankDebit.ref} label="銀行明細と原本" />
        </KvRow>
      </Kv>
      <h3>照合の根拠</h3>
      <ul className="warning-list">
        {facts.rationaleCodes.map((code) => (
          <li key={code}>{settlementReason(code)}</li>
        ))}
      </ul>
      {review.acceptanceBlockers.length > 0 ? (
        <Notice tone="warn" inline role="note">
          <p>
            <strong>
              {review.status === "proposed"
                ? "現時点では採用できません。"
                : "保存された根拠の再確認が必要です。"}
            </strong>
          </p>
          <ul className="warning-list">
            {review.acceptanceBlockers.map((code) => (
              <li key={code}>{settlementReason(code)}</li>
            ))}
          </ul>
          <p>金額や日付の一致だけで、口座の保有者を推測して確定することはありません。</p>
        </Notice>
      ) : null}
      <h3>残高・支出への影響</h3>
      <Kv>
        <KvRow label="銀行が報告済みの出金">
          <SettlementQuantity value={impact.bankDebitAlreadyObserved} />
        </KvRow>
        <KvRow label="この対応付けで追加する現金移動">
          <SettlementQuantity value={impact.addedCashMovement} />
        </KvRow>
        <KvRow label="この対応付けで追加する購入支出">
          <SettlementQuantity value={impact.addedPurchaseExpense} />
        </KvRow>
        <KvRow
          label={
            impact.allocationState === "proposed"
              ? "採用した場合の請求への決済配賦"
              : "現在の請求への決済配賦"
          }
        >
          <SettlementQuantity value={impact.liabilityAllocation} />
          {impact.allocationState === "proposed"
            ? "（候補・未適用）"
            : impact.allocationState === "not-applied"
              ? "（適用なし）"
              : "（採用済み）"}
        </KvRow>
        <KvRow label="元本負債の減少額">不明（請求総額だけでは元本と手数料を分けられません）</KvRow>
        <KvRow label="手数料の内訳">不明（請求総額だけでは元本と手数料を分けられません）</KvRow>
        <KvRow label="純資産への影響">算定していません（資産・負債全体の情報が不足）</KvRow>
      </Kv>
      <p className="footnote">
        出金は銀行の記録にすでに存在します。この照合は請求の支払先を説明するもので、同じ出金や購入をもう一度計上しません。個々のカード利用と請求内訳の照合は、この候補だけでは完了しません。
      </p>
      <details className="detail-disclosure settlement-history">
        <summary>再確認する条件と判断の履歴</summary>
        <ul className="warning-list">
          {facts.rejectionConditions.map((code) => (
            <li key={code}>{settlementReason(code)}</li>
          ))}
        </ul>
        <p>採用時には原本の公開状態、口座の保有者、重複配賦をサーバーで再確認します。</p>
        {facts.ownershipEvidenceRefs.length > 0 ? (
          <p>保有者の根拠: {facts.ownershipEvidenceRefs.join("、")}</p>
        ) : null}
        {review.history.length === 0 ? (
          <p>まだ判断は保存されていません。</p>
        ) : (
          <ol className="plain-list">
            {review.history.map((entry) => (
              <li key={entry.revision}>
                版 {entry.revision}: {SETTLEMENT_STATUS[entry.status]} · {entry.createdAt}
                <br />
                <code>{entry.decisionRevisionId}</code>
              </li>
            ))}
          </ol>
        )}
        {review.historyTruncated ? (
          <p>直近20件の判断を表示しています。古い判断も保存されています。</p>
        ) : null}
        <p>訂正は新しい判断を追加します。原本や以前の判断は消しません。</p>
      </details>
    </div>
  );
}

/**
 * The end of a list the server cut at the reader's row budget (`nextPage:
 * "budget_exceeded"`): rows follow that this read may not page to, so the
 * pager's end is said to be that bound, never the end of the list (INV05).
 * Nothing is shown for `offered` or `none`.
 */
export function PageBudgetNote({
  nextPage,
  list,
}: {
  nextPage: CardSettlementNextPage;
  /** What the list holds, as its pager names it. */
  list: string;
}): ReactNode {
  if (nextPage !== "budget_exceeded") return null;
  return (
    <p className="footnote" role="note">
      {list}
      はこの先にもありますが、一度に先頭から読める件数の上限に達したため、ここより先は表示できません。続きがないという意味ではありません。
    </p>
  );
}
