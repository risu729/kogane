// When MoneyForward will next log in to an institution by itself, from the list
// of every link that its collector stores in each run (ADR 0140, amendment
// 2026-12-26; docs/sources/moneyforward.md, "Every link listed ...").

/** The newest sealed list of a run that ended by ?1 (epoch ms). */
const NEWEST_LIST = `SELECT o.blob_key AS blobKey
   FROM fetch_runs r
   JOIN fetch_run_seals s ON s.fetch_run_id=r.id
   JOIN fetch_artifacts a ON a.fetch_run_id=r.id AND a.artifact_key='link-list.json'
   JOIN raw_objects o ON o.sha256=a.sha256
  WHERE r.source_id='moneyforward-me' AND a.fetched_at_ms<=?1
  ORDER BY r.id DESC LIMIT 1`;

/**
 * The planned updates (epoch ms, earliest first) of the healthy links whose name
 * starts with `institution`, as the newest list stored by `before` states them.
 * A failing link gets a new plan about once a day without ever logging in, so
 * its plan says nothing. Throws when the store can't be read or lacks the list
 * it names; a list that can't be understood holds no plan.
 */
export async function plannedUpdates(
  db: D1Database,
  evidence: Pick<R2Bucket, "get">,
  institution: string,
  before: number,
): Promise<number[]> {
  const row = await db.prepare(NEWEST_LIST).bind(before).first<{ blobKey: string }>();
  if (!row) return [];
  const object = await evidence.get(row.blobKey);
  if (!object) throw new Error("moneyforward_link_list_missing");
  const text = await object.text();
  let links: unknown;
  try {
    links = (JSON.parse(text) as { account_list?: unknown } | null)?.account_list;
  } catch {
    return [];
  }
  if (!Array.isArray(links)) return [];
  return links.flatMap((link: unknown) => plan(link, institution)).sort((a, b) => a - b);
}

function plan(link: unknown, institution: string): number[] {
  if (typeof link !== "object" || link === null) return [];
  const fields = link as Record<string, unknown>;
  const name = fields["service_name"];
  if (typeof name !== "string" || !name.startsWith(institution)) return [];
  if (fields["status_code"] !== 0 || fields["is_suspended"] !== false) return [];
  const updated = instant(fields["last_aggregated_at"]);
  if (updated === null || updated !== instant(fields["last_succeeded_at"])) return [];
  const next = instant(fields["next_aggregated_at"]);
  return next === null ? [] : [next];
}

/** An RFC 3339 time with its offset. */
function instant(value: unknown): number | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)
  )
    return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}
