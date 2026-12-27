// How many Worker invocations one request can reach through Service Bindings.
//
// Cloudflare documents that "a single request has a maximum of 32 Worker
// invocations, and each call to a Service binding counts towards this limit"
// (https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/).
// The retired Vpass importer spent that limit on every central call of a
// registration (issue #87). Its successor registers in process: the Processor
// holds the whole registration and calls no other Worker. A collector calls at
// most one, Recludat's vault for its login (ADR 0160), and at most twice: two
// attempts to read it, or one read and one signature. This guard reads the service-binding graph from the
// resource ledger — which `resource-ledger.test.ts` keeps equal to the
// Wrangler configs on disk — and fails when that stops being true, so a new
// binding is a decision that has to revisit the invocation arithmetic rather
// than a line nobody counted.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  LOGIN_READ_ATTEMPTS,
  RECLUDAT_LOGIN_AUDIENCE,
} from "../packages/collection/src/recludat-login.ts";
import { parseJsonc } from "./jsonc.ts";
import { LEDGER_JSON_PATH, REPO_ROOT } from "./resource-ledger.ts";

interface LedgerWorker {
  config: string;
  name: string;
  serviceBindings: { binding: string; service: string }[];
}

const ledger = JSON.parse(readFileSync(join(REPO_ROOT, LEDGER_JSON_PATH), "utf8")) as {
  directories: { directory: string; workers?: LedgerWorker[] }[];
};
const workers = ledger.directories.flatMap((directory) => directory.workers ?? []);

/** The Workers each Worker name can call, over every config that names it. */
const edges = new Map<string, Set<string>>();
for (const worker of workers) {
  const targets = edges.get(worker.name) ?? new Set<string>();
  for (const binding of worker.serviceBindings) targets.add(binding.service);
  edges.set(worker.name, targets);
}

/** The collectors that read their login from Recludat instead of a Worker secret. */
const READ_FROM_RECLUDAT = new Set([
  "kogane-globalpass-collector-poc",
  "kogane-jal-mileage-bank-collector",
  "kogane-mizuho-collector",
  "kogane-mobile-suica-collector-poc",
  "kogane-moneyforward-collector-poc",
  "kogane-mufg-card-collector",
  "kogane-myjcb-collector-poc",
  "kogane-prestia-bank-collector",
  "kogane-recruit-collector",
  "kogane-sbi-collector-poc",
  "kogane-sbi-shinsei-collector-poc",
  "kogane-sbi-vc-session-poc",
  "kogane-smart-ex-collector",
  "kogane-smbc-direct-backfill-poc",
  "kogane-sony-bank-collector-poc",
  "kogane-st-george-collector",
  "kogane-sumishin-sbi-bank-collector",
  "kogane-vpass-collector-poc",
  "kogane-wester-collector",
  "kogane-yodobashi-collector",
]);

/** The most Worker invocations a request entering at `name` can chain. */
function longestChain(name: string, seen: readonly string[] = []): number {
  if (seen.includes(name)) throw new Error(`service binding cycle through ${name}`);
  let longest = 0;
  for (const target of edges.get(name) ?? [])
    longest = Math.max(longest, longestChain(target, [...seen, name]));
  return 1 + longest;
}

test("the registration path makes no Service Binding call", () => {
  const processor = workers.filter(
    (worker) => worker.config === "services/processor/wrangler.jsonc",
  );
  expect(processor).toHaveLength(1);
  expect(processor[0]!.name).toBe("kogane-observation-pipeline");
  expect(processor[0]!.serviceBindings).toHaveLength(21);
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_PRESTIA_BANK",
    service: "kogane-prestia-bank-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_EPOS",
    service: "kogane-epos-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_JAL_MILEAGE_BANK",
    service: "kogane-jal-mileage-bank-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_RECRUIT",
    service: "kogane-recruit-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_WESTER_POINTS",
    service: "kogane-wester-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_YODOBASHI",
    service: "kogane-yodobashi-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_SMART_EX",
    service: "kogane-smart-ex-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_SUMISHIN_SBI_BANK",
    service: "kogane-sumishin-sbi-bank-collector",
  });
  expect(processor[0]!.serviceBindings).toContainEqual({
    binding: "SCHEDULE_MUFG_CARD",
    service: "kogane-mufg-card-collector",
  });
  expect(
    processor[0]!.serviceBindings.every((binding) => binding.binding.startsWith("SCHEDULE_")),
  ).toBe(true);
  // The registration implementation is still in-process; only ScheduleAlarm dispatches RPC.
  const registration = readFileSync(
    join(REPO_ROOT, "services/processor/src/collection/index.ts"),
    "utf8",
  );
  expect(registration).not.toContain("SCHEDULE_");
});

test("a collector calls no Worker other than the vault that holds its login", () => {
  const collectors = workers.filter((worker) => worker.config.startsWith("services/collector-"));
  expect(collectors.length).toBeGreaterThan(10);
  for (const collector of collectors)
    expect([collector.config, collector.serviceBindings]).toEqual([
      collector.config,
      READ_FROM_RECLUDAT.has(collector.name)
        ? [{ binding: "LOGIN", service: "recludat-vault" }]
        : [],
    ]);
});

test("each login binding names one sign-in page and the audience that the vault accepts", () => {
  for (const { config } of workers.filter((worker) => READ_FROM_RECLUDAT.has(worker.name))) {
    const { services, oidc_tokens } = parseJsonc(
      readFileSync(join(REPO_ROOT, config), "utf8"),
      config,
    ) as {
      services: { entrypoint: string; props: { consumer: string; url: string } }[];
      oidc_tokens: unknown[];
    };
    expect(oidc_tokens).toEqual([{ binding: "IDENTITY", audience: RECLUDAT_LOGIN_AUDIENCE }]);
    const { entrypoint, props } = services[0]!;
    expect([entrypoint, props.consumer]).toEqual(["KoganeLogin", "kogane"]);
    // The vault refuses a property that it doesn't know.
    const known = ["consumer", "url"];
    expect(Object.keys(props).filter((name) => !known.includes(name))).toEqual([]);
    // The vault compares some saved addresses as plain text, so it refuses any
    // other spelling, such as a missing slash after the host.
    const url = new URL(props.url);
    expect([url.protocol, url.href]).toEqual(["https:", props.url]);
  }
});

test("no request can chain more than four Worker invocations, and 29 with a login read", () => {
  const chains = [...edges.keys()].map((name) => [name, longestChain(name)] as const);
  const longest = Math.max(...chains.map(([, length]) => length));
  expect(longest).toBe(4);
  // The only chains into the Processor start at the App's `PIPELINE` binding
  // and the local operations configuration's.
  const entries = ["kogane-evidence-browser", "kogane-observation-ops-local"];
  for (const [name, length] of chains)
    if (length === longest) {
      expect(entries).toContain(name);
      expect([...(edges.get(name) ?? [])]).toEqual(["kogane-observation-pipeline"]);
    }
  // The vault calls other Workers of Recludat for each read, which are not in
  // this ledger. Recludat's project counted 4 to 13 invocations in its code:
  // Cloudflare does not say whether a method of a returned object counts.
  const readAtMost = 13;
  expect(longest - 1 + LOGIN_READ_ATTEMPTS * readAtMost).toBe(29);
});
