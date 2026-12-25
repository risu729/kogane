import { validRelayAccess } from "./relay-access.mjs";

const REQUEST_KEYS = new Set(["credentialJson", "relayToken", "relayUrl", "storedReportPeriods"]);

/** The Worker's collection request, or an error that names only what was wrong. */
export function parseCredentialRequest(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !REQUEST_KEYS.has(key)) ||
    typeof value.credentialJson !== "string" ||
    !validRelayAccess(value)
  ) {
    throw new Error("request-shape");
  }
  const storedReportPeriods =
    value.storedReportPeriods === undefined ? [] : value.storedReportPeriods;
  if (
    !Array.isArray(storedReportPeriods) ||
    storedReportPeriods.length > 1200 ||
    new Set(storedReportPeriods).size !== storedReportPeriods.length ||
    storedReportPeriods.some(
      (period) => typeof period !== "string" || !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period),
    )
  )
    throw new Error("request-shape");
  const credential = JSON.parse(value.credentialJson);
  if (
    !credential ||
    typeof credential !== "object" ||
    Array.isArray(credential) ||
    Object.keys(credential).sort().join(",") !== "accountNumber,branchNumber,powerDirectPassword" ||
    typeof credential.branchNumber !== "string" ||
    !/^\d{3}$/u.test(credential.branchNumber) ||
    typeof credential.accountNumber !== "string" ||
    !/^\d{7}$/u.test(credential.accountNumber) ||
    typeof credential.powerDirectPassword !== "string" ||
    credential.powerDirectPassword.length === 0 ||
    credential.powerDirectPassword.length > 128
  ) {
    throw new Error("credential-shape");
  }
  return {
    credential,
    storedReportPeriods,
    relayToken: value.relayToken,
    relayUrl: value.relayUrl,
  };
}
