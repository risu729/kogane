// The reward routes served from the READ database (unified plan 04 §2, 05 §7;
// U16).
//
// What is different from the request-time answer the CORE path gives:
//
//   * every row was computed at one instant the snapshot names. A page says
//     `evaluatedAt`, so a reader knows what "expires in 30 days" was counted
//     from, instead of a deadline that quietly means something else on every
//     request (G2-19);
//   * a saved simulation is reported with its reproducibility. One that kept
//     only a digest is `not_reproducible` with a reason code; it is never
//     recomputed against today's offers and presented as the same simulation
//     (G2-20);
//   * nothing is served without a published snapshot. "The projection is being
//     rebuilt" is `503` with a code, never an empty success (05 §7, G3-01).
//
// The cursor is U11's: `{ snapshotId, readInstanceId, filterDigest, position }`
// over one fixed snapshot. Nothing in it is trusted and none of it is an
// authorisation — every continuation is authenticated and re-scoped like the
// first request.
import { rewardProviderEvidence } from "../../../packages/storage-d1/src/read/reward-provider-expiry.ts";
import { REWARD_PROJECTION_CONTRACT_VERSION } from "../../../packages/read-model/src/reward-projection.ts";
import { canonicalDigest } from "../../../packages/domain/src/context.ts";
import {
  activeRewardSnapshot,
  checkReadCursor,
  createReadProjectionReader,
  decodeReadCursor,
  encodeReadCursor,
  READ_CONTRACT_VERSION,
  rewardEstimatePage,
  rewardPointer,
  rewardSimulationPage,
  rewardSnapshot,
  type D1Like,
  type RewardEstimateRow,
  type RewardSimulationRow,
  type RewardSnapshotRow,
} from "../../../packages/storage-d1/src/read/index.ts";
import { createCoreProjectionSource, d1Executor } from "../../../packages/read-model/src/index";
import {
  validRewardExpiryBasis,
  type RewardExpiryBasis,
  type RewardExpiryWindow,
} from "../../../packages/observation-shared/src/reward-contract.ts";
import {
  parseRewardExpiryWindow,
  REWARD_EXPIRY_DETAILS,
  REWARD_EXPIRY_WINDOW_ROW_BOUND,
  type RewardExpiryDetail,
  type RewardExpiryWindowRow,
  observedLotsInWindow,
  rewardExpirySummary,
  rowsInRewardExpiryWindow,
} from "../../../packages/application/src/index";
import type { Quantity } from "../../../packages/domain/src/values.ts";
import { HttpError } from "./http";
import { pagedFields } from "../../../packages/observation-shared/src/paging-contract";
import { REWARD_PROJECTION_RELEASE } from "../../../packages/read-model/src/reward-projection";
import { REWARD_READ_RELEASE } from "../../../packages/read-model/src/rewards";

/** Rows per page; the same shape of limit the v2 balance routes accept. */
export const REWARD_READ_PAGE_LIMITS = [25, 50, 100, 200] as const;
const DEFAULT_REWARD_READ_PAGE_LIMIT = 50;

/** The READ binding, when this deployment has one. */
function rewardReadBinding(env: Env): D1Like | null {
  return (env as unknown as { READ?: D1Like }).READ ?? null;
}

export interface RewardReadContext {
  read: D1Like;
  readInstanceId: string;
  snapshot: RewardSnapshotRow;
  /**
   * The CORE epoch and visibility revision the published snapshot was
   * verified against. An older snapshot a cursor still names is served only
   * when its own capture matches both (05 §7).
   */
  revision: { coreEpoch: string; visibilityRevision: number };
}

/**
 * The published reward snapshot, or the reason there is none to serve.
 *
 * A database of another baseline is refused rather than read through the wrong
 * contract (06 §2), and a snapshot built under another CORE epoch or another
 * visibility revision is refused whole — a restriction does not only hide
 * rows, it invalidates the figures computed before it (05 §7).
 */
