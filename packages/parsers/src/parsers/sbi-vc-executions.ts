import type { ArtifactMeta, Observation, Parser, ParseResult } from "../types.ts";
import {
  acceptsSbiVcDataset,
  collisionFreeTuple,
  parseSbiVcPage,
  providerExtra,
  providerTimestamp,
  requireNonEmptyString,
  SBI_VC_MAX_PAGES,
  SBI_VC_SOURCE_ACCOUNT,
  warnAttributeValueObject,
  warnNonStringFields,
  warnUnknownFields,
} from "./sbi-vc-common.ts";
import { ParseDiagnostics } from "./coverage.ts";
import { decimalText, isObject } from "./util.ts";

const RECENT_DATASET = "executions-recent-page-0001";
const HISTORICAL_DATASET = /^executions-historical-page-(\d{4})$/u;
const ITEM_FIELDS = [
  "baseCurrencyBalancePl",
  "CExecutionId",
  "CExecutionIdSubNo",
  "baseCurrencyPl",
  "baseCurrencySwapPl",
  "buySellType",
  "commissionAmount",
  "commissionCurrency",
  "currencyPair",
  "executionAmount",
  "executionDatetime",
  "executionDatetimeTimestamp",
  "executionNotifyId",
  "executionPrice",
  "executionYmdDate",
  "fxAccountId",
  "inputExecutionPerson",
  "internalMemo",
  "isAuction",
  "isCloseOrder",
  "isCorrectedOrderExec",
  "isExOrder",
  "markup",
  "orderDatetime",
  "orderPrice",
  "orderType",
  "orderYmdDate",
  "plConversionPrice",
  "productId",
  "publicMemo",
  "settlePl",
  "swapPl",
  "tradeChannelType",
  "tradePrice",
  "valueYmdDate",
] as const;
// The gateway pairs each code with the lowercase direction. The existing
// Japanese labels express the same directions (docs/sources/sbi-vc-trade.md).
const DIRECTIONS: Readonly<Record<string, { direction: "buy" | "sell"; japanese: string }>> = {
  "3": { direction: "buy", japanese: "買" },
  "1": { direction: "sell", japanese: "売" },
};

// Both retail and exchange spot trades use the same execution filter.
// The report-to-API correspondence is in docs/sources/sbi-vc-trade.md §18.
function spotDetails(
  row: Record<string, unknown>,
  quote: string,
  locator: string,
  diagnostics: ParseDiagnostics,
) {
  const ex = row["isExOrder"];
  const close = row["isCloseOrder"];
  const auction = row["isAuction"];
  if (
    !warnAttributeValueObject(ex, `${locator}.isExOrder`, diagnostics) ||
    ex["attribute"] !== "EX" ||
    ex["value"] !== "true" ||
    !warnAttributeValueObject(close, `${locator}.isCloseOrder`, diagnostics) ||
    close["attribute"] !== "new" ||
    close["value"] !== "false" ||
    typeof auction !== "boolean"
  ) {
    throw new Error(`${locator}: unrecognized spot execution kind`);
  }
  const amount = row["commissionAmount"];
  const commission = typeof amount === "string" ? decimalText(amount) : undefined;
  if (!commission || commission.text !== amount || row["commissionCurrency"] !== quote) {
    throw new Error(`${locator}: unrecognized spot commission`);
  }
  return {
    executionKind: "spot",
    venue: auction ? "exchange" : "retail",
    commission: { ...commission, currency: quote },
  };
}

