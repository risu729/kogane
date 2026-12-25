import { useQuery } from "@tanstack/react-query";
import { ApiError, getJson, useFeatures } from "./api.ts";
import type { PortfolioValue } from "../../../packages/domain/src/portfolio-value.ts";
import {
  ASSET_VALUE_PATH,
  validAssetValue,
} from "../../../packages/observation-shared/src/asset-value-contract.ts";

/**
 * The yen value of the assets on `date` (`YYYY-MM-DD`, Asia/Tokyo). Served
 * wherever the reported state is, so it follows `reportedStateOnDate`. The
 * page shows every item with its price and rate, so it asks for `detail=full`
 * and refuses any other shape.
 */
export function useAssetValue(date: string) {
  const features = useFeatures();
  return useQuery({
    queryKey: ["asset-value", date],
    enabled: features.known && features.reportedStateOnDate,
    queryFn: async ({ signal }) => {
      const answer = await getJson<PortfolioValue & { apiVersion: 2 }>(
        `${ASSET_VALUE_PATH}?${new URLSearchParams({ date, detail: "full" })}`,
        signal,
      );
      if (!validAssetValue(answer))
        throw new ApiError(
          200,
          "受信したデータの形式が対応していません。接続先を確認してください。",
        );
      return answer;
    },
    retry: false,
  });
}