export async function rewardReadContext(
  env: Env,
): Promise<RewardReadContext | { unavailable: string }> {
  const read = rewardReadBinding(env);
  if (!read) return { unavailable: "reward_read_model_unavailable" };
  const instance = await createReadProjectionReader(
    d1Executor(env.DB),
    d1Executor(read),
  ).readInstance();
  if (!instance || instance.contract_version !== READ_CONTRACT_VERSION)
    return { unavailable: "reward_read_model_unavailable" };
  const snapshot = await activeRewardSnapshot(read);
  if (!snapshot) return { unavailable: "reward_read_model_unavailable" };
  // The old snapshot classified common V Point by expiry display. It is
  // retained as history, never served as the current corrected contract.
  if (
    snapshot.contract_version !== REWARD_PROJECTION_CONTRACT_VERSION ||
    snapshot.policy_release !== REWARD_PROJECTION_RELEASE ||
    snapshot.claims_release !== REWARD_READ_RELEASE
  )
    return { unavailable: "reward_read_model_context_changed" };
  const current = await createCoreProjectionSource(d1Executor(env.DB)).coreRevision();
  const revision = {
    coreEpoch: current.core_epoch,
    visibilityRevision: current.visibility_revision,
  };
  // The published snapshot is vouched for by the pointer: a build whose
  // content did not change still re-captured it at the current revision.
  const pointer = await rewardPointer(read);
  const refusal = revisionRefusal(
    pointer !== null && pointer.snapshot_id === snapshot.snapshot_id
      ? { coreEpoch: pointer.core_epoch, visibilityRevision: pointer.visibility_revision }
      : { coreEpoch: snapshot.core_epoch, visibilityRevision: snapshot.visibility_revision },
    revision,
  );
  if (refusal) return { unavailable: refusal };
  return { read, readInstanceId: instance.read_instance_id, snapshot, revision };
}

/** Why rows captured at `captured` may not be served at `current`, or null. */
function revisionRefusal(
  captured: RewardReadContext["revision"],
  current: RewardReadContext["revision"],
): string | null {
  if (captured.coreEpoch !== current.coreEpoch) return "reward_read_model_context_changed";
  if (captured.visibilityRevision !== current.visibilityRevision)
    return "reward_read_model_restriction_changed";
  return null;
}

function pageLimit(url: Pick<URL, "searchParams">): number {
  const text = url.searchParams.get("limit");
  if (text === null) return DEFAULT_REWARD_READ_PAGE_LIMIT;
  // One of the offered sizes as written: `Number` alone would also read
  // "0x19", "2.5e1" or " 25" as 25.
  const limit = Number(text);
  if (String(limit) !== text || !(REWARD_READ_PAGE_LIMITS as readonly number[]).includes(limit))
    throw new HttpError(400, "invalid_limit");
  return limit;
}

/**
 * What a cursor carries: the digest of the route, the scope and the page size.
 * Another route or scope is another query; another offered page size is not
 * (ADR 0119), so `continuation` also takes the scope's digest at each size.
 */
async function filterDigest(
  route: string,
  scope: Record<string, string | number | null>,
): Promise<string> {
  return await canonicalDigest({ route, ...scope });
}

/** One route and scope's digests at every offered page size (`continuation`). */
function pageSizeDigests(
  route: string,
  scope: Record<string, string | number | null>,
): Promise<string[]> {
  return Promise.all(
    REWARD_READ_PAGE_LIMITS.map((limit) => filterDigest(route, { ...scope, limit })),
  );
}

interface Continuation {
  snapshot: RewardSnapshotRow;
  afterRowSeq: number;
}

/**
 * Which snapshot serves this request: the published one without a cursor, the
 * one the cursor names with it — so membership stays fixed while a reader
 * pages. A cursor for another query is `cursor_mismatch` (400); one whose
 * context is gone is `context_expired` (410). Neither ever falls back to the
 * newest snapshot. A cursor read at another offered page size continues at
 * the size asked now (ADR 0119); `pageSizes` is computed only for a cursor.
 * `mustMatch` names, by `kogane.rewards.read`'s argument names (the route's
 * path is `collection`), the inputs a `cursor_mismatch` says must repeat.
 */
