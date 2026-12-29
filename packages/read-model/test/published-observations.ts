import type { Observation } from "../../parsers/src/types";
import type { QualityStore } from "./collection-quality-fixture";

// Publish a fresh artifact with the synthetic parser output in its original order.
// The existing history fixtures use version 1.0.0.
export function publishObservations(
  store: QualityStore,
  artifact: number,
  parser: string,
  rows: readonly Observation[],
  version = "1.0.0",
): void {
  const parse = store.id();
  store.db.run(
    "INSERT INTO parse_runs(id,fetch_artifact_id,parser_name,parser_version,parsed_at,status,warnings_json) VALUES(?,?,?,?,'2099-01-01','pending','[]')",
    [parse, artifact, parser, version],
  );
  for (const row of rows) {
    if (row.kind === "balance") {
      store.db.run(
        `INSERT INTO balance_observations(parse_run_id,source_account,metric,amount_minor,amount_text,amount_scale,instrument,as_of,observed_at,raw_locator,extra_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          parse,
          row.sourceAccount,
          row.metric,
          row.amountMinor ?? null,
          row.amountText ?? null,
          row.amountScale ?? null,
          row.instrument ?? null,
          row.asOf ?? null,
          row.observedAt ?? null,
          row.rawLocator,
          JSON.stringify(row.extra),
        ],
      );
      continue;
    }
    if (row.kind !== "transaction") throw new Error("Unexpected synthetic observation");
    store.db.run(
      `INSERT INTO transaction_observations(parse_run_id,source_account,external_id,status,amount_minor,amount_text,amount_scale,currency,description,as_of,raw_locator,extra_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        parse,
        row.sourceAccount,
        row.externalId ?? null,
        row.status ?? null,
        row.amountMinor ?? null,
        row.amountText ?? null,
        row.amountScale ?? null,
        row.currency ?? null,
        row.description ?? null,
        row.asOf ?? null,
        row.rawLocator,
        JSON.stringify(row.extra),
      ],
    );
  }
  store.db.run("UPDATE parse_runs SET status='ok' WHERE id=?", [parse]);
  store.db.run(
    "INSERT INTO publication_events(fetch_artifact_id,parser_name,previous_parse_run_id,new_parse_run_id,kind,actor,reason,occurred_at) VALUES(?,?,NULL,?,'normal','pipeline','parse_ok','2099-01-01')",
    [artifact, parser, parse],
  );
  store.db.run(
    "INSERT INTO published_parse_runs(fetch_artifact_id,parser_name,parse_run_id,parser_version,published_at,publication_kind) VALUES(?,?,?,?,'2099-01-01','normal')",
    [artifact, parser, parse, version],
  );
}
