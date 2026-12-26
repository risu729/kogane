// The named collector RPC an accepted operation reaches (issue #544, ADR 0048)
// is the one the alarm reaches, and every piece of it agrees with the others:
//
//   * every connection's terminal source is the constant the collector really
//     writes into `runs/<source>/…`, and maps to exactly one CORE source per
//     action, so a request names one collector and its runs can be found;
//   * every connection's workspace is bound by the Processor under the name
//     both the alarm and the dispatch lane compute;
//   * every scheduled collector's `ScheduledCollection` entrypoint serves
//     `runOperation` for its own workspace, and reports a lease refusal as
//     `collection_busy` rather than as a failed collection.
//
// Static and synthetic: no Worker runs, no provider is contacted.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { coreSourceId } from "../packages/application/src/collection/descriptors.ts";
import { connectionFor } from "../packages/application/src/index.ts";
import { OPERATION_CONNECTIONS } from "../packages/collection/src/operation-rpc.ts";
import { readDeployOrder } from "../mise-tasks/_lib/deploy-order.ts";
import { REPO_ROOT } from "../scripts/config-bootstrap.ts";
import { parseJsonc } from "../scripts/jsonc.ts";
import { collectorBindingName } from "../services/processor/src/collector-binding.ts";
import * as globalpass from "../services/collector-globalpass/src/shared-collection.ts";
import * as mizuho from "../services/collector-mizuho/src/storage.ts";
import * as mobileSuica from "../services/collector-mobile-suica/src/shared-run.ts";
import * as moneyforward from "../services/collector-moneyforward/src/shared-collection.ts";
import * as myjcb from "../services/collector-myjcb/src/shared-collection.ts";
import * as prestiaBank from "../services/collector-prestia-bank/src/storage.ts";
import * as epos from "../services/collector-epos/src/storage.ts";
import { CARDS } from "../services/collector-mufg-card/src/connections.ts";
import * as mufgCard from "../services/collector-mufg-card/src/storage.ts";
import * as recruit from "../services/collector-recruit/src/inquiry.ts";
import * as yodobashi from "../services/collector-yodobashi/src/storage.ts";
import * as sbiSecurities from "../services/collector-sbi-securities/src/shared-run.ts";
import * as sbiShinsei from "../services/collector-sbi-shinsei/src/shared-collection.ts";
import * as sbiVcTrade from "../services/collector-sbi-vc-trade/src/shared-collection.ts";
import * as smartEx from "../services/collector-smart-ex/src/storage.ts";
import * as sumishinSbiBank from "../services/collector-sumishin-sbi-bank/src/storage.ts";
import * as sonyBank from "../services/collector-sony-bank/src/shared-collection.ts";
import * as stGeorge from "../services/collector-st-george/src/shared-collection.ts";
import * as vpass from "../services/collector-vpass/src/shared-collection.ts";
import * as jalMileageBank from "../services/collector-jal-mileage-bank/src/storage.ts";
import * as westerPoints from "../services/collector-wester-points/src/storage.ts";
import * as vpoint from "../services/collector-vpoint/src/shared-run.ts";

/** The terminal sources each scheduled collector writes, from its own module. */
const TERMINAL_SOURCES: Readonly<Record<string, string | readonly string[]>> = {
  "collector-globalpass": globalpass.SHARED_SOURCE,
  "collector-mizuho": mizuho.MIZUHO_SOURCE,
  "collector-mobile-suica": mobileSuica.MOBILE_SUICA_SOURCE,
  "collector-moneyforward": moneyforward.SOURCE,
  "collector-myjcb": myjcb.SOURCE,
  "collector-prestia-bank": prestiaBank.PRESTIA_BANK_SOURCE,
  "collector-epos": epos.EPOS_SOURCE,
  "collector-mufg-card": mufgCard.MUFG_CARD_SOURCE,
  // One Worker, one connection for each of its two member pages (ADR 0142).
  "collector-recruit": [recruit.RECRUIT_POINT_SOURCE, recruit.PONTA_SOURCE],
  "collector-yodobashi": yodobashi.YODOBASHI_SOURCE,
  "collector-sbi-securities": sbiSecurities.SBI_SECURITIES_SOURCE,
  "collector-sbi-shinsei": sbiShinsei.SHARED_SOURCE,
  "collector-sbi-vc-trade": sbiVcTrade.SHARED_SOURCE,
  "collector-smart-ex": smartEx.SMART_EX_SOURCE,
  "collector-sumishin-sbi-bank": sumishinSbiBank.SUMISHIN_SBI_BANK_SOURCE,
  "collector-sony-bank": sonyBank.SOURCE,
  "collector-st-george": stGeorge.ST_GEORGE_SOURCE,
  "collector-vpass": vpass.SOURCE,
  "collector-vpoint": vpoint.VPOINT_SOURCE,
  "collector-jal-mileage-bank": jalMileageBank.JAL_MILEAGE_BANK_SOURCE,
  "collector-wester-points": westerPoints.WESTER_POINTS_SOURCE,
};

