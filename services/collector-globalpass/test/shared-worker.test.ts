// U09 (G1-15): the GLOBAL PASS Worker writes a finished run where
// COLLECTION_TARGET says, end to end with the container mocked away.
//
// The fixture is the same synthetic variant-B activity page the collection
// suite builds, so the real sanitizer runs before anything is planned. No
// provider is contacted and no real statement appears anywhere.
import { FakeContainer } from "../../../packages/collection/test/fake-container";
import { describe, expect, mock, spyOn, test } from "bun:test";
import { FakeR2Bucket } from "../../../packages/collection/test/fake-bucket";
import { objectKey, readTerminal, terminalKey } from "../../../packages/collection/src/index";
import { artifactFilename, GLOBALPASS_SCHEMA_VERSION } from "../src/model";

let container: {
  beginRun(): Promise<void>;
  fetch(request: Request): Promise<Response>;
  endRun(): Promise<{ destroyed: boolean }>;
};
/** The container that collected before. It only stands aside. */
const previous = { standAside: async (): Promise<void> => undefined };
mock.module("@cloudflare/containers", () => ({
  Container: FakeContainer,
  getContainer: () => previous,
}));
const { runCollection } = await import("../src/worker");

function fixtureHtml(): string {
  return (
    "<!DOCTYPE html><html><head></head><body><h1>ご利用明細</h1>" +
    '<input type="hidden" name="cc" value="01006">' +
    '<input type="hidden" name="engUseFlg" value="0">' +
    '<input type="hidden" name="nablarch_needs_hidden_encryption" value="1">' +
    ["private-state1", "private-state2", "private-state3", ""]
      .map((value) => `<input type="hidden" name="nablarch_hidden" value="${value}">`)
      .join("") +
    '<input type="hidden" name="nablarch_submit" value="1">'.repeat(4) +
    "<form></form>".repeat(5) +
    "</body></html>"
  );
}

