// 資産評価額: what the assets the direct sources listed on a chosen date are
// worth in yen (GET /api/v2/asset-value, ADR 0056 amendment "Asset value on a
// date"). The page shows the server's figures and computes none: each valued
// item with the price and rate it used and when they were captured, each item
// without a value with its reason (never a zero), and a total that always says
// it is only part of the assets.
import { useState, type ReactNode } from "react";
import type { ConversionRefusal } from "../../../../packages/domain/src/market-data.ts";
import { civilDateOfInstant, clockOfInstant } from "../../../../packages/domain/src/civil-date.ts";
import type {
  PortfolioItem,
  PortfolioItemReason,
  PortfolioLeg,
  PortfolioValue,
  PortfolioValueExclusion,
} from "../../../../packages/domain/src/portfolio-value.ts";
import { validLocalDateText } from "../../../../packages/domain/src/time.ts";
import { decimalToString, type Quantity } from "../../../../packages/domain/src/values.ts";
import { ApiError, useFeatures } from "../api.ts";
import { useAssetValue } from "../asset-value-api.ts";
import { formatDecimal } from "../money.ts";
import { DateValue } from "../reconciliation-display.tsx";
import { tokyoToday } from "../reported-state-api.ts";
import { Link } from "../router.tsx";
import {
  Badge,
  EmptyState,
  Kv,
  KvRow,
  Loading,
  Notice,
  Nullable,
  Panel,
  QueryBoundary,
} from "../ui.tsx";
import { useViewState } from "../view-state.tsx";

type Valued = Extract<PortfolioItem, { outcome: "valued" }>;
type NotValued = Extract<PortfolioItem, { outcome: "not_valued" }>;

const ZONE = "Asia/Tokyo";
const SOURCES: Record<string, string> = {
  epos: "エポスカード",
  "mizuho-bank": "みずほ銀行",
  prestia: "SMBC信託銀行 プレスティア",
  "sbi-securities": "SBI証券",
  "sbi-shinsei-bank": "SBI新生銀行",
  "sbi-vc-trade": "SBI VCトレード",
  "smbc-bank": "三井住友銀行",
  "sony-bank": "ソニー銀行",
  "st-george": "St.George Bank",
  "sumishin-sbi-bank": "ドコモSMTBネット銀行",
};
const KINDS: Record<PortfolioItem["kind"], string> = {
  security: "株式",
  deposit: "預金",
  cash: "預り金",
  crypto: "暗号資産",
};
const REASONS: Record<PortfolioItemReason, string> = {
  snapshot_stale: "基準日の4日以上前の取得結果しかありません",
  quantity_unknown: "残高や数量を正確に読み取れません",
  instrument_unresolved: "銘柄の対応付けが済んでいません",
  policy_mismatch: "価格の選び方が一致しません",
  price_unavailable: "使える価格がありません",
  rate_unavailable: "使える為替レートがありません",
  balance_negative: "残高がマイナスです（負債はこの画面に含めません）",
  balance_repeated: "同じ口座の同じ通貨が2行あり、どちらか決められません",
  provider_value_missing: "取引所が円換算額を示していません",
  unit_not_supported: "この暗号資産の評価方法は決めていません",
};
const DETAILS: Record<ConversionRefusal, string> = {
  unsupported_pair: "この通貨の仲値は取得していません",
  missing: "使える期間に取得したものがありません",
  stale: "取得したものが古すぎます",
  disagree: "同じ時刻に違う値があります",
  sources_overlap: "複数の取得元の値が重なっています",
  time_incomparable: "取得時刻を比べられません",
  calendar_missing: "休場日の情報がありません",
  rounding_policy_missing: "端数の扱いを決めていません",
  price_not_positive: "値が 0 以下です",
  instrument_mismatch: "銘柄が一致しません",
  quantity_not_exact: "数量を正確に読み取れません",
};
const EXCLUDED: Record<PortfolioValueExclusion, string> = {
  aggregator_balances: "Money Forward だけで見える残高",
  liabilities: "カードの請求やローンなどの負債",
  points: "ポイント",
  prepaid_balances: "電子マネーなどの前払式残高",
  products_without_a_reading: "まだ読み取っていない商品（投資信託や債券など）",
};

/** The provider metrics the coverage names; any other shows its own name. */
const METRICS: Record<string, string> = {
  "portfolio:summaryDetails:DOMESTIC_DEPOSIT": "証券口座の円の預り金",
  "portfolio:summaryDetails:SBI_HYBRID_DEPOSIT":
    "SBI新生銀行のハイパー預金（銀行側の残高を使います）",
  available_after_transaction: "普通預金の残高",
  available_balance: "引き出せる残高",
};
const DATASETS: Record<string, string> = {
  "account-assets-current": "資産の一覧",
  "yen-history-csv": "円普通預金の明細",
};
const SONY_FOREIGN = /^foreign-history-([a-z]{3})-csv$/u;

