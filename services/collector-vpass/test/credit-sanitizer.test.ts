import { expect, test } from "bun:test";
import {
  projectedBenefitEnvelopeBytes,
  sanitizedCreditEnvelopeBytes,
  sanitizedEnvelopeBytes,
} from "../src/sanitize";
import {
  authori,
  benefitCapture,
  mysetAnswer,
  revo,
} from "../../../packages/parsers/test/fixtures/vpass-credit";
import { vpassCreditRunPlan } from "../src/shared-collection";
import { envelope } from "../../../packages/parsers/test/fixtures/vpass-credit";
test("credit sanitizer keeps Authori financial data and precision while removing auth and card references", () => {
  const source = authori();
  const raw = JSON.stringify({
    ...source,
    header: {
      ...source.header,
      authToken: "synthetic-secret",
      cardIdentifyKey: "synthetic-card-key",
    },
  });
  const sanitized = new TextDecoder().decode(
    sanitizedCreditEnvelopeBytes(raw, "credit_json_invalid"),
  );
  expect(sanitized).toContain('"authoriShokaiVo":{');
  expect(sanitized).toContain('"cardBalance":"123"');
  expect(sanitized).not.toContain("synthetic-secret");
  expect(sanitized).not.toContain("synthetic-card-key");
  expect(sanitized).not.toContain("externalId");
  const old = new TextDecoder().decode(sanitizedEnvelopeBytes(raw, "credit_json_invalid"));
  expect(old).toContain('"AuthoriShokaiDisplayServiceBean":"<redacted-vpass-sensitive>"');
});
test("benefit projection keeps the meter and drops the contract, its dates and the settings", () => {
  const stored = (value: unknown) =>
    JSON.parse(
      new TextDecoder().decode(projectedBenefitEnvelopeBytes(JSON.stringify(value))),
    ) as unknown;
  expect(stored(mysetAnswer())).toEqual(benefitCapture());
  expect(stored(mysetAnswer(null))).toEqual(benefitCapture(null));
  expect(() => stored({ ...mysetAnswer(), body: { content: {} } })).toThrow("benefit_json_invalid");
});
test("snapshot run keeps the existing card-NNN plus durable-binding unit shape", async () => {
  const run = {
    sessionRunId: "synthetic-session",
    cardLabel: "card-001",
    startedAt: "2026-01-01T00:00:00Z",
    completedAt: "2026-01-01T00:01:00Z",
    cardListRawJson: JSON.stringify(
      envelope({
        DropdownListInitDisplayServiceBean: {
          multiCardInfoList: [{ name: "Synthetic card 1", value: "synthetic-key" }],
        },
      }),
    ),
    selectCardRawJson: JSON.stringify(envelope({})),
    webMeisaiTopRawJson: JSON.stringify(envelope({})),
    months: {},
  };
  const { plan } = await vpassCreditRunPlan(run, {
    authori: JSON.stringify(authori()),
    revo: JSON.stringify(revo()),
  });
  const wrongCard = { ...revo(), header: envelope({}, 2).header };
  await expect(
    vpassCreditRunPlan(run, {
      authori: JSON.stringify(authori()),
      revo: JSON.stringify(wrongCard),
    }),
  ).rejects.toThrow("credit_binding_mismatch");
  const answers = { authori: JSON.stringify(authori()), revo: JSON.stringify(revo()) };
  const { plan: withBenefit, benefitFailure } = await vpassCreditRunPlan(run, {
    ...answers,
    benefit: JSON.stringify(mysetAnswer()),
  });
  expect(benefitFailure).toBeNull();
  expect(withBenefit.run.units[0]).toMatchObject({ artifactCount: 6, coverageStatus: "complete" });
  expect(
    withBenefit.run.transformations.find((row) => row.outputArtifactKey === "credit/benefit.json"),
  ).toMatchObject({ transformerId: "vpass-benefit-projection", transformerVersion: "v1" });
  const hidden = (meter: Record<string, unknown>) => {
    const answer = mysetAnswer(null);
    Object.assign(answer.body.content.MysetInfoDisplayServiceBean.UseMeterAreaDisplayVo, meter);
    return JSON.stringify(answer);
  };
  const withStatus = (useMeterInfoAreaDataStatus: unknown) => {
    const answer = mysetAnswer(null);
    Object.assign(answer.body.content.MysetInfoDisplayServiceBean, { useMeterInfoAreaDataStatus });
    return JSON.stringify(answer);
  };
  // Another card's answer, one without the meter, a hidden one with fields or one
  // with a status that is no text costs only the benefit capture.
  for (const [benefit, benefitFailure] of [
    [JSON.stringify(mysetAnswer("123456", 2)), "card_mismatch"],
    [JSON.stringify(envelope({})), "answer_invalid"],
    [hidden({ usageAmount: "123456" }), "answer_invalid"],
    [hidden({ newField: "1" }), "answer_invalid"],
    [withStatus({ code: "99" }), "answer_invalid"],
    [withStatus(["99"]), "answer_invalid"],
    [withStatus(null), "answer_invalid"],
    [undefined, "not_read"],
  ] as const)
    expect(await vpassCreditRunPlan(run, { ...answers, benefit })).toEqual({
      plan,
      benefitFailure,
    });
  expect(plan.run.runId).toBe("synthetic-session-credit-card-001");
  expect(plan.run.acquisitionSessionRef).toBe("synthetic-session");
  expect(plan.run.units).toHaveLength(2);
  expect(plan.run.units[0]).toMatchObject({
    unitKey: "card-001",
    artifactCount: 5,
    coverageStatus: "complete",
  });
  expect(plan.run.units[1]?.unitKey).toMatch(/^vpass-card-v2-[a-f0-9]{64}$/u);
  expect(
    plan.run.transformations
      .filter((row) => row.outputArtifactKey.startsWith("credit/"))
      .map((row) => row.transformerId),
  ).toEqual(["vpass-credit-json-sanitizer", "vpass-credit-json-sanitizer"]);
  // Installment and cashing debt are noticed per card (ADR 0152).
  const usage = async (fields: Record<string, unknown>, cashback?: string) => {
    const source = authori();
    Object.assign(source.body.content.AuthoriShokaiDisplayServiceBean.authoriShokaiVo, fields);
    const { reports } = (
      await vpassCreditRunPlan(run, {
        authori: JSON.stringify(source),
        revo: JSON.stringify(revo()),
        cashback,
      })
    ).plan.run;
    return Object.fromEntries(
      reports
        .filter((report) => report.reportKind === "usage-check")
        .map((report) => [report.reportRef, report.outcome]),
    );
  };
  const installment = "usage-check.installment-balance.card-001";
  const cashing = "usage-check.cashing-balance.card-001";
  const carried = "usage-check.cashback-balance.card-001";
  const answer = (fields: Record<string, unknown>, card = 1, header = {}) => {
    const whole = envelope(
      {
        VmValueShokaiDisplayServiceBean: {
          balanceAllKingaku: "0",
          balanceVpKingaku: "0",
          balanceOtherKingaku: "0",
          ...fields,
        },
      },
      card,
    );
    return JSON.stringify({ ...whole, header: { ...whole.header, ...header } });
  };
  expect(await usage({ divisionBalance: "0" }, answer({}))).toEqual({
    [installment]: "success",
    [cashing]: "success",
    [carried]: "success",
  });
  expect(
    await usage(
      { divisionBalance: "12", cashingOnceBalance: "3" },
      answer({ balanceAllKingaku: "1,234", balanceOtherKingaku: "1,234" }),
    ),
  ).toEqual({
    [installment]: "partial",
    [cashing]: "partial",
    [carried]: "partial",
  });
  for (const unread of [
    undefined,
    "not json",
    "{}",
    answer({ balanceVpKingaku: "" }),
    // Another card's zero, and one of a session that is not signed in.
    answer({}, 2),
    answer({}, 1, { loginFlg: false }),
    answer({}, 1, { vpSessionBean: undefined }),
  ])
    expect((await usage({ divisionBalance: "0" }, unread))[carried]).toBe("failed");
  for (const unread of [
    { divisionBalance: "", cashingBalance: null },
    { divisionBalance: "0", dataNotFindFlag: true },
  ])
    expect(await usage(unread)).toEqual({
      [installment]: "failed",
      [cashing]: "failed",
      [carried]: "failed",
    });
});