async function continuation(
  context: RewardReadContext,
  url: Pick<URL, "searchParams">,
  digest: string,
  pageSizes: () => Promise<readonly string[]>,
  mustMatch: readonly string[],
): Promise<Continuation> {
  const text = url.searchParams.get("cursor");
  if (text === null) return { snapshot: context.snapshot, afterRowSeq: -1 };
  const cursor = decodeReadCursor(text);
  if (!cursor) throw new HttpError(400, "invalid_cursor");
  const named = await rewardSnapshot(context.read, cursor.snapshotId);
  const rejection = checkReadCursor(cursor, {
    filterDigest: digest,
    pageSizeDigests: await pageSizes(),
    readInstanceId: context.readInstanceId,
    snapshotReadable: named !== null,
  });
  // The answer names the inputs a continuation must repeat (ADR 0123).
  if (rejection === "cursor_mismatch")
    throw new HttpError(400, "cursor_mismatch", [], { mustMatch });
  if (
    rejection !== null ||
    named === null ||
    named.contract_version !== REWARD_PROJECTION_CONTRACT_VERSION ||
    named.policy_release !== REWARD_PROJECTION_RELEASE ||
    named.claims_release !== REWARD_READ_RELEASE
  )
    throw new HttpError(410, "context_expired");
  // The published snapshot passed the same check in `rewardReadContext`.
  // An older one the cursor still names was computed under its own epoch and
  // visibility revision, and is refused whole when either has moved since,
  // exactly as the published one would be (05 §7, G3-04).
  if (named.snapshot_id !== context.snapshot.snapshot_id) {
    const refusal = revisionRefusal(
      { coreEpoch: named.core_epoch, visibilityRevision: named.visibility_revision },
      context.revision,
    );
    if (refusal) throw new HttpError(503, refusal);
  }
  return { snapshot: named, afterRowSeq: cursor.position };
}

function refs(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return [];
  }
}

