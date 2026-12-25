// Display metadata belongs to the selected parent fact, never a separate latest query.
//
// A section belongs to a selected J-POINT total (ADR 0068). The reader selects
// either the connection's total or the lots of its complete acquisition history
// (ADR 0107), never both. A lot is a balance claim too, but its own fact is an
// acquisition-bucket stock carrying its own observed expiry month, not a total:
// it is no parent, and gets no section that would call its expiry unconfirmed.
//
// A site-limited Recruit balance is a parent too: its page shows the earliest
// expiry in it, without the quantity that expires that day (ADR 0142).
import { isRecord } from "../../domain/src/guards.ts";
import {
  validRewardProviderExpiryDisplayMetadata,
  type RewardProviderExpiryDisplayMetadata,
  type RewardProviderExpirySection,
} from "../../domain/src/reward-expiry-observations.ts";
import type { SqlExecutor } from "./reader.ts";
import { parseLocalDate } from "../../domain/src/time.ts";
import type { RewardObservedLot } from "../../domain/src/reward-observed-lot.ts";
import { observedAtValue, rewardBucket, type RewardBucketSqlRow } from "./rewards.ts";

/** Only the already selected, same-capture history qualifies (ADR 0107).
 * No independent latest query, no programme rule and no new capture fields. */
function selectedLot(row: RewardBucketSqlRow): boolean {
  return (
    row.program_id === "program:j-point" &&
    row.source_id === "myjcb" &&
    row.source_fact_kind === "balance" &&
    row.jpoint_history_state === "current" &&
    row.bucket_kind === "time-limited"
  );
}
export function observedJPointLots(buckets: readonly RewardBucketSqlRow[]): RewardObservedLot[] {
  return buckets.filter(selectedLot).map((row) => {
    const { quantity, observedExpiry: expiry } = rewardBucket(row);
    const expiresMonth =
      expiry?.kind === "period" &&
      expiry.granularity === "month" &&
      expiry.start === expiry.end &&
      !expiry.endExclusive &&
      expiry.zone === "Asia/Tokyo"
        ? expiry.start
        : null;
    return {
      basis: "provider_observed_lot",
      programId: "program:j-point",
      holdingRef: row.holding_ref,
      bucketRef: row.bucket_ref,
      sourceFactRef: "balance:" + row.source_fact_id,
      quantity,
      expiresMonth,
      reasonCode:
        expiresMonth !== null
          ? null
          : expiry?.kind === "unknown" && expiry.reasonCode === "zero_bucket_expiry_not_displayed"
            ? "lot_expiry_not_displayed"
            : "lot_expiry_unreadable",
    };
  });
}

/** The metric of the J-POINT total fact a provider display section belongs to. */
const JPOINT_TOTAL_METRIC = "displayed_jpoint_total";

const RECRUIT_PROGRAM = "program:recruit-point";
/** The metric of a site-limited Recruit balance. */
const RECRUIT_LIMITED_METRIC = "displayed_site_limited_points";

interface ParentFact {
  id: number;
  parse_run_id: number;
  metric: string;
  raw_locator: string;
  extra_json: string;
}

function isParent(row: RewardBucketSqlRow): boolean {
  if (row.source_fact_kind !== "balance") return false;
  if (row.program_id === "program:j-point") return !selectedLot(row);
  // Nothing is held at a site with zero points, and its page shows no date.
  return (
    row.program_id === RECRUIT_PROGRAM &&
    row.bucket_kind === "restricted" &&
    !(row.quantity_status === "exact" && row.quantity_coefficient === "0")
  );
}

/** The part of a site's balance that expires first. The page names its day and
 * not its size, so the size is missing: never the site's whole balance. */
function recruitDisplays(
  parent: RewardBucketSqlRow,
  fact: ParentFact,
  kogane: Record<string, unknown>,
): RewardProviderExpiryDisplayMetadata | null {
  const day = kogane.earliestExpiry;
  if (typeof day !== "string" || parseLocalDate(day) === null) return null;
  return {
    coverage: "observed",
    reasonCode: null,
    displays: [
      {
        displayRef: "earliest",
        scope: "holding-subset",
        quantity: {
          unitRef: parent.unit_ref,
          value: { status: "missing", reasonCode: "expiring_quantity_not_displayed" },
        },
        expires: { kind: "local-date", value: day, zone: "Asia/Tokyo", basis: "provider" },
        rawLocator: `${fact.raw_locator}.earliestExpiry`,
      },
    ],
  };
}

function displaysOf(parent: RewardBucketSqlRow, fact: ParentFact | undefined): unknown {
  if (!fact) return null;
  try {
    const extra: unknown = JSON.parse(fact.extra_json);
    if (!isRecord(extra) || !isRecord(extra._kogane)) return null;
    return parent.program_id === RECRUIT_PROGRAM
      ? recruitDisplays(parent, fact, extra._kogane)
      : extra._kogane.rewardExpiryDisplays;
  } catch {
    return null;
  }
}

export async function captureProviderExpirySections(
  sql: SqlExecutor,
  buckets: readonly RewardBucketSqlRow[],
): Promise<RewardProviderExpirySection[]> {
  const parents = buckets.filter(isParent);
  if (parents.length === 0) return [];
  const facts: ParentFact[] = [];
  // D1 limits each statement to 100 bind parameters, below the 200-row capture bound.
  for (let offset = 0; offset < parents.length; offset += 100) {
    const chunk = parents.slice(offset, offset + 100);
    facts.push(
      ...(await sql.all<ParentFact>(
        `SELECT id,parse_run_id,metric,raw_locator,extra_json FROM balance_observations WHERE id IN (${chunk.map(() => "?").join(",")})`,
        chunk.map((row) => row.source_fact_id),
      )),
    );
  }
  const factOf = (parent: RewardBucketSqlRow): ParentFact | undefined =>
    facts.find(
      (row) => row.id === parent.source_fact_id && row.parse_run_id === parent.parse_run_id,
    );
  // A parent whose own fact is another measure (an acquisition-history lot) is
  // not a total. One whose fact cannot be read stays a section of unknown
  // coverage below, as a total's would.
  const totals = parents.filter((parent) => {
    const fact = factOf(parent);
    const metric =
      parent.program_id === RECRUIT_PROGRAM ? RECRUIT_LIMITED_METRIC : JPOINT_TOTAL_METRIC;
    return fact === undefined || fact.metric === metric;
  });
  return totals.map((parent) => {
    const metadata = displaysOf(parent, factOf(parent));
    const admitted =
      validRewardProviderExpiryDisplayMetadata(metadata) &&
      metadata.displays.every((display) => display.quantity.unitRef === parent.unit_ref)
        ? metadata
        : {
            coverage: "unknown" as const,
            reasonCode: "provider_expiry_unavailable" as const,
            displays: [],
          };
    return {
      ...admitted,
      programId: parent.program_id,
      holdingRef: parent.holding_ref,
      parentBucketRef: parent.bucket_ref,
      unitRef: parent.unit_ref,
      observedAt: observedAtValue(parent.observed_at),
      sourceFactRefs: [`balance:${parent.source_fact_id}`],
    };
  });
}
