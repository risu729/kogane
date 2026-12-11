// The collector records each provider login before it submits it (ADR 0140),
// so the Processor's login-notice owner finds the row when the notice arrives.
import { describe, expect, it } from "bun:test";
import { collectDomesticArtifacts, collectForeignArtifacts } from "../src/sbi";
import type { Transport } from "../src/transport";
import type { SbiCredential, SbiEndpoints, SbiHandshakeKey } from "../src/types";

const endpoints: SbiEndpoints = {
  authEntryUrl: "https://login.example.test/login/entry",
  mtsBaseUrl: "https://mts.example.test",
  foreignStockBaseUrl: "https://foreign.example.test",
  mainSiteBaseUrl: "https://main.example.test",
};

function recordingTransport(calls: string[]): Transport {
  return {
    fetch: async () => {
      throw new Error("no network in this test");
    },
    op: async (name) => {
      calls.push(`op:${name}`);
      throw new Error("stop after the first operation");
    },
    secret: () => {},
  };
}

const options = (calls: string[]) => ({
  endpoints,
  credential: {} as SbiCredential,
  handshakeKey: {} as SbiHandshakeKey,
  transport: recordingTransport(calls),
  recordLogin: async (channel: "kabu-app" | "foreign-kabu-app") => {
    calls.push(`record:${channel}`);
  },
});

describe("login records", () => {
  it("records the domestic app login before the passkey login is submitted", async () => {
    const calls: string[] = [];
    await expect(collectDomesticArtifacts(options(calls))).rejects.toThrow();
    expect(calls).toEqual(["record:kabu-app", "op:passkey-login"]);
  });

  it("records the foreign app login before the passkey login is submitted", async () => {
    const calls: string[] = [];
    await expect(collectForeignArtifacts(options(calls))).rejects.toThrow();
    expect(calls).toEqual(["record:foreign-kabu-app", "op:passkey-login"]);
  });
});
