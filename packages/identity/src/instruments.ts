import type { InstrumentIdentity } from "./types.ts";

// Explicit currency catalog: arbitrary three-letter provider codes are not ISO evidence.
const FIAT = new Set([
  "JPY",
  "USD",
  "AUD",
  "CAD",
  "CHF",
  "CNY",
  "EUR",
  "GBP",
  "HKD",
  "NZD",
  "SEK",
  "ZAR",
  "BRL",
  "SGD",
  "NOK",
  "DKK",
  "KRW",
  "TWD",
  "THB",
  "MXN",
  "TRY",
  "INR",
  "IDR",
  "PHP",
  "MYR",
  "PLN",
  "CZK",
  "HUF",
  "AED",
  "SAR",
]);

export function currencyIdentity(
  code: string,
  role: InstrumentIdentity["role"] = "unit",
): InstrumentIdentity {
  if (FIAT.has(code))
    return {
      role,
      kind: "money",
      namespace: "iso4217",
      scope: "global",
      value: code,
      label: code,
      status: "identified",
      reason: "explicit-currency-catalog",
      details: {},
    };
  if (code === "RECRUIT_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "recruit-point",
      value: code,
      label: "リクルートポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "CNH")
    return {
      role,
      kind: "money",
      namespace: "currency-variant",
      scope: "offshore-renminbi",
      value: code,
      label: "CNH (offshore renminbi)",
      status: "identified",
      reason: "offshore-variant-not-iso-cny",
      details: { variant: "offshore" },
    };
  if (code === "YODOBASHI_GOLD_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "yodobashi",
      value: code,
      label: "ゴールドポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "WESTER_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "wester",
      value: code,
      label: "WESTERポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "PONTA_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "ponta",
      value: code,
      label: "Pontaポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "MOPPY_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "moppy",
      value: code,
      label: "モッピーポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "MERPAY_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "merpay-points",
      value: code,
      label: "メルカリポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "JMB_MILE")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "jal-mileage-bank",
      value: code,
      label: "JALマイル",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "D_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "d-point",
      value: code,
      label: "dポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "EX_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "ex-point",
      value: code,
      label: "EXポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  if (code === "MDC_EXCHANGEABLE_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: "mufg-card",
      value: code,
      label: "交換可能ポイント",
      status: "provider-local",
      reason: "issuer-display-no-program-binding",
      details: {},
    };
  if (code === "V_POINT" || code === "EPOS_POINT")
    return {
      role,
      kind: "reward",
      namespace: "reward-program",
      scope: code === "EPOS_POINT" ? "epos" : "v-point",
      value: code,
      label: code === "EPOS_POINT" ? "エポスポイント" : "Vポイント",
      status: "identified",
      reason: "explicit-reward-program",
      details: {},
    };
  return {
    role,
    kind: "unknown",
    namespace: "unresolved-currency",
    scope: "provider",
    value: code,
    label: code,
    status: "unresolved",
    reason: "currency-not-in-explicit-catalog",
    details: {},
  };
}