const label = (labels: Record<string, string>, code: string): string =>
  Object.hasOwn(labels, code) ? labels[code]! : code;
function datasetLabel(dataset: string): string {
  const foreign = SONY_FOREIGN.exec(dataset);
  return foreign === null
    ? label(DATASETS, dataset)
    : `外貨普通預金の明細 ${foreign[1]!.toUpperCase()}`;
}
const idOf = (ref: string): string => ref.slice(ref.indexOf(":") + 1);
const kindOf = (ref: string): string => ref.slice(0, ref.indexOf(":"));

/** An instant as Tokyo's date and clock; the exact instant stays in the element. */
function TokyoTime({ at }: { at: string }): ReactNode {
  return (
    <time dateTime={at}>
      {civilDateOfInstant(at, ZONE) ?? at} {clockOfInstant(at, ZONE) ?? ""}
    </time>
  );
}

function Yen({ value }: { value: Quantity | null }): ReactNode {
  return value !== null && value.value.status === "exact" ? (
    <span>{formatDecimal(value.value.value)} 円</span>
  ) : (
    <Nullable value={null} placeholder="評価できない" />
  );
}

function Held({ item }: { item: PortfolioItem }): ReactNode {
  const { quantity } = item;
  const unit = item.kind === "security" ? "株" : quantity.unitRef;
  return quantity.value.status === "exact" ? (
    <span>
      {formatDecimal(quantity.value.value)} {unit === "JPY" ? "円" : unit}
    </span>
  ) : (
    <Nullable value={null} placeholder="読み取れません" />
  );
}

/** Where the item is held and what it is, with links to its record and capture. */
function ItemHead({ item }: { item: PortfolioItem }): ReactNode {
  return (
    <th scope="row">
      <Link to={`/observations/${kindOf(item.ref)}/${idOf(item.ref)}`}>
        {item.kind === "security"
          ? `${item.code}${item.name === null ? "" : ` ${item.name}`}`
          : `${KINDS[item.kind]} ${item.quantity.unitRef}`}
      </Link>
      <span className="holdings-change-capture dim">
        {label(SOURCES, item.sourceId)} · {item.sourceAccount}
      </span>
      <span className="holdings-change-capture dim">
        取得 <TokyoTime at={item.capturedAt} /> ·{" "}
        <Link to={`/artifacts/${idOf(item.snapshotRef)}`}>原本</Link>
      </span>
    </th>
  );
}

function LegCell({ leg, absent }: { leg: PortfolioLeg | undefined; absent: string }): ReactNode {
  if (leg === undefined) return <Nullable value={null} placeholder={absent} />;
  const per = decimalToString(leg.baseQuantity);
  return (
    <>
      {formatDecimal(leg.amount)} {leg.quote === "JPY" ? "円" : leg.quote}
      {per === "1" ? null : <span className="dim">（{per} あたり）</span>}
      <span className="holdings-change-capture dim">
        取得{" "}
        {leg.effectiveTime.kind === "instant" ? (
          <TokyoTime at={leg.effectiveTime.value} />
        ) : (
          <DateValue value={leg.effectiveTime} />
        )}
      </span>
    </>
  );
}

const NO_PRICE: Record<Valued["basis"], string> = {
  "market-price": "—",
  "stated-balance": "残高のまま",
  "provider-yen": "取引所の円換算額",
};

function ValuedRow({ item }: { item: Valued }): ReactNode {
  return (
    <tr>
      <ItemHead item={item} />
      <td className="num">
        <Held item={item} />
      </td>
      <td className="num">
        <LegCell leg={item.legs.find((leg) => leg.leg === "price")} absent={NO_PRICE[item.basis]} />
      </td>
      <td className="num">
        <LegCell leg={item.legs.find((leg) => leg.leg === "fx")} absent="不要" />
      </td>
      <td className="num">
        <Yen value={item.value} />
      </td>
    </tr>
  );
}

function NotValuedRow({ item }: { item: NotValued }): ReactNode {
  return (
    <tr>
      <ItemHead item={item} />
      <td className="num">
        <Held item={item} />
      </td>
      <td>
        {REASONS[item.reason]}
        {item.detail !== null && Object.hasOwn(DETAILS, item.detail) ? (
          <span className="holdings-change-capture dim">{label(DETAILS, item.detail)}</span>
        ) : null}
      </td>
    </tr>
  );
}

