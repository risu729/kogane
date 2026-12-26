import type { ArtifactMeta, BalanceObservation, Parser, ParseResult } from "../types.ts";
import { containerClaim } from "./coverage.ts";
import { decodeUtf8, unitScopeAdmitted } from "./util.ts";
import { exactKeys, strictObject } from "./sbi-strict.ts";

/** The fields the collector keeps of the page's meter (`vpass-benefit-projection` v1). */
const METER_KEYS = [
  "displayPattern",
  "annualCode",
  "annual",
  "usageAmount",
  "totalStartDate",
  "totalEndDate",
  "pointGrantDate",
  "inquiryDate",
  "createDate",
];
/** The card programmes the page has a block for; each shows `usageAmount` as the amount so far. */
const PATTERN = /^[1-8A-D]$/u;
const LOCATOR = "json:$.body.content.MysetInfoDisplayServiceBean";
const DAY_MS = 86_400_000;

function day(value: unknown): string {
  const match = typeof value === "string" ? /^(\d{4})(\d{2})(\d{2})$/u.exec(value) : null;
  if (match === null) throw new Error("vpass_benefit_date_invalid");
  const iso = `${match[1]}-${match[2]}-${match[3]}`;
  const time = Date.parse(`${iso}T00:00:00Z`);
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== iso)
    throw new Error("vpass_benefit_date_invalid");
  return iso;
}

function meterObservation(
  meter: Record<string, unknown>,
  artifact: ArtifactMeta,
): BalanceObservation {
  const card = artifact.fetchUnitKey;
  if (typeof card !== "string" || !/^card-\d{3}$/u.test(card))
    throw new Error("vpass_benefit_card_invalid");
  exactKeys(meter, METER_KEYS, "vpass_benefit_meter_shape");
  const { displayPattern, annualCode, annual, usageAmount, createDate } = meter;
  if (typeof displayPattern !== "string" || !PATTERN.test(displayPattern))
    throw new Error("vpass_benefit_pattern_unknown");
  if (typeof annualCode !== "string" || typeof annual !== "string")
    throw new Error("vpass_benefit_meter_type");
  if (typeof usageAmount !== "string" || !/^\d{1,12}$/u.test(usageAmount))
    throw new Error("vpass_benefit_amount_invalid");
  if (typeof createDate !== "string" || !/^\d{14}$/u.test(createDate))
    throw new Error("vpass_benefit_date_invalid");
  const periodStart = day(meter["totalStartDate"]);
  const periodEnd = day(meter["totalEndDate"]);
  if (periodStart > periodEnd) throw new Error("vpass_benefit_period_invalid");
  // The page states the amount as of two days before `createDate`.
  const updatedOn = new Date(Date.parse(`${day(createDate.slice(0, 8))}T00:00:00Z`) - 2 * DAY_MS)
    .toISOString()
    .slice(0, 10);
  return {
    kind: "balance",
    sourceAccount: `vpass:${card}`,
    metric: "reported_benefit_spending_yen",
    amountText: BigInt(usageAmount).toString(),
    amountScale: 0,
    instrument: "JPY",
    asOf: updatedOn,
    rawLocator: `${LOCATOR}.UseMeterAreaDisplayVo.usageAmount`,
    extra: {
      displayPattern,
      annualCode,
      annual,
      _kogane: {
        nonAdditive: true,
        periodStart,
        periodEnd,
        pointGrantDate: day(meter["pointGrantDate"]),
        inquiryDate: day(meter["inquiryDate"]),
      },
    },
  };
}

/**
 * The spending counted toward a card's yearly benefit (特典達成状況, ADR 0105
 * amendment 2026-12-24). It is a total of a period, never a balance. A card
 * without the benefit states so, and yields a complete, empty container.
 */
export const vpassBenefitProgress: Parser = {
  name: "vpass-benefit-progress",
  version: "1.0.1",
  accepts: (artifact) =>
    artifact.sourceId === "vpass" &&
    artifact.dataset === "benefit-progress" &&
    artifact.mime === "application/json",
  parse(bytes: Uint8Array, artifact: ArtifactMeta): ParseResult {
    if (
      (artifact.runStatus !== "success" || artifact.runFailureCount !== 0) &&
      !unitScopeAdmitted(artifact)
    )
      throw new Error("vpass_benefit_capture_incomplete");
    const root = strictObject(JSON.parse(decodeUtf8(bytes)), "vpass_benefit_envelope_invalid");
    exactKeys(root, ["header", "body"], "vpass_benefit_envelope_invalid");
    const header = strictObject(root["header"], "vpass_benefit_header_invalid");
    exactKeys(header, ["resultCode", "transitTo", "loginFlg"], "vpass_benefit_header_invalid");
    if (
      ![0, "0", "0000"].includes(header["resultCode"] as never) ||
      header["loginFlg"] !== true ||
      header["transitTo"] !== ""
    )
      throw new Error("vpass_benefit_session_invalid");
    const content = strictObject(
      strictObject(root["body"], "vpass_benefit_body_invalid")["content"],
      "vpass_benefit_body_invalid",
    );
    const bean = strictObject(content["MysetInfoDisplayServiceBean"], "vpass_benefit_bean_invalid");
    const flag = bean["useMeterInfoAreaDisplayFlag"];
    // A card without the benefit has no status field at all.
    exactKeys(
      bean,
      [
        "useMeterInfoAreaDisplayFlag",
        ...(flag === "0" ? [] : ["useMeterInfoAreaDataStatus"]),
        "UseMeterAreaDisplayVo",
      ],
      "vpass_benefit_bean_invalid",
    );
    const meter = strictObject(bean["UseMeterAreaDisplayVo"], "vpass_benefit_meter_shape");
    const observations: BalanceObservation[] = [];
    if (flag === "1") {
      if (bean["useMeterInfoAreaDataStatus"] !== "00")
        throw new Error("vpass_benefit_status_unknown");
      observations.push(meterObservation(meter, artifact));
    } else if (flag !== "0" || Object.keys(meter).length !== 0)
      throw new Error("vpass_benefit_flag_unknown");
    return {
      observations,
      warnings: [],
      issues: [],
      coverage: [
        containerClaim({
          artifact,
          issues: [],
          observedCount: observations.length,
          expectedCount: observations.length,
          evidenceRefs: [`${LOCATOR}.useMeterInfoAreaDisplayFlag`],
        }),
      ],
    };
  },
};