async function trigger(target: string | undefined) {
  const records = [
    {
      type: "metadata",
      availableMonths: ["2099-02", "2099-01"],
      selectedMonths: ["2099-02", "2099-01"],
      browserVersion: "synthetic",
    },
    { type: "artifact", month: "2099-02", page: 1, pageCount: 1, html: fixtureHtml() },
    { type: "artifact", month: "2099-01", page: 1, pageCount: 1, html: fixtureHtml() },
  ];
  container = {
    async beginRun() {},
    async fetch() {
      return new Response(records.map((record) => JSON.stringify(record)).join("\n") + "\n", {
        status: 200,
      });
    },
    async endRun() {
      return { destroyed: true };
    },
  };
  const data = new FakeR2Bucket();
  const importerCalls: string[] = [];
  const staged: string[] = [];
  const spies = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "warn").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
  try {
    const env = {
      GLOBALPASS_ID: "private-user",
      GLOBALPASS_PASSWORD: "private-password",
      RELAY_TOKEN: "private-relay-token",
      RELAY_PUBLIC_URL: "wss://relay.test/tcp?network=tamia",
      COLLECTOR_SCHEMA_VERSION: GLOBALPASS_SCHEMA_VERSION,
      ...(target === undefined ? {} : { COLLECTION_TARGET: target }),
      COLLECTOR_CONTAINER: {},
      COLLECTOR: { getByName: () => container },
      DATA: data,
      SNAPSHOTS: {
        async put(key: string) {
          staged.push(key);
        },
      },
      RAW_EVIDENCE_IMPORTER: {
        async fetch(request: Request) {
          const { manifestKey } = (await request.json()) as { manifestKey: string };
          importerCalls.push(manifestKey);
          return Response.json({
            source: "prestia-globalpass",
            manifestKey,
            status: "sealed",
            centralRunId: 1,
            artifactCount: 3,
            sealed: true,
            finalChunkAllObjectsReused: false,
          });
        },
      },
    };
    const response = await runCollection(env as unknown as Env, "daily");
    return {
      response,
      result: response,
      data,
      importerCalls,
      staged,
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe("G1-15 the collector writes the run where COLLECTION_TARGET says", () => {
  test("an unset retired target variable still writes only to DATA", async () => {
    const { response, result, data, importerCalls, staged } = await trigger(undefined);
    expect(response.status).toBe("success");
    expect(result.status).toBe("success");
    expect(importerCalls).toEqual([]);
    expect(staged).toEqual([]);
    expect(data.putKeys.length).toBeGreaterThan(0);
  });

  test("shared mode writes one copy: DATA only, no staging, no central upload", async () => {
    const { response, result, data, importerCalls, staged } = await trigger("shared");
    expect(response.status).toBe("success");
    expect(result.status).toBe("success");
    expect(importerCalls).toEqual([]);
    // Plan 00: the original is stored once. Nothing structural depends on a
    // staging object for this source, so shared mode never writes one.
    expect(staged).toEqual([]);
    const read = await readTerminal(data, "prestia-globalpass", String(result.runId));
    if (read.outcome !== "found") throw new Error("unreachable");
    expect(read.manifest.providerOutcome).toBe("success");
    // The run is a rolling window; the account unit is proven whole.
    expect(read.manifest.coverageStatus).toBe("partial");
    expect(read.manifest.units.map((unit) => unit.coverageStatus)).toEqual(["complete"]);
    expect(data.putKeys.at(-1)).toBe(terminalKey("prestia-globalpass", String(result.runId)));
    // Both months are in the terminal even though no staging put happened.
    expect(read.manifest.artifacts.map((entry) => entry.artifactKey)).toEqual([
      "activity-2099-01.html",
      "activity-2099-02.html",
      "manifest.json",
    ]);
    // The manifest key the caller sees is the collector manifest's own
    // content-addressed object in DATA.
    const manifestArtifact = read.manifest.artifacts.find(
      (entry) => entry.artifactKey === "manifest.json",
    );
    expect(manifestArtifact?.storageRef.key).toBe(String(result.manifestKey));
    expect(String(result.manifestKey).startsWith("objects/")).toBe(true);
    const everything = [...data.entries.values()]
      .map((entry) => new TextDecoder().decode(entry.bytes))
      .join("\n");
    expect(everything).not.toContain("private-state1");
    expect(everything).not.toContain("private-password");
    expect(everything).not.toContain("private-relay-token");
  });

  test("the collector manifest names the objects DATA holds, as the terminal does", async () => {
    const { result, data } = await trigger("shared");
    expect(result.status).toBe("success");
    const read = await readTerminal(data, "prestia-globalpass", String(result.runId));
    if (read.outcome !== "found") throw new Error("unreachable");
    const manifest = JSON.parse(
      new TextDecoder().decode(data.entries.get(String(result.manifestKey))!.bytes),
    ) as {
      artifacts: { month: string; page: number; key: string; sha256: string; bytes: number }[];
    };
    const planned = read.manifest.artifacts.filter(
      (entry) => entry.artifactKey !== "manifest.json",
    );
    expect(manifest.artifacts).toHaveLength(2);
    expect(manifest.artifacts).toHaveLength(planned.length);
    for (const entry of manifest.artifacts) {
      const terminalEntry = planned.find(
        (candidate) => candidate.artifactKey === artifactFilename(entry.month, entry.page),
      );
      // Digest, size and key are those of the object DATA holds. Before the
      // key was content-addressed it named a run-prefix staging key that
      // shared mode never writes.
      expect(terminalEntry?.sha256).toBe(entry.sha256);
      expect(terminalEntry?.byteSize).toBe(entry.bytes);
      expect(entry.key).toBe(objectKey(entry.sha256));
      expect(terminalEntry?.storageRef.key).toBe(entry.key);
      expect(data.entries.get(entry.key)?.bytes.byteLength).toBe(entry.bytes);
    }
  });
});