const workspaces = [...new Set(OPERATION_CONNECTIONS.map((entry) => entry.workspace))].sort();

describe("operation connections", () => {
  test("every connection's terminal source is the one its collector writes", () => {
    expect(workspaces).toEqual(Object.keys(TERMINAL_SOURCES).sort());
    for (const workspace of workspaces)
      expect([
        workspace,
        [
          ...new Set(
            OPERATION_CONNECTIONS.filter((entry) => entry.workspace === workspace).map(
              (entry) => entry.terminalSource,
            ),
          ),
        ],
      ]).toEqual([workspace, [TERMINAL_SOURCES[workspace]!].flat()]);
  });

  test("the Recruit Worker reads each trigger as the connection that sends it", () => {
    const connections = OPERATION_CONNECTIONS.filter(
      (entry) => entry.workspace === "collector-recruit",
    );
    expect(connections.map((entry) => recruit.sourceForCron(entry.cron))).toEqual([
      ...([recruit.RECRUIT_POINT_SOURCE, recruit.PONTA_SOURCE] as const),
    ]);
    const jobs = JSON.parse(readFileSync(join(REPO_ROOT, "config/alarm-jobs.json"), "utf8")) as {
      id: string;
      workspace: string;
      cron: string;
    }[];
    expect(
      jobs
        .filter((job) => job.workspace === "collector-recruit")
        .map((job) => [job.id, recruit.sourceForCron(job.cron)]),
    ).toEqual(connections.map((entry) => [entry.connectionId, entry.terminalSource]));
  });

  test("the My Digital Connect Worker has one card for each trigger", () => {
    const crons = OPERATION_CONNECTIONS.filter(
      (entry) => entry.workspace === "collector-mufg-card",
    ).map((entry) => entry.cron);
    expect(Object.keys(CARDS).sort()).toEqual([...new Set(crons)].sort());
    const cards = Object.values(CARDS);
    expect(new Set(cards).size).toBe(crons.length);
    for (const card of cards) expect(card).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("every connection is reached by its source, action and job; a source with several needs the job", () => {
    for (const connection of OPERATION_CONNECTIONS) {
      const core = coreSourceId(connection.terminalSource);
      expect(core).not.toBeNull();
      expect(
        connectionFor(OPERATION_CONNECTIONS, core, connection.action, connection.connectionId),
      ).toBe(connection);
      const alone =
        OPERATION_CONNECTIONS.filter(
          (entry) =>
            entry.action === connection.action && coreSourceId(entry.terminalSource) === core,
        ).length === 1;
      expect(connectionFor(OPERATION_CONNECTIONS, core, connection.action)).toBe(
        alone ? connection : null,
      );
    }
    expect(connectionFor(OPERATION_CONNECTIONS, "sony-bank", "collect", "myjcb")).toBeNull();
    // Sources with no unattended collector are not guessed onto one.
    expect(connectionFor(OPERATION_CONNECTIONS, "smbc-bank", "collect")).toBeNull();
    expect(connectionFor(OPERATION_CONNECTIONS, "v-point-pay", "collect")).toBeNull();
    expect(connectionFor(OPERATION_CONNECTIONS, "sony-bank", "refresh-session")).toBeNull();
    expect(
      connectionFor(OPERATION_CONNECTIONS, "sbi-vc-trade", "refresh-session")?.connectionId,
    ).toBe("sbi-vc-keepalive");
    expect(connectionFor(OPERATION_CONNECTIONS, null, "collect")).toBeNull();
  });

  test("the Processor binds every connection's workspace under the name both callers compute", () => {
    const config = parseJsonc(
      readFileSync(join(REPO_ROOT, "services/processor/wrangler.jsonc"), "utf8"),
      "wrangler.jsonc",
    ) as { services: { binding: string; entrypoint: string }[] };
    // Not bound until its Worker is in the release (docs/ci-cd.md); a dispatch
    // reads the missing binding as no collector (`collectorBinding`).
    // `mise-tasks/_lib/deploy-order.test.ts` names the Workers that wait.
    const undeployed = readDeployOrder()
      .workers.filter((worker) => worker.role === "producer" && !worker.deploy)
      .map((worker) => worker.path.replace("services/", ""));
    const bound = config.services.map((service) => service.binding);
    for (const workspace of undeployed)
      expect(bound).not.toContain(collectorBindingName(workspace));
    for (const workspace of workspaces.filter((name) => !undeployed.includes(name)))
      expect(config.services).toContainEqual(
        expect.objectContaining({
          binding: collectorBindingName(workspace),
          entrypoint: "ScheduledCollection",
        }),
      );
    // The alarm uses the same helper rather than its own copy of the rule.
    expect(
      readFileSync(join(REPO_ROOT, "services/processor/src/schedule-alarm.ts"), "utf8"),
    ).toContain("collectorBindingName(pending.job.workspace!)");
  });
});

const REQUESTED_RUN: Readonly<Record<string, string>> = {
  "collector-st-george": "this.#run(cron, time, true)",
  // Not a login decision: a requested run reads every statement (ADR 0042).
  "collector-prestia-bank": "this.#run(cron, time, true)",
  // A requested run reads every offered month (ADR 0026).
  "collector-globalpass": "this.#run(cron, time, true)",
  // Twelve months (ADR 0158).
  "collector-moneyforward": "this.#run(cron, time, true)",
  // Every delivered document (ADR 0158).
  "collector-sbi-securities": "this.#run(cron, time, true)",
  // The whole ledger (ADR 0158).
  "collector-sony-bank": "this.#run(cron, time, true)",
  // Not a login decision: a requested run reads every month of the history.
  "collector-smart-ex": "this.#run(cron, time, true)",
  // Not a login decision: a requested run reads every month of the activity.
  "collector-jal-mileage-bank": "this.#run(cron, time, true)",
  // Not a login decision: a requested run reads every month of the history.
  "collector-wester-points": "this.#run(cron, time, true)",
  // Not a login decision: a requested run reads every month of the statement.
  "collector-sumishin-sbi-bank": "this.#run(cron, time, true)",
  // Not a login decision either: a requested run reads every confirmed month.
  "collector-mufg-card": "this.#run(cron, time, true)",
  // Every report document (ADR 0158).
  "collector-sbi-vc-trade":
    'requested: true,\n        forceReauth: accepted.action === "refresh-session",',
};

describe("collector entrypoints", () => {
  test("PRESTIA's alarm reads the recent statements only, and its choice reaches the run", () => {
    const read = (file: string) =>
      readFileSync(join(REPO_ROOT, "services/collector-prestia-bank/src", file), "utf8");
    const entrypoint = read("schedule-entrypoint.ts");
    expect(entrypoint).toContain("return this.#run(cron, scheduledTime, false)");
    expect(entrypoint).toContain(
      "return alarmCollection(this.env, cron, scheduledTime, everyStatement)",
    );
    expect(read("worker.ts")).toContain(
      "return await createHandler().alarmCollection(env, everyStatement)",
    );
  });

  test("GLOBAL PASS's alarm decides by the day, and a request reaches the run", () => {
    const entrypoint = readFileSync(
      join(REPO_ROOT, "services/collector-globalpass/src/schedule-entrypoint.ts"),
      "utf8",
    );
    expect(entrypoint).toContain("return this.#run(cron, scheduledTime, false)");
    expect(entrypoint).toContain(
      "return alarmCollection(this.env, cron, scheduledTime, requested)",
    );
  });

  test("the alarms of collectors that read everything on request do not ask for it", () => {
    for (const workspace of [
      "collector-moneyforward",
      "collector-sbi-securities",
      "collector-sony-bank",
    ]) {
      const read = (file: string) =>
        readFileSync(join(REPO_ROOT, "services", workspace, "src", file), "utf8");
      expect(read("schedule-entrypoint.ts")).toContain(
        "return this.#run(cron, scheduledTime, false)",
      );
      expect(read("schedule-entrypoint.ts")).toContain(
        "return alarmCollection(this.env, cron, scheduledTime, requested)",
      );
      // The alarm's handler hands on the choice and the time the run was due.
      expect(read("worker.ts")).toContain("new Date(scheduledTime), requested)");
    }
  });

  for (const workspace of workspaces)
    test(`${workspace} serves runOperation for its own workspace`, () => {
      const entrypoint = readFileSync(
        join(REPO_ROOT, "services", workspace, "src/schedule-entrypoint.ts"),
        "utf8",
      );
      expect(entrypoint).toContain("export class ScheduledCollection");
      expect(entrypoint).toContain(
        `return runCollectorOperation(request, "${workspace}", (cron, time`,
      );
      // Two collectors treat an accepted request as the operator's decision
      // (ADR 0069, 2026-11-08 amendment), and some read more on one (ADR 0158).
      // The rest run exactly as the alarm.
      expect(entrypoint).toContain(REQUESTED_RUN[workspace] ?? "this.runScheduled(cron, time)");
      const worker = readFileSync(join(REPO_ROOT, "services", workspace, "src/worker.ts"), "utf8");
      // V Point shares its collection runtime between scheduled RPC and durable owner jobs.
      // Follow that explicit bridge so the failure guard still covers the implementation.
      let alarmSource = worker;
      if (workspace === "collector-vpoint") {
        expect(worker).toContain(
          'export { runCollection, alarmCollection } from "./collection-runtime"',
        );
        expect(entrypoint).toContain("return alarmCollection(this.env, cron, scheduledTime)");
        alarmSource = readFileSync(
          join(REPO_ROOT, "services", workspace, "src/collection-runtime.ts"),
          "utf8",
        );
      }
      const start = alarmSource.indexOf("export async function alarmCollection(");
      expect(start).toBeGreaterThanOrEqual(0);
      const end = alarmSource.indexOf("\n}\n", start);
      expect(end).toBeGreaterThan(start);
      expect(alarmSource.slice(start, end)).toContain("return scheduledFailure(error");
    });
});
