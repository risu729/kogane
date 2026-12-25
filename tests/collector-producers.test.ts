// Every terminal a shared-R2 collector writes names the producer
// `collector-<collector id>`, where the collector id is the terminal's own
// `source`, and that (source, producer) pair is an active route of the
// Processor's ingest client (config/ingest-clients.json, COLLECTOR_SOURCE_IDS,
// docs/processor.md §3.1, ADR 0014).
//
// Until 2026-09-26 seven collectors named a producer of their own choosing
// (`vpass-json`, `myjcb-worker`, …); the Processor refused every one of their
// terminals as `inactive_ingest_route`, and each collector's own test pinned
// the wrong string, so nothing failed. This guard compares the collectors with
// the route table instead of with themselves:
//
//   * every `services/collector-*` workspace is listed below, so a new
//     collector joins the check by failing it until it is listed;
//   * each listed pair is imported from the module that writes the terminal
//     and must follow the naming rule and be a declared, active route;
//   * every `producer:` property under a collector's `src/` must be one of the
//     listed constants, directly after the listed source constant, so the
//     constants checked here are the ones the terminal actually carries.
//
// `scripts/config-bootstrap.test.ts` holds the other half: the declared routes
// are exactly the collector id mapping, one `collector-<collector id>` each.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { coreSourceId } from "../packages/application/src/collection/descriptors.ts";
import { REPO_ROOT, loadIngestClientsConfig } from "../scripts/config-bootstrap.ts";
import * as globalpass from "../services/collector-globalpass/src/shared-collection.ts";
import * as mizuho from "../services/collector-mizuho/src/storage.ts";
import * as mobileSuica from "../services/collector-mobile-suica/src/shared-run.ts";
import * as moneyforward from "../services/collector-moneyforward/src/shared-collection.ts";
import * as myjcb from "../services/collector-myjcb/src/shared-collection.ts";
import * as prestiaBank from "../services/collector-prestia-bank/src/storage.ts";
import * as epos from "../services/collector-epos/src/storage.ts";
import * as mufgCard from "../services/collector-mufg-card/src/storage.ts";
import * as jalMileageBank from "../services/collector-jal-mileage-bank/src/storage.ts";
import * as recruit from "../services/collector-recruit/src/inquiry.ts";
import * as westerPoints from "../services/collector-wester-points/src/storage.ts";
import * as yodobashi from "../services/collector-yodobashi/src/storage.ts";
import * as sbiSecurities from "../services/collector-sbi-securities/src/shared-run.ts";
import * as sbiShinsei from "../services/collector-sbi-shinsei/src/shared-collection.ts";
import * as sbiShinseiHistory from "../services/collector-sbi-shinsei/src/local/history-evidence.ts";
import * as sbiVcTrade from "../services/collector-sbi-vc-trade/src/shared-collection.ts";
import * as smartEx from "../services/collector-smart-ex/src/storage.ts";
import * as sumishinSbiBank from "../services/collector-sumishin-sbi-bank/src/storage.ts";
import * as smbcDirect from "../services/collector-smbc-direct/src/shared-collection.ts";
import * as sonyBank from "../services/collector-sony-bank/src/shared-collection.ts";
import * as stGeorge from "../services/collector-st-george/src/shared-collection.ts";
import * as vpass from "../services/collector-vpass/src/shared-collection.ts";
import * as vpoint from "../services/collector-vpoint/src/shared-run.ts";

/** One terminal a collector writes: the module, its constants' names and values. */
interface TerminalIdentity {
  /** Relative to the collector's workspace. */
  readonly file: string;
  readonly sourceName: string;
  readonly source: string;
  readonly producerName: string;
  readonly producer: string;
}

