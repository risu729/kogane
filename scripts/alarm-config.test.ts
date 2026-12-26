import { readFileSync } from "node:fs";
import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import jobs from "../config/alarm-jobs.json";
import research from "../config/maintenance-research.json";
import { validPattern, validMaintenance } from "../packages/collection/src/schedule-model";
import { parseJsonc } from "./jsonc";
describe("alarm activation configuration", () => {
  test("no Worker keeps a Cron handler: the Processor's alarms start every run (ADR 0039)", () => {
    // A method (`async scheduled(controller, env) {`), also on one line or on a
    // class. A type's or a call's `scheduled(...)` has no body and is not one.
    const handler = /(?:^|[\s{,;])scheduled\s*\([^()]*\)\s*(?::[^={}]+)?\{/m;
    const handlers = [...new Glob("services/*/src/**/*.ts").scanSync(".")].filter((path) =>
      handler.test(readFileSync(path, "utf8")),
    );
    expect(handlers).toEqual([]);
  });
  test("all 14 prior jobs are preserved, manual/email sources stay disabled", () => {
    expect(jobs.filter((j) => j.enabled)).toHaveLength(14);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(28);
    for (const job of jobs) {
      expect(validPattern(job.pattern)).toBe(true);
      if (!job.supported) expect(job.enabled).toBe(false);
      if (job.workspace) {
        const config = parseJsonc(
          readFileSync(`services/${job.workspace}/wrangler.jsonc`, "utf8"),
        ) as { triggers: { crons: string[] }; name: string };
        expect(config.triggers.crons).toEqual([]);
        expect(config.name).toBe(job.worker);
      }
    }
    expect(jobs.find((j) => j.id === "prestia-bank")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "06:30" },
    });
    expect(jobs.find((j) => j.id === "epos")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "07:45" },
    });
    expect(jobs.find((j) => j.id === "jal-mileage-bank")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "08:10" },
    });
    for (const [id, time] of [
      ["recruit-point", "07:50"],
      ["ponta", "08:05"],
    ] as const)
      expect(jobs.find((j) => j.id === id)).toMatchObject({
        workspace: "collector-recruit",
        enabled: false,
        supported: true,
        pattern: { time },
      });
    expect(jobs.find((j) => j.id === "wester-points")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "07:50" },
    });
    expect(jobs.find((j) => j.id === "yodobashi")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "08:05" },
    });
    expect(jobs.find((j) => j.id === "smart-ex")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "08:00" },
    });
    expect(jobs.find((j) => j.id === "sumishin-sbi-bank")).toMatchObject({
      enabled: false,
      supported: true,
      pattern: { time: "07:40" },
    });
    // One job for each login, 45 minutes apart (ADR 0165).
    for (const [id, time] of [
      ["mufg-card", "08:15"],
      ["mufg-card-2", "07:30"],
      ["mufg-card-3", "06:45"],
    ] as const)
      expect(jobs.find((j) => j.id === id)).toMatchObject({
        workspace: "collector-mufg-card",
        enabled: false,
        supported: true,
        pattern: { time },
      });
    expect(jobs.find((j) => j.id === "st-george")?.pattern).toMatchObject({ time: "06:35" });
  });
  test("migration seeds exactly the reviewed jobs and provenance without arming", () => {
    const db = new Database(":memory:");
    db.exec(readFileSync("packages/storage-d1/migrations/core/0065_alarm_schedules.sql", "utf8"));
    db.exec(
      "CREATE TABLE dataset_snapshot_policies (source_id TEXT,dataset TEXT,parser_name TEXT,policy_id TEXT,required_parser_version TEXT,replaces_previous_on_complete_empty INTEGER,unit_scope TEXT,policy_version INTEGER,snapshot_selection INTEGER,updated_at_ms INTEGER)",
    );
    db.exec(
      readFileSync(
        "packages/storage-d1/migrations/core/0066_prestia_bank_snapshot_schedule.sql",
        "utf8",
      ),
    );
    db.exec(readFileSync("packages/storage-d1/migrations/core/0134_epos_schedule.sql", "utf8"));
    db.exec(
      readFileSync("packages/storage-d1/migrations/core/0173_jmb_mileage_detail.sql", "utf8"),
    );
    db.exec(
      readFileSync("packages/storage-d1/migrations/core/0169_wester_points_schedule.sql", "utf8"),
    );
    db.exec(readFileSync("packages/storage-d1/migrations/core/0170_recruit_schedules.sql", "utf8"));
    db.exec(
      readFileSync("packages/storage-d1/migrations/core/0172_yodobashi_schedule.sql", "utf8"),
    );
    db.exec(readFileSync("packages/storage-d1/migrations/core/0174_smart_ex_schedule.sql", "utf8"));
    db.exec(
      readFileSync("packages/storage-d1/migrations/core/0178_mufg_card_schedule.sql", "utf8"),
    );
    db.exec(
      readFileSync("packages/storage-d1/migrations/core/0195_mufg_card_schedules.sql", "utf8"),
    );
    db.exec(
      readFileSync("packages/storage-d1/migrations/core/0189_maintenance_references.sql", "utf8"),
    );
    db.exec(
      readFileSync(
        "packages/storage-d1/migrations/core/0186_sumishin_sbi_bank_schedule.sql",
        "utf8",
      ),
    );
    const seeded = db
      .query(
        "SELECT id,pattern_json,enabled,next_nominal_at,next_run_at FROM collection_schedules ORDER BY id",
      )
      .all() as {
      id: string;
      pattern_json: string;
      enabled: number;
      next_nominal_at: null;
      next_run_at: null;
    }[];
    expect(seeded.map((s) => s.id)).toEqual(jobs.map((j) => j.id).sort());
    for (const row of seeded) {
      const job = jobs.find((j) => j.id === row.id)!;
      expect(JSON.parse(row.pattern_json)).toEqual(job.pattern);
      expect(row.enabled).toBe(Number(job.enabled));
      expect(row.next_nominal_at).toBeNull();
      expect(row.next_run_at).toBeNull();
    }
    const rules = db
      .query("SELECT id,pattern_json,reference_url FROM provider_maintenance_rules")
      .all() as { id: string; pattern_json: string; reference_url: string }[];
    expect(rules).toHaveLength(research.rules.length);
    for (const r of rules) {
      expect(validMaintenance(JSON.parse(r.pattern_json))).toBe(true);
      expect(r.reference_url).toBe(research.rules.find((s) => s.id === r.id)?.referenceUrl);
    }
    // A source without a row cannot take any maintenance edit (`invalid_reference`).
    const references = db
      .query("SELECT source,reference_url FROM provider_maintenance_references")
      .all() as { source: string; reference_url: string }[];
    expect(references.map((r) => r.source).sort()).toEqual(
      [...new Set(jobs.flatMap((j) => (j.source ? [j.source] : [])))].sort(),
    );
    for (const r of references) expect(new URL(r.reference_url).protocol).toBe("https:");
    db.close();
  });
  test("research distinguishes unrelated maintenance and absent public rules", () => {
    expect(research.references.find((r) => r.source === "moneyforward-me")?.status).toBe(
      "not-found",
    );
    expect(research.references.find((r) => r.source === "sbi-shinsei")?.status).toBe(
      "no-applicable-rule",
    );
    expect(research.rules.find((r) => r.id === "globalpass-members")?.pattern).toEqual({
      kind: "monthly",
      weekday: 6,
      nth: 3,
      offsetDays: 1,
      start: "01:00",
      end: "05:00",
    });
    expect(
      research.rules.some(
        (r) =>
          r.source === "sbi-securities" &&
          r.pattern.kind === "weekly" &&
          r.pattern.start === "23:00",
      ),
    ).toBe(false);
  });
});