/** The sources a needed capture is missing or too old for and that list nothing at all. */
function absentSources({ bySource, coverage }: PortfolioValue): string[] {
  const listed = new Set(bySource.map((source) => source.sourceId));
  const lacking = [...coverage.containersWithoutSnapshot, ...coverage.staleWithoutItems];
  return [...new Set(lacking.map((entry) => entry.sourceId))].filter((id) => !listed.has(id));
}

function Total({ answer }: { answer: PortfolioValue }): ReactNode {
  const { counts, total } = answer;
  const absent = absentSources(answer);
  return (
    <Panel id="asset-value-total" title={`${answer.date} の評価額`}>
      <div className="panel-body">
        <p className="asset-value-total">
          <Yen value={total.value} />
        </p>
        <p>
          <Badge tone="warn">一部だけの合計（資産全体ではない）</Badge>
        </p>
        <Kv>
          <KvRow label="評価したもの">{counts.valued} 件</KvRow>
          <KvRow label="評価できないもの">
            {counts.notValued} 件{counts.notValued === 0 ? "" : "（合計に入っていません）"}
          </KvRow>
          {absent.length === 0 ? null : (
            <KvRow label="1件も出ていない取得元">
              {absent.map((id) => label(SOURCES, id)).join("、")}
              （取得結果がないか古いため、残高があっても合計に入っていません）
            </KvRow>
          )}
          <KvRow label="残高が 0 の口座・通貨">
            {counts.zeroBalances} 件（一覧には出しません）
          </KvRow>
          <KvRow label="照会 ID">
            <code>{answer.contextId.slice(0, 12)}</code>
          </KvRow>
        </Kv>
      </div>
      {answer.bySource.length === 0 ? null : (
        <div className="table-scroll" role="region" aria-label="取得元ごとの評価額" tabIndex={0}>
          <table className="stored-row-table asset-value-sources">
            <caption>取得元ごとの評価額。評価できないものは含みません。</caption>
            <thead>
              <tr>
                <th scope="col">取得元</th>
                <th scope="col" className="num">
                  評価額
                </th>
                <th scope="col" className="num">
                  評価できないもの
                </th>
              </tr>
            </thead>
            <tbody>
              {answer.bySource.map((source) => (
                <tr key={source.sourceId}>
                  <th scope="row">{label(SOURCES, source.sourceId)}</th>
                  <td className="num">
                    <Yen value={source.value} />
                  </td>
                  <td className="num">{source.notValued} 件</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function Coverage({ answer }: { answer: PortfolioValue }): ReactNode {
  const { coverage } = answer;
  return (
    <Panel id="asset-value-coverage" title="合計に入っていないもの">
      <div className="panel-body">
        <ul className="warning-list" aria-label="いつも合計に入れないもの">
          {coverage.excluded.map((code) => (
            <li key={code}>{EXCLUDED[code]}</li>
          ))}
        </ul>
        {coverage.balancesNotStated.length === 0 ? null : (
          <>
            <p>取得はできたものの、取得元が残高を示していないもの（0 円とは扱いません）:</p>
            <ul className="warning-list" aria-label="取得元が示していない残高">
              {coverage.balancesNotStated.map((entry) => (
                <li key={`${entry.ref}/${entry.metric}`}>
                  {label(SOURCES, entry.sourceId)}{" "}
                  <span className="dim">· {label(METRICS, entry.metric)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {coverage.staleWithoutItems.length === 0 ? null : (
          <>
            <p>基準日の4日以上前の取得結果しかなく、基準日の内容が分からないもの:</p>
            <ul className="warning-list" aria-label="取得結果が古いもの">
              {coverage.staleWithoutItems.map((entry) => (
                <li key={`${entry.ref}/${entry.parserName}`}>
                  {label(SOURCES, entry.sourceId)}{" "}
                  <span className="dim">· {datasetLabel(entry.dataset)}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {coverage.containersWithoutSnapshot.length === 0 ? null : (
          <details>
            <summary>
              基準日までの取得結果がないもの {coverage.containersWithoutSnapshot.length} 件
            </summary>
            <ul className="warning-list" aria-label="取得結果のないもの">
              {coverage.containersWithoutSnapshot.map((entry) => (
                <li key={`${entry.sourceId}/${entry.parserName}/${entry.dataset}`}>
                  {label(SOURCES, entry.sourceId)}{" "}
                  <span className="dim">· {datasetLabel(entry.dataset)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {coverage.balancesNotUsed.length === 0 ? null : (
          <details>
            <summary>この画面の計算に使わない残高 {coverage.balancesNotUsed.length} 種類</summary>
            <p>同じ口座の別の見え方、前払式の残高、負債、上限額などです。</p>
            <ul className="warning-list" aria-label="計算に使わない残高">
              {coverage.balancesNotUsed.map((entry) => (
                <li key={`${entry.sourceId}/${entry.metric}`}>
                  {label(SOURCES, entry.sourceId)}{" "}
                  <span className="dim">
                    · {label(METRICS, entry.metric)} · {entry.count} 件
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
        <p className="footnote">
          株を売買してから受渡日までは、買った株とその代金が両方入ったり、売った株の代金が入らなかったりします。
        </p>
      </div>
    </Panel>
  );
}

function Answer({ answer }: { answer: PortfolioValue }): ReactNode {
  const valued = answer.items.filter((item): item is Valued => item.outcome === "valued");
  const notValued = answer.items.filter((item): item is NotValued => item.outcome === "not_valued");
  return (
    <>
      <Total answer={answer} />
      {notValued.length === 0 ? null : (
        <Panel id="asset-value-not-valued" title={`評価できないもの ${notValued.length} 件`}>
          <div
            className="table-scroll"
            role="region"
            aria-label="評価できないものの一覧"
            tabIndex={0}
          >
            <table className="reported-state-table">
              <caption>評価額が分からないだけで、0 円という意味ではありません。</caption>
              <thead>
                <tr>
                  <th scope="col">資産</th>
                  <th scope="col" className="num">
                    数量・残高
                  </th>
                  <th scope="col">理由</th>
                </tr>
              </thead>
              <tbody>
                {notValued.map((item) => (
                  <NotValuedRow key={item.ref} item={item} />
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      {valued.length === 0 ? (
        <EmptyState>
          <p>この基準日に評価できる資産はありません。</p>
          <p>資産がないという意味ではありません。</p>
        </EmptyState>
      ) : (
        <Panel id="asset-value-items" title={`評価したもの ${valued.length} 件`}>
          <div className="table-scroll" role="region" aria-label="評価したものの一覧" tabIndex={0}>
            <table className="reported-state-table">
              <caption>時刻は日本時間です。端数は丸めていません。</caption>
              <thead>
                <tr>
                  <th scope="col">資産</th>
                  <th scope="col" className="num">
                    数量・残高
                  </th>
                  <th scope="col" className="num">
                    価格
                  </th>
                  <th scope="col" className="num">
                    為替（仲値）
                  </th>
                  <th scope="col" className="num">
                    評価額
                  </th>
                </tr>
              </thead>
              <tbody>
                {valued.map((item) => (
                  <ValuedRow key={item.ref} item={item} />
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      <Coverage answer={answer} />
    </>
  );
}

export function AssetValuePage(): ReactNode {
  const features = useFeatures();
  const today = tokyoToday();
  const [chosen, setChosen] = useViewState("assetValue.date");
  const date = chosen === "" ? today : chosen;
  const [draft, setDraft] = useState(date);
  const invalid = !validLocalDateText(draft) || draft > today;
  const query = useAssetValue(date);
  const tooLarge = query.error instanceof ApiError && query.error.status === 413;
  if (!features.known) return <Loading label="資産評価額" />;
  return (
    <>
      <div className="page-head">
        <h1>資産評価額</h1>
        <p className="lede">
          基準日の終わり（日本時間）までに取得した残高と保有数量を、その時点の価格と為替レートで円に換算します。
        </p>
        <p className="footnote">
          株価は SBI証券、為替レートは SBI新生銀行の仲値、BTC は SBI
          VCトレードが示す円換算額です。価格が分からないものは 0 円とせず、理由を示します。
        </p>
      </div>
      {!features.reportedStateOnDate ? (
        <EmptyState>この接続先は資産評価額を提供していません。</EmptyState>
      ) : (
        <>
          <Panel id="asset-value-date" title="基準日を選ぶ">
            <form
              className="filter-grid"
              onSubmit={(event) => {
                event.preventDefault();
                if (!invalid) setChosen(draft);
              }}
            >
              <label className="filter-field">
                基準日
                <input
                  type="date"
                  name="asset-value-date"
                  value={draft}
                  max={today}
                  aria-invalid={invalid || undefined}
                  onChange={(event) => setDraft(event.target.value)}
                />
              </label>
              <button className="button" type="submit" disabled={invalid}>
                表示する
              </button>
              {invalid ? (
                <p role="alert">基準日は今日以前の日付を 2026-09-10 のように指定してください。</p>
              ) : null}
            </form>
          </Panel>
          {tooLarge ? (
            <Notice tone="warn" role="note">
              この基準日の記録は多すぎて、一度に計算できません。一部だけの合計は出しません。
            </Notice>
          ) : (
            <QueryBoundary query={query} label="資産評価額">
              {(answer) => <Answer answer={answer} />}
            </QueryBoundary>
          )}
        </>
      )}
    </>
  );
}