const COLLECTORS: Readonly<Record<string, readonly TerminalIdentity[]>> = {
  "collector-globalpass": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SHARED_SOURCE",
      source: globalpass.SHARED_SOURCE,
      producerName: "PRODUCER",
      producer: globalpass.PRODUCER,
    },
  ],
  "collector-mizuho": [
    {
      file: "src/storage.ts",
      sourceName: "MIZUHO_SOURCE",
      source: mizuho.MIZUHO_SOURCE,
      producerName: "MIZUHO_PRODUCER",
      producer: mizuho.MIZUHO_PRODUCER,
    },
  ],
  "collector-mobile-suica": [
    {
      file: "src/shared-run.ts",
      sourceName: "MOBILE_SUICA_SOURCE",
      source: mobileSuica.MOBILE_SUICA_SOURCE,
      producerName: "SHARED_PRODUCER",
      producer: mobileSuica.SHARED_PRODUCER,
    },
  ],
  "collector-moneyforward": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SOURCE",
      source: moneyforward.SOURCE,
      producerName: "PRODUCER",
      producer: moneyforward.PRODUCER,
    },
  ],
  "collector-myjcb": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SOURCE",
      source: myjcb.SOURCE,
      producerName: "PRODUCER",
      producer: myjcb.PRODUCER,
    },
  ],
  "collector-prestia-bank": [
    {
      file: "src/storage.ts",
      sourceName: "PRESTIA_BANK_SOURCE",
      source: prestiaBank.PRESTIA_BANK_SOURCE,
      producerName: "PRESTIA_BANK_PRODUCER",
      producer: prestiaBank.PRESTIA_BANK_PRODUCER,
    },
  ],
  "collector-yodobashi": [
    {
      file: "src/storage.ts",
      sourceName: "YODOBASHI_SOURCE",
      source: yodobashi.YODOBASHI_SOURCE,
      producerName: "YODOBASHI_PRODUCER",
      producer: yodobashi.YODOBASHI_PRODUCER,
    },
  ],
  "collector-epos": [
    {
      file: "src/storage.ts",
      sourceName: "EPOS_SOURCE",
      source: epos.EPOS_SOURCE,
      producerName: "EPOS_PRODUCER",
      producer: epos.EPOS_PRODUCER,
    },
  ],
  "collector-jal-mileage-bank": [
    {
      file: "src/storage.ts",
      sourceName: "JAL_MILEAGE_BANK_SOURCE",
      source: jalMileageBank.JAL_MILEAGE_BANK_SOURCE,
      producerName: "JAL_MILEAGE_BANK_PRODUCER",
      producer: jalMileageBank.JAL_MILEAGE_BANK_PRODUCER,
    },
  ],
  "collector-recruit": [
    {
      file: "src/inquiry.ts",
      sourceName: "RECRUIT_POINT_SOURCE",
      source: recruit.RECRUIT_POINT_SOURCE,
      producerName: "RECRUIT_POINT_PRODUCER",
      producer: recruit.RECRUIT_POINT_PRODUCER,
    },
    {
      file: "src/inquiry.ts",
      sourceName: "PONTA_SOURCE",
      source: recruit.PONTA_SOURCE,
      producerName: "PONTA_PRODUCER",
      producer: recruit.PONTA_PRODUCER,
    },
  ],
  "collector-wester-points": [
    {
      file: "src/storage.ts",
      sourceName: "WESTER_POINTS_SOURCE",
      source: westerPoints.WESTER_POINTS_SOURCE,
      producerName: "WESTER_POINTS_PRODUCER",
      producer: westerPoints.WESTER_POINTS_PRODUCER,
    },
  ],
  "collector-mufg-card": [
    {
      file: "src/storage.ts",
      sourceName: "MUFG_CARD_SOURCE",
      source: mufgCard.MUFG_CARD_SOURCE,
      producerName: "MUFG_CARD_PRODUCER",
      producer: mufgCard.MUFG_CARD_PRODUCER,
    },
  ],
  "collector-sbi-securities": [
    {
      file: "src/shared-run.ts",
      sourceName: "SBI_SECURITIES_SOURCE",
      source: sbiSecurities.SBI_SECURITIES_SOURCE,
      producerName: "SHARED_PRODUCER",
      producer: sbiSecurities.SHARED_PRODUCER,
    },
  ],
  "collector-sbi-shinsei": [
    {
      file: "src/local/history-evidence.ts",
      sourceName: "SHARED_SOURCE",
      source: sbiShinseiHistory.SHARED_SOURCE,
      producerName: "PRODUCER",
      producer: sbiShinseiHistory.PRODUCER,
    },
    {
      file: "src/shared-collection.ts",
      sourceName: "SHARED_SOURCE",
      source: sbiShinsei.SHARED_SOURCE,
      producerName: "PRODUCER",
      producer: sbiShinsei.PRODUCER,
    },
  ],
  "collector-sbi-vc-trade": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SHARED_SOURCE",
      source: sbiVcTrade.SHARED_SOURCE,
      producerName: "PRODUCER",
      producer: sbiVcTrade.PRODUCER,
    },
  ],
  "collector-smart-ex": [
    {
      file: "src/storage.ts",
      sourceName: "SMART_EX_SOURCE",
      source: smartEx.SMART_EX_SOURCE,
      producerName: "SMART_EX_PRODUCER",
      producer: smartEx.SMART_EX_PRODUCER,
    },
  ],
  "collector-sumishin-sbi-bank": [
    {
      file: "src/storage.ts",
      sourceName: "SUMISHIN_SBI_BANK_SOURCE",
      source: sumishinSbiBank.SUMISHIN_SBI_BANK_SOURCE,
      producerName: "SUMISHIN_SBI_BANK_PRODUCER",
      producer: sumishinSbiBank.SUMISHIN_SBI_BANK_PRODUCER,
    },
  ],
  "collector-smbc-direct": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SHARED_SOURCE",
      source: smbcDirect.SHARED_SOURCE,
      producerName: "PRODUCER",
      producer: smbcDirect.PRODUCER,
    },
  ],
  "collector-sony-bank": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SOURCE",
      source: sonyBank.SOURCE,
      producerName: "PRODUCER",
      producer: sonyBank.PRODUCER,
    },
  ],
  "collector-st-george": [
    {
      file: "src/shared-collection.ts",
      sourceName: "ST_GEORGE_SOURCE",
      source: stGeorge.ST_GEORGE_SOURCE,
      producerName: "ST_GEORGE_PRODUCER",
      producer: stGeorge.ST_GEORGE_PRODUCER,
    },
  ],
  "collector-vpass": [
    {
      file: "src/shared-collection.ts",
      sourceName: "SOURCE",
      source: vpass.SOURCE,
      producerName: "PRODUCER",
      producer: vpass.PRODUCER,
    },
  ],
  "collector-vpoint": [
    {
      file: "src/shared-run.ts",
      sourceName: "VPOINT_SOURCE",
      source: vpoint.VPOINT_SOURCE,
      producerName: "VPOINT_PRODUCER",
      producer: vpoint.VPOINT_PRODUCER,
    },
    {
      file: "src/shared-run.ts",
      sourceName: "VPOINT_PAY_EMAIL_SOURCE",
      source: vpoint.VPOINT_PAY_EMAIL_SOURCE,
      producerName: "VPOINT_PAY_EMAIL_PRODUCER",
      producer: vpoint.VPOINT_PAY_EMAIL_PRODUCER,
    },
  ],
};

