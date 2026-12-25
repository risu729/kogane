import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { getJson, useFeatures } from "./api.ts";
import {
  ACTIVITY_PATH,
  type FilteredActivity,
} from "../../../packages/observation-shared/src/activity-contract.ts";

/** The two kinds the page lists, each on the one basis its figures are on. */
export const ACTIVITY_LISTS = {
  transfer: "cash-movement",
  trade: "trade-date",
} as const;
export type ActivityListKind = keyof typeof ACTIVITY_LISTS;

/** The key prefix of every page read here: a stale plan reads them again. */
export const ACTIVITY_READS = [["activity"]] as const;

/**
 * One page of the recorded events of one kind; `cursor` null is the first. The
 * page before stays while the next is read, so the pressed pager button keeps
 * the focus (docs/frontend.md).
 */
export function useActivity(kind: ActivityListKind, cursor: string | null, wanted = true) {
  const features = useFeatures();
  return useQuery({
    queryKey: ["activity", kind, cursor],
    enabled: wanted && features.known && features.economicEvents,
    placeholderData: keepPreviousData,
    queryFn: ({ signal }) => {
      const search = new URLSearchParams({ basis: ACTIVITY_LISTS[kind], kind });
      if (cursor !== null) search.set("cursor", cursor);
      return getJson<FilteredActivity>(`${ACTIVITY_PATH}?${search}`, signal);
    },
    retry: false,
  });
}