export const sbiVcExecutions: Parser = {
  name: "sbi-vc-executions",
  // 0.2.1: an ISO provider timestamp whose date, clock or offset does not
  // exist is refused like the slash form (sbi-vc-common providerTimestamp);
  // every timestamp that exists reads exactly as in 0.2.0.
  // 0.2.3: a row whose `buySellType.attribute` is the label of the other
  // direction than its `value` code is refused (issue 1601).
  // 0.2.4: require a matching direction label on every execution (issue 1601).
  // 0.3.0: validate spot trade kind and expose venue and stated commission (issue 1228).
  version: "0.3.0",

  accepts(artifact: ArtifactMeta): boolean {
    return (
      acceptsSbiVcDataset(artifact, RECENT_DATASET) ||
      acceptsSbiVcDataset(artifact, HISTORICAL_DATASET)
    );
  },

  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult {
    const dataset = artifact.dataset;
    if (dataset === null) throw new Error("sbi-vc execution artifact omitted its dataset");
    const historicalMatch = HISTORICAL_DATASET.exec(dataset);
    const sourceView = dataset === RECENT_DATASET ? "recent" : "historical";
    const expectedPageNumber = sourceView === "recent" ? 0 : Number(historicalMatch?.[1] ?? 0) - 1;
    if (
      !Number.isSafeInteger(expectedPageNumber) ||
      expectedPageNumber < 0 ||
      expectedPageNumber >= SBI_VC_MAX_PAGES
    ) {
      throw new Error(`${dataset}: historical page suffix is invalid`);
    }
    const page = parseSbiVcPage(bytes, dataset, expectedPageNumber);
    if (sourceView === "recent" && page.totalSize > page.pageSize) {
      throw new Error(`${dataset}: recent view exceeds its single collected page`);
    }
    const diagnostics = new ParseDiagnostics();
    const observations: Observation[] = [];
    const observedAt = providerTimestamp(page.meta["timestamp"]);
    const externalIds = new Set<string>();

    page.list.forEach((entry: unknown, index: number) => {
      const locator = `json:$.body.list[${index}]`;
      if (!isObject(entry)) {
        throw new Error(`${locator}: expected an execution object`);
      }
      warnUnknownFields(entry, ITEM_FIELDS, locator, diagnostics);
      warnNonStringFields(
        entry,
        ITEM_FIELDS.filter(
          (field) =>
            ![
              "buySellType",
              "isAuction",
              "isCloseOrder",
              "isCorrectedOrderExec",
              "isExOrder",
              "executionNotifyId",
              "markup",
            ].includes(field),
        ),
        locator,
        diagnostics,
      );
      if (typeof entry["isCorrectedOrderExec"] !== "boolean") {
        diagnostics.warnings.push(
          `${locator}.isCorrectedOrderExec: expected a boolean; raw value preserved`,
        );
      }
      for (const field of ["executionNotifyId", "markup"] as const) {
        if (entry[field] !== null && typeof entry[field] !== "string") {
          diagnostics.warnings.push(
            `${locator}.${field}: expected a string or null; raw value preserved`,
          );
        }
      }
      const executionId = requireNonEmptyString(entry, "CExecutionId", locator);
      const executionSubNumber = requireNonEmptyString(entry, "CExecutionIdSubNo", locator);
      const productId = requireNonEmptyString(entry, "productId", locator);
      const currencyPair = requireNonEmptyString(entry, "currencyPair", locator);
      const pairMatch = currencyPair.match(/^([A-Z0-9]+)\/([A-Z0-9]+)$/u);
      if (!pairMatch) {
        throw new Error(`${locator}.currencyPair: expected the audited BASE/QUOTE form`);
      }
      const spot = spotDetails(entry, pairMatch[2]!, locator, diagnostics);
      const quantity = decimalText(entry["executionAmount"]);
      const price = decimalText(entry["executionPrice"]);
      if (!quantity) {
        throw new Error(`${locator}.executionAmount: expected an exact decimal`);
      }
      if (!price) {
        throw new Error(`${locator}.executionPrice: expected an exact decimal`);
      }
      const buySell = entry["buySellType"];
      const buySellObject = warnAttributeValueObject(buySell, `${locator}.buySellType`, diagnostics)
        ? buySell
        : undefined;
      const buySellValue = buySellObject?.["value"];
      const coded =
        typeof buySellValue === "string" && Object.hasOwn(DIRECTIONS, buySellValue)
          ? DIRECTIONS[buySellValue]
          : undefined;
      if (coded === undefined)
        throw new Error(`${locator}.buySellType.value: unknown execution direction`);
      const buySellLabel = buySellObject?.["attribute"];
      if (buySellLabel !== coded.direction && buySellLabel !== coded.japanese) {
        throw new Error(`${locator}.buySellType: attribute label disagrees with the value code`);
      }
      const direction = coded.direction;
      const asOf = providerTimestamp(entry["executionDatetime"]);
      if (asOf === undefined) {
        throw new Error(`${locator}.executionDatetime: timestamp format is not recognized`);
      }
      const externalId = collisionFreeTuple(executionId, executionSubNumber);
      if (externalIds.has(externalId)) {
        throw new Error(`${locator}: duplicate composite execution identity`);
      }
      externalIds.add(externalId);
      observations.push({
        kind: "transaction",
        sourceAccount: SBI_VC_SOURCE_ACCOUNT,
        externalId,
        description: productId,
        asOf,
        ...(observedAt !== undefined ? { observedAt } : {}),
        rawLocator: locator,
        extra: providerExtra(entry, page, ["list"], {
          sourceView,
          externalIdComponents: [executionId, executionSubNumber],
          direction,
          ...spot,
          quantity: { ...quantity, currency: pairMatch[1] },
          price: { ...price, currency: pairMatch[2] },
          currencyPair: { base: pairMatch[1], quote: pairMatch[2] },
        }),
      });
    });
    return { observations, warnings: diagnostics.warnings };
  },
};