const SERVICES = join(REPO_ROOT, "services");

function collectorWorkspaces(): string[] {
  return readdirSync(SERVICES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("collector-"))
    .map((entry) => entry.name)
    .sort();
}

/** Every TypeScript source under a collector's `src/`, relative to its workspace. */
function sourceFiles(workspace: string): string[] {
  return (readdirSync(join(SERVICES, workspace, "src"), { recursive: true }) as string[])
    .filter((path) => path.endsWith(".ts") && !path.endsWith(".d.ts"))
    .map((path) => `src/${path.replaceAll("\\", "/")}`)
    .sort();
}

/**
 * `producer: <expression>` properties, with the property written just before
 * each. A `producer` property in any other form (shorthand, or inline beside
 * other properties) is reported as the whole line, so it cannot match a
 * listed constant and fails the check below.
 */
function producerProperties(text: string): { producer: string; previous: string }[] {
  const lines = text.split("\n");
  const found: { producer: string; previous: string }[] = [];
  lines.forEach((line, index) => {
    const match = /^\s*producer\s*:\s*(?<value>.*?),?\s*$/u.exec(line);
    if (match?.groups !== undefined) {
      found.push({ producer: match.groups["value"]!, previous: (lines[index - 1] ?? "").trim() });
      return;
    }
    const code = line.replace(/\/\/.*$/u, "").trim();
    if (code.startsWith("*") || code.startsWith("/*")) return;
    if (/(?:^|[{,(\s])producer\s*(?:[:,}]|$)/u.test(code))
      found.push({ producer: `<${code}>`, previous: (lines[index - 1] ?? "").trim() });
  });
  return found;
}

const processorRoutes = (() => {
  const client = loadIngestClientsConfig(REPO_ROOT).clients.find(
    (candidate) => candidate.id === "processor-shared-r2",
  );
  if (client === undefined || !client.active) throw new Error("processor-shared-r2 missing");
  return client.routes.filter((route) => route.active);
})();

describe("shared-R2 collector producers (ADR 0014)", () => {
  test("every collector workspace is listed", () => {
    expect(Object.keys(COLLECTORS).sort()).toEqual(collectorWorkspaces());
  });

  for (const [workspace, identities] of Object.entries(COLLECTORS)) {
    describe(workspace, () => {
      for (const identity of identities) {
        test(`${identity.source}: producer is collector-<collector id> and an active route`, () => {
          expect(identity.producer).toBe(`collector-${identity.source}`);
          const core = coreSourceId(identity.source);
          expect(core).not.toBeNull();
          expect(processorRoutes).toContainEqual({
            source: core!,
            producer: identity.producer,
            active: true,
          });
        });
      }

      test("every terminal producer in src/ is a listed constant beside its source", () => {
        const listed = identities.map(
          (identity) =>
            `${identity.file}: source ${identity.sourceName}, producer ${identity.producerName}`,
        );
        const written: string[] = [];
        for (const file of sourceFiles(workspace)) {
          const text = readFileSync(join(SERVICES, workspace, file), "utf8");
          for (const property of producerProperties(text)) {
            const source =
              /^source\s*:\s*(?<name>[A-Za-z_$][\w$]*)\s*,$/u.exec(property.previous)?.groups?.[
                "name"
              ] ?? `<${property.previous}>`;
            written.push(`${file}: source ${source}, producer ${property.producer}`);
          }
        }
        // A literal, a computed value, or a producer written anywhere but the
        // listed module is how the unrouted producers got in; each shows up
        // here as an entry that is not listed.
        expect([...new Set(written)].sort()).toEqual([...new Set(listed)].sort());
      });
    });
  }
});
