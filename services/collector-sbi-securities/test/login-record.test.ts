// The collector records each provider login before it submits it (ADR 0140),
// so the Processor's login-notice owner finds the row when the notice arrives.
import { describe, expect, it } from "bun:test";
import { collectDomesticArtifacts, collectForeignArtifacts } from "../src/sbi";
import { ASSERTION } from "../../../packages/collection/test/login-fixture";
import { transportOf } from "../src/transport";
import type { SbiEndpoints, SbiHandshakeKey } from "../src/types";
import { passkeySite } from "./passkey-fixture";

const endpoints: SbiEndpoints = {
  authEntryUrl: "https://login.sbisec.co.jp/login/entry",
  mtsBaseUrl: "https://mts.example.test",
  foreignStockBaseUrl: "https://foreign.example.test",
  mainSiteBaseUrl: "https://main.example.test",
};

const options = (calls: string[]) => ({
  endpoints,
  sign: async () => {
    calls.push("sign");
    return ASSERTION;
  },
  handshakeKey: { publicKeyParam: "synthetic" } as SbiHandshakeKey,
  transport: {
    ...transportOf({}),
    fetch: passkeySite((_body, url) => {
      calls.push(`submit:${url.searchParams.get("cccid")}`);
      return new Response(null, { status: 403 });
    }),
  },
  recordLogin: async (channel: "kabu-app" | "foreign-kabu-app") => {
    calls.push(`record:${channel}`);
  },
});

describe("login records", () => {
  it("records the domestic app login after the signature and before it is submitted", async () => {
    const calls: string[] = [];
    await expect(collectDomesticArtifacts(options(calls))).rejects.toThrow("HTTP 403");
    expect(calls).toEqual(["sign", "record:kabu-app", "submit:kabu-app"]);
  });

  it("records the foreign app login after the signature and before it is submitted", async () => {
    const calls: string[] = [];
    await expect(collectForeignArtifacts(options(calls))).rejects.toThrow("HTTP 403");
    expect(calls).toEqual(["sign", "record:foreign-kabu-app", "submit:foreign-kabu-app"]);
  });
});
