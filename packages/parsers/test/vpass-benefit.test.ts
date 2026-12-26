import { expect, test } from "bun:test";
import { vpassBenefitProgress } from "../src/parsers/vpass-benefit.ts";
import type { ArtifactMeta } from "../src/types.ts";
import { benefitCapture } from "./fixtures/vpass-credit.ts";

const meta: ArtifactMeta = {
  id: 1,
  sourceId: "vpass",
  dataset: "benefit-progress",
  artifactKey: "credit/benefit.json",
  fetchUnitKey: "card-001",
  runStatus: "success",
  runFailureCount: 0,
  url: null,
  mime: "application/json",
  fetchedAt: "2099-01-01T10:00:00Z",
  sha256: "0".repeat(64),
};
const parse = (value: unknown, artifact = meta) =>
  vpassBenefitProgress.parse(new TextEncoder().encode(JSON.stringify(value)), artifact);
const meterOf = (capture: ReturnType<typeof benefitCapture>) =>
  capture.body.content.MysetInfoDisplayServiceBean.UseMeterAreaDisplayVo;

test("the amount so far is a dated period total of the card", () => {
  const result = parse(benefitCapture("0123456"));
  expect(result.observations).toEqual([
    {
      kind: "balance",
      sourceAccount: "vpass:card-001",
      metric: "reported_benefit_spending_yen",
      amountText: "123456",
      amountScale: 0,
      instrument: "JPY",
      // Two days before `createDate`, as the page prints it, across a year end.
      asOf: "2098-12-30",
      rawLocator:
        "json:$.body.content.MysetInfoDisplayServiceBean.UseMeterAreaDisplayVo.usageAmount",
      extra: {
        displayPattern: "1",
        annualCode: "1",
        annual: "1",
        _kogane: {
          nonAdditive: true,
          periodStart: "2098-05-01",
          periodEnd: "2099-04-30",
          pointGrantDate: "2099-05-31",
          inquiryDate: "2099-01-01",
        },
      },
    },
  ]);
  expect(result.coverage?.[0]).toMatchObject({ completeness: "complete", observedCount: 1 });
});

test("a period with no spending yet is zero, a card without the benefit is an empty container", () => {
  expect(parse(benefitCapture("0")).observations).toMatchObject([{ amountText: "0" }]);
  const without = parse(benefitCapture(null));
  expect(without.observations).toEqual([]);
  expect(without.coverage?.[0]).toMatchObject({
    completeness: "complete",
    absenceMeaning: "complete-empty",
  });
});

test("an unknown programme, amount, date, status or session is refused", () => {
  for (const [field, value, code] of [
    ["displayPattern", "9", "vpass_benefit_pattern_unknown"],
    ["usageAmount", "", "vpass_benefit_amount_invalid"],
    ["usageAmount", "-1", "vpass_benefit_amount_invalid"],
    ["usageAmount", "1,000", "vpass_benefit_amount_invalid"],
    ["totalEndDate", "20990231", "vpass_benefit_date_invalid"],
    ["totalEndDate", "20980430", "vpass_benefit_period_invalid"],
    ["createDate", "20990101", "vpass_benefit_date_invalid"],
    ["pointGrantDate", "", "vpass_benefit_date_invalid"],
    ["annualCode", 1, "vpass_benefit_meter_type"],
    ["unexpected", "1", "vpass_benefit_meter_shape"],
  ] as const) {
    const capture = benefitCapture();
    meterOf(capture)[field] = value;
    expect(() => parse(capture)).toThrow(code);
  }
  const missing = benefitCapture();
  delete meterOf(missing)["totalStartDate"];
  expect(() => parse(missing)).toThrow("vpass_benefit_meter_shape");

  for (const change of [
    { useMeterInfoAreaDataStatus: "99" },
    { useMeterInfoAreaDisplayFlag: "2" },
  ]) {
    const capture = benefitCapture();
    Object.assign(capture.body.content.MysetInfoDisplayServiceBean, change);
    expect(() => parse(capture)).toThrow(/vpass_benefit_(?:status|flag)_unknown/u);
  }
  // Hidden, yet with a status or with values: neither shape that was observed.
  for (const useMeterInfoAreaDataStatus of ["00", "", null]) {
    const hiddenStatus = benefitCapture(null);
    Object.assign(hiddenStatus.body.content.MysetInfoDisplayServiceBean, {
      useMeterInfoAreaDataStatus,
    });
    expect(() => parse(hiddenStatus)).toThrow("vpass_benefit_bean_invalid");
  }
  const hiddenValues = benefitCapture(null);
  meterOf(hiddenValues)["usageAmount"] = "1";
  expect(() => parse(hiddenValues)).toThrow("vpass_benefit_flag_unknown");
  // Shown, yet without its status.
  const noStatus = benefitCapture(null);
  Object.assign(noStatus.body.content.MysetInfoDisplayServiceBean, {
    useMeterInfoAreaDisplayFlag: "1",
  });
  expect(() => parse(noStatus)).toThrow("vpass_benefit_bean_invalid");
  for (const change of [{ loginFlg: false }, { resultCode: "9999" }, { transitTo: "login" }]) {
    const capture = benefitCapture();
    Object.assign(capture.header, change);
    expect(() => parse(capture)).toThrow("vpass_benefit_session_invalid");
  }
  expect(() => parse(benefitCapture(), { ...meta, runStatus: "partial" })).toThrow(
    "vpass_benefit_capture_incomplete",
  );
  expect(() => parse(benefitCapture(), { ...meta, fetchUnitKey: "run" })).toThrow(
    "vpass_benefit_card_invalid",
  );
});
