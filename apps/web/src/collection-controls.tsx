import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getJson, useListRequest } from "./api.ts";
import { navigate, useLocation } from "./router.tsx";
import { QueryBoundary } from "./ui.tsx";
import type { FilterOptions } from "../../../packages/observation-shared/src/api-contract.ts";

/**
 * A value the page URL filters by that the store's options do not list (an
 * older link, a retired source) stays the selected option, marked as such:
 * the controls name the filter the list applies, never "every" one.
 */
const UNLISTED = "（現在は一覧にありません）";

export function CollectionControls({ kind }: { kind: string }) {
  const location = useLocation();
  const params = new URLSearchParams(location.split("?")[1]);
  const source = params.get("source") ?? "";
  const account = params.get("account") ?? "";
  const accountValue = account ? JSON.stringify([source, account]) : "";
  const [draft, setDraft] = useState({
    from: params.get("from") ?? "",
    to: params.get("to") ?? "",
    q: params.get("q") ?? "",
  });
  useEffect(() => {
    const current = new URLSearchParams(location.split("?")[1]);
    // oxlint-disable-next-line react/set-state-in-effect -- the draft follows the URL when it changes
    setDraft({
      from: current.get("from") ?? "",
      to: current.get("to") ?? "",
      q: current.get("q") ?? "",
    });
  }, [location]);
  const invalidDates = Boolean(draft.from && draft.to && draft.from > draft.to);
  // The schema builder keeps `view` only when the server advertises that view.
  const request = useListRequest("/api/filter-options", {
    kind: kind === "summaries" ? "balances" : kind,
    ...(kind === "balances" || kind === "summaries" ? { view: kind } : {}),
  });
  const options = useQuery({
    queryKey: ["filter-options", request.suffix],
    enabled: request.enabled,
    queryFn: ({ signal }) => getJson<FilterOptions>(`/api/filter-options${request.suffix}`, signal),
  });
  function change(source: string, account: string) {
    const next = new URLSearchParams(params);
    for (const key of ["source", "account", "offset", "latestOffset", "cursor"]) next.delete(key);
    if (source) next.set("source", source);
    if (account) next.set("account", account);
    navigate(`/${kind}${next.size ? `?${next}` : ""}`);
  }
  function field(key: string, value: string) {
    const next = new URLSearchParams(params);
    for (const page of ["offset", "latestOffset", "cursor"]) next.delete(page);
    if (value) next.set(key, value);
    else next.delete(key);
    navigate(`/${kind}${next.size ? `?${next}` : ""}`);
  }
  return (
    <QueryBoundary query={options} label="全記録の絞り込み">
      {(data) => (
        <section className="panel" aria-label="全記録の絞り込み">
          <div className="panel-note">保存された全記録から絞り込み、500件ずつ読み込みます。</div>
          <div className="filter-grid">
            <label className="filter-field">
              取得元
              <select
                aria-label="全記録の取得元"
                value={source}
                onChange={(event) => change(event.target.value, "")}
              >
                <option value="">すべての取得元</option>
                {source && !data.sources.includes(source) ? (
                  <option value={source}>
                    {source}
                    {UNLISTED}
                  </option>
                ) : null}
                {data.sources.map((id) => (
                  <option key={id}>{id}</option>
                ))}
              </select>
            </label>
            {kind !== "artifacts" ? (
              <label className="filter-field">
                口座
                <select
                  aria-label="全記録の口座"
                  value={accountValue}
                  onChange={(event) => {
                    if (!event.target.value) change(source, "");
                    else {
                      const [selectedSource, selectedAccount] = JSON.parse(event.target.value) as [
                        string,
                        string,
                      ];
                      change(selectedSource, selectedAccount);
                    }
                  }}
                >
                  <option value="">すべての口座</option>
                  {account &&
                  !data.accounts.some(
                    (row) => JSON.stringify([row.source_id, row.source_account]) === accountValue,
                  ) ? (
                    <option value={accountValue}>
                      {account}
                      {source ? ` · ${source}` : ""}
                      {UNLISTED}
                    </option>
                  ) : null}
                  {data.accounts
                    .filter((row) => !source || row.source_id === source)
                    .map((row) => (
                      <option
                        key={JSON.stringify([row.source_id, row.source_account])}
                        value={JSON.stringify([row.source_id, row.source_account])}
                      >
                        {row.display_name ? `${row.display_name} · ` : ""}
                        {row.source_account} · {row.source_id}
                        {row.organization_ambiguous ? "（複数の整理区分）" : ""}
                      </option>
                    ))}
                </select>
              </label>
            ) : null}
            {kind === "balances" || kind === "summaries"
              ? (
                  [
                    ["instrument", "通貨・単位", data.instruments ?? []],
                    [
                      "metric",
                      kind === "summaries" ? "実績・請求の種類" : "残高の種類",
                      data.metrics ?? [],
                    ],
                  ] as const
                ).map(([key, label, values]) => {
                  const current = params.get(key) ?? "";
                  return (
                    <label className="filter-field" key={key}>
                      {label}
                      <select value={current} onChange={(event) => field(key, event.target.value)}>
                        <option value="">すべて</option>
                        {current && !values.includes(current) ? (
                          <option value={current}>
                            {current}
                            {UNLISTED}
                          </option>
                        ) : null}
                        {values.map((value) => (
                          <option key={value}>{value}</option>
                        ))}
                      </select>
                    </label>
                  );
                })
              : null}
          </div>
          {kind === "transactions" ? (
            <form
              className="filter-grid"
              onSubmit={(event) => {
                event.preventDefault();
                if (invalidDates) return;
                const next = new URLSearchParams(params);
                next.delete("offset");
                for (const [key, value] of Object.entries(draft)) {
                  if (value) next.set(key, value);
                  else next.delete(key);
                }
                navigate(`/${kind}${next.size ? `?${next}` : ""}`);
              }}
            >
              <label className="filter-field">
                開始日
                <input
                  type="date"
                  value={draft.from}
                  aria-invalid={invalidDates || undefined}
                  onChange={(event) => setDraft({ ...draft, from: event.target.value })}
                />
              </label>
              <label className="filter-field">
                終了日
                <input
                  type="date"
                  value={draft.to}
                  aria-invalid={invalidDates || undefined}
                  onChange={(event) => setDraft({ ...draft, to: event.target.value })}
                />
              </label>
              <label className="filter-field">
                内容を検索
                <input
                  type="search"
                  value={draft.q}
                  onChange={(event) => setDraft({ ...draft, q: event.target.value })}
                />
              </label>
              <button className="button" type="submit" disabled={invalidDates}>
                検索条件を適用
              </button>
              {invalidDates ? <p role="alert">開始日を終了日以前にしてください。</p> : null}
            </form>
          ) : null}
          {params.size ||
          params.has("offset") ||
          params.has("cursor") ||
          params.has("latestOffset") ? (
            <div className="panel-body">
              <div className="button-row">
                {params.size ? (
                  <button className="button" type="button" onClick={() => navigate(`/${kind}`)}>
                    条件をクリア
                  </button>
                ) : null}
                {params.has("offset") || params.has("cursor") || params.has("latestOffset") ? (
                  <button className="button" type="button" onClick={() => change(source, account)}>
                    最初のページへ
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
        </section>
      )}
    </QueryBoundary>
  );
}