function temporal(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * The stored displayed/computed basis of one row, or null when the build that
 * wrote it recorded none (before `reward-projection-v2`) or the stored value
 * no longer validates. Null is "not recorded"; it is never read as "no
 * computed expiry" and nothing is reconstructed from the other columns.
 */
function expiryBasis(value: string | null): RewardExpiryBasis | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return validRewardExpiryBasis(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The row's amount at risk. READ 0002 and 0004 CHECK that the status is one
 * of the four and that a row is `exact` exactly when both decimal-v1 columns
 * are set. A pairing that CHECK refuses (`exact` without both columns, a
 * status that is not exact with both, or another status) is a READ store the
 * schema never admits: it fails the read (`reward_estimate_amount_invalid`)
 * rather than being shown as a value nobody stored or a reason nobody
 * recorded. A status that is not exact with one stray column is one the CHECK
 * admits (the writer never stores it); it keeps its reason, and the stray
 * column is never shown as a value.
 */
function estimateQuantity(row: RewardEstimateRow): Quantity {
  const coefficient = row.amount_coefficient;
  const scale = row.amount_scale;
  const columns = coefficient !== null && scale !== null;
  const status = row.amount_status;
  if (status === "exact" && coefficient !== null && scale !== null)
    return {
      unitRef: row.unit_ref,
      value: {
        status: "exact",
        value: { coefficient, scale },
        normalizationVersion: "decimal-v1",
      },
    };
  if ((status === "missing" || status === "unparsed" || status === "conflict") && !columns)
    return { unitRef: row.unit_ref, value: { status, reasonCode: `decimal-v1:${status}` } };
  throw new Error("reward_estimate_amount_invalid");
}

function estimateDto(row: RewardEstimateRow) {
  return {
    holdingRef: row.holding_ref,
    programId: row.program_id,
    bucketRef: row.bucket_ref,
    bucketKind: row.bucket_kind,
    ruleRef: `${row.rule_id}@${row.rule_version}`,
    state: row.state,
    basis: row.deadline_basis,
    // A date, in the rule's own calendar; null keeps the row in a
    // deadline-ordered list rather than dropping it (addendum 08 §8).
    expiresOn: row.expires_on,
    quantity: estimateQuantity(row),
    providerObserved: temporal(row.provider_observed_json),
    policyEstimated: temporal(row.policy_estimated_json),
    reasonCodes: refs(row.reason_codes_json),
    uncertaintyCodes: refs(row.uncertainty_codes_json),
    basisRefs: refs(row.basis_refs_json),
    // The provider's display and the computed expiry apart, each with its
    // basis (ADR 0049). `expiresOn`/`basis` above are only the list's order.
    expiryBasis: expiryBasis(row.expiry_basis_json),
  };
}

function simulationDto(row: RewardSimulationRow) {
  return {
    requestDigest: row.request_digest,
    // The whole point of G2-20: a saved simulation says whether it could be
    // reproduced, and why not when it could not.
    reproducibility: row.reproducibility,
    reasonCode: row.reason_code,
    request: row.request_json === null ? null : (refs(row.request_json) as unknown),
    offerRef:
      row.offer_id === null ? null : `${row.offer_id}@${row.offer_version as unknown as string}`,
    result: row.result_json === null ? null : (refs(row.result_json) as unknown),
    searchCoverage: row.search_coverage,
    evaluatedAt: row.evaluated_at,
    release: row.policy_release,
  };
}

function snapshotEnvelope(snapshot: RewardSnapshotRow) {
  return {
    snapshotId: snapshot.snapshot_id,
    // What every deadline on this page was computed against, and in which
    // calendar: a reader is never left to assume "now" (05 §3).
    evaluatedAt: snapshot.evaluated_at,
    evaluationCalendar: snapshot.calendar_rule_id,
    ruleSetDigest: snapshot.rule_set_digest,
    ruleCount: snapshot.rule_count,
    claimsRelease: snapshot.claims_release,
    claimsHighWater: snapshot.claims_high_water,
    release: snapshot.policy_release,
  };
}

/** `detail`: absent or `full` is the page, `summary` the compact answer. */
function detailOf(url: Pick<URL, "searchParams">): RewardExpiryDetail {
  const text = url.searchParams.get("detail");
  if (text === null) return "full";
  if (!(REWARD_EXPIRY_DETAILS as readonly string[]).includes(text))
    throw new HttpError(400, "invalid_query");
  return text as RewardExpiryDetail;
}

/** The request's `from`/`before` window on today's Asia/Tokyo date, or null without either. */
function windowOf(url: Pick<URL, "searchParams">): RewardExpiryWindow | null {
  const parsed = parseRewardExpiryWindow(
    url.searchParams.get("from"),
    url.searchParams.get("before"),
    Date.now(),
  );
  if (!parsed.ok) throw new HttpError(400, parsed.refusal);
  return parsed.window;
}

/**
 * Every estimate row of one snapshot (narrowed to a programme), in snapshot
 * order, through the shipped page query with a bound one past
 * `REWARD_EXPIRY_WINDOW_ROW_BOUND`: a larger snapshot is refused, never cut.
 */
async function snapshotRows(
  context: RewardReadContext,
  snapshotId: string,
  program: string | undefined,
): Promise<RewardEstimateRow[]> {
  const rows = await rewardEstimatePage(context.read, snapshotId, {
    programId: program,
    afterRowSeq: -1,
    limit: REWARD_EXPIRY_WINDOW_ROW_BOUND + 1,
  });
  if (rows.length > REWARD_EXPIRY_WINDOW_ROW_BOUND)
    throw new HttpError(413, "result_limit_exceeded");
  return rows;
}

/** `GET /api/v2/rewards/expiry` from the published reward snapshot. */
export async function rewardExpiryFromRead(
  context: RewardReadContext,
  url: Pick<URL, "searchParams">,
  program: string | undefined,
): Promise<Record<string, unknown>> {
  const detail = detailOf(url);
  const window = windowOf(url);
  if (detail === "summary") {
    // One answer over the whole window: it is not paged.
    if (url.searchParams.has("cursor") || url.searchParams.has("limit"))
      throw new HttpError(400, "invalid_query");
    const rows = await snapshotRows(context, context.snapshot.snapshot_id, program);
    const evidence = await rewardProviderEvidence(
      context.read,
      context.snapshot.snapshot_id,
      program,
    );
    const summary = rewardExpirySummary(
      rows.map((row) => ({
        rowSeq: row.row_seq,
        programId: row.program_id,
        holdingRef: row.holding_ref,
        bucketRef: row.bucket_ref,
        bucketKind: row.bucket_kind,
        basis: row.deadline_basis as RewardExpiryWindowRow["basis"],
        expiresOn: row.expires_on,
        quantity: estimateQuantity(row),
      })),
      evidence.sections,
      window,
      snapshotEnvelope(context.snapshot),
      evidence.lots,
    );
    if (new TextEncoder().encode(JSON.stringify(summary)).length >= 8192)
      throw new HttpError(413, "result_limit_exceeded");
    return { ...summary };
  }
  const limit = pageLimit(url);
  // The window is part of the query a cursor is bound to. A read without one
  // keeps the scope it always had, so its cursors stay valid.
  const scope: Record<string, string | null> =
    window === null
      ? { program: program ?? null }
      : { program: program ?? null, from: window.from, before: window.before };
  const digest = await filterDigest("/api/v2/rewards/expiry", { ...scope, limit });
  // A continuation repeats every input bound to the cursor, absent included:
  // the window too, so a cursor read without one is continued without one.
  const resolved = await continuation(
    context,
    url,
    digest,
    () => pageSizeDigests("/api/v2/rewards/expiry", scope),
    ["collection", "program", "from", "before"],
  );
  if (window !== null)
    return await windowedExpiryPage(context, resolved, program, window, {
      limit,
      digest,
    });
  const rows = await rewardEstimatePage(context.read, resolved.snapshot.snapshot_id, {
    programId: program,
    afterRowSeq: resolved.afterRowSeq,
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeReadCursor({
          snapshotId: resolved.snapshot.snapshot_id,
          readInstanceId: context.readInstanceId,
          filterDigest: digest,
          sortKey: last.expires_on ?? "",
          position: last.row_seq,
        })
      : null;
  return {
    ...(await providerExpiryFields(context, resolved, program, window)),
    rows: page.map(estimateDto),
    page: { limit, hasMore, nextCursor },
    ...expiryPaging(limit, page.length, nextCursor),
    snapshot: snapshotEnvelope(resolved.snapshot),
  };
}

/**
 * The `next` and `paging` of an expiry page (ADR 0128): the same cursor as the
 * deprecated `page.nextCursor`, and the rows it lists.
 */
function expiryPaging(limit: number, returned: number, nextCursor: string | null) {
  return pagedFields({
    limit,
    returned,
    next: nextCursor === null ? null : { cursor: nextCursor },
  });
}

/**
 * A full page of the rows inside the window, in snapshot order. The rows are
 * read whole (bounded) and filtered here, so the shipped page query is not
 * rewritten; the cursor's position is a row of that order, as on an
 * unwindowed page. `window.rows` counts every row of the read: inside,
 * before, after, and those with no date, left out as `deadline_unknown`.
 * The provider display sections stay the snapshot's complete companion set.
 */
async function windowedExpiryPage(
  context: RewardReadContext,
  resolved: Continuation,
  program: string | undefined,
  window: RewardExpiryWindow,
  paging: { limit: number; digest: string },
): Promise<Record<string, unknown>> {
  const all = await snapshotRows(context, resolved.snapshot.snapshot_id, program);
  const inside = rowsInRewardExpiryWindow(all, window, (row) => row.expires_on);
  const after = inside.rows.filter((row) => row.row_seq > resolved.afterRowSeq);
  const hasMore = after.length > paging.limit;
  const page = after.slice(0, paging.limit);
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeReadCursor({
          snapshotId: resolved.snapshot.snapshot_id,
          readInstanceId: context.readInstanceId,
          filterDigest: paging.digest,
          sortKey: last.expires_on ?? "",
          position: last.row_seq,
        })
      : null;
  return {
    ...(await providerExpiryFields(context, resolved, program, window)),
    rows: page.map(estimateDto),
    page: { limit: paging.limit, hasMore, nextCursor },
    ...expiryPaging(paging.limit, page.length, nextCursor),
    window: { ...window, rows: inside.counts },
    snapshot: snapshotEnvelope(resolved.snapshot),
  };
}

/** `GET /api/v2/rewards/simulations`: the saved simulations of the snapshot. */
export async function rewardSimulationsFromRead(
  context: RewardReadContext,
  url: Pick<URL, "searchParams">,
): Promise<Record<string, unknown>> {
  const limit = pageLimit(url);
  const digest = await filterDigest("/api/v2/rewards/simulations", { limit });
  const resolved = await continuation(
    context,
    url,
    digest,
    () => pageSizeDigests("/api/v2/rewards/simulations", {}),
    ["collection"],
  );
  const rows = await rewardSimulationPage(context.read, resolved.snapshot.snapshot_id, {
    afterRowSeq: resolved.afterRowSeq,
    limit: limit + 1,
  });
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    rows: page.map(simulationDto),
    page: {
      limit,
      hasMore,
      nextCursor:
        hasMore && last
          ? encodeReadCursor({
              snapshotId: resolved.snapshot.snapshot_id,
              readInstanceId: context.readInstanceId,
              filterDigest: digest,
              sortKey: last.request_digest,
              position: last.row_seq,
            })
          : null,
    },
    snapshot: snapshotEnvelope(resolved.snapshot),
  };
}

async function providerExpiryFields(
  context: RewardReadContext,
  resolved: Continuation,
  program: string | undefined,
  window: RewardExpiryWindow | null,
) {
  const { sections, lots } = await rewardProviderEvidence(
    context.read,
    resolved.snapshot.snapshot_id,
    program,
  );
  return {
    providerDisplaySections: sections,
    ...(lots.length ? { providerObservedLots: observedLotsInWindow(lots, window) } : {}),
  };
}
