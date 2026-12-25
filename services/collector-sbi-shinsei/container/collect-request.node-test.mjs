import assert from "node:assert/strict";
import test from "node:test";
import { parseCredentialRequest } from "./collect-request.mjs";

const relayToken = "t".repeat(32);
const credential = {
  accountNumber: "0345678",
  branchNumber: "012",
  powerDirectPassword: "synthetic-secret",
};
const credentialJson = JSON.stringify(credential);
const relayUrl = "wss://relay.example/tcp";

test("a request names its credential, its relay and nothing else", () => {
  assert.deepEqual(parseCredentialRequest({ credentialJson, relayToken, relayUrl }), {
    credential,
    storedReportPeriods: [],
    relayToken,
    relayUrl,
  });
  // The internal relay has no token.
  const internal = {
    credentialJson,
    relayUrl: "ws://relay.internal/tcp",
    storedReportPeriods: ["2026-01"],
  };
  assert.deepEqual(parseCredentialRequest(internal).storedReportPeriods, ["2026-01"]);
  for (const [value, code] of [
    [{ credentialJson, relayToken, relayUrl, loginUrl: "https://elsewhere.invalid" }, "request"],
    [{ credentialJson, relayUrl }, "request"],
    [{ credentialJson, relayToken, relayUrl: "ws://relay.example/tcp" }, "request"],
    [{ ...internal, relayToken }, "request"],
    [{ relayToken, relayUrl }, "request"],
    [{ ...internal, storedReportPeriods: ["2026-13"] }, "request"],
    [null, "request"],
    [{ ...internal, credentialJson: "{}" }, "credential"],
  ])
    assert.throws(() => parseCredentialRequest(value), { message: `${code}-shape` });
});
