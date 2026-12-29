// ADR 0039 intentionally updates the pinned approved config baselines for alarm bindings,
// empty Cron arrays, and operator settings authority; existing physical identities remain.
// The runtime resource ledger must describe the configs that are on disk.
// Sony schema v3 adds independently persisted realised-gain/document terminals.
//
// Unified plan U01, acceptance tests G0-06 (renaming a Worker directory must
// not change the physical Worker/DO/R2/Queue identity), G0-07 (DO migration tag
// and class keep addressing the same state) and G0-12 (a PoC with a live cron
// is not deleted just because nothing imports it). The ledger is only worth
// anything if it cannot silently fall behind, so this suite regenerates it and
// compares, which makes "changed a wrangler config without updating the ledger"
// a CI failure.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { parseJsonc, stripJsonc } from "./jsonc.ts";
import {
  DISPOSITIONS,
  LEDGER_JSON_PATH,
  LEDGER_MARKDOWN_PATH,
  LIVE_INVENTORY,
  REPO_ROOT,
  buildResourceLedger,
  customDomainPatterns,
  renderResourceMarkdown,
  resourceIdentityLines,
} from "./resource-ledger.ts";

const ledger = buildResourceLedger(REPO_ROOT);

/**
 * Every runtime identity the twelve deployed PoC collectors declared before
 * U04 promoted their directories, as `resourceIdentityLines` renders them:
 * read from the ledger of `origin/main` at `d096178`, the commit this work
 * item branched from, and never regenerated.
 *
 * A `git mv` may not touch any of it. A line carries no directory, only the
 * Worker name, the config's file name and what Cloudflare addresses, so a
 * promotion that is genuinely a move leaves the lines byte-identical. The
 * trailing `sha256` is the digest of the Wrangler config file, which closes
 * what the name-only `vars` and `secrets` fields leave open.
 *
 * U09 is the one work item that edits a line here, and only in the commit that
 * edits that collector's config: switching a source to the shared DATA bucket
 * adds the `COLLECTION_TARGET` var and the `DATA` binding, which moves `vars`,
 * `r2` and the config digest. Everything Cloudflare addresses on its own — the
 * Worker name, the crons, the Email route, the Durable Object classes and
 * tags, the per-source buckets — still may not move, and a diff that changes
 * any of those is the failure this list exists to catch.
 *
 * ADR 0034 refreshes only the SMBC config digest: its collector schema moves
 * to v2 to retain authenticated request account context; resource identities
 * and variable names are unchanged.
 *
 * The GLOBAL PASS line's digest was refreshed on 2026-10-04 (#408): its
 * `COLLECTOR_SCHEMA_VERSION` value moved to `globalpass-browser-poc-v3` with
 * the page walk. `vars=` lists names only, so only `sha256=` moved.
 *
 * Every digest was refreshed on 2026-11-09: each config gained
 * `observability.issues.enabled` (Workers Issues). `observability` is not a
 * resource identity, so only `sha256=` moved.
 *
 * Every digest was refreshed on 2026-11-17: each config dropped
 * `workers_dev: true`, which is Wrangler's default without routes. Only
 * `sha256=` moved.
 *
 * The V Point Pay line left on 2026-12-23: its disabled app API Worker was
 * retired, not renamed.
 *
 * The MyJCB line gained the plain variable `MYJCB_CARD_SWITCH` on 2026-12-10
 * (ADR 0137), which moves `vars=` and `sha256=`; no resource Cloudflare
 * addresses changed.
 *
 * The GLOBAL PASS and SBI Shinsei digests moved on 2026-12-24 for the rollout
 * grace period (ADR 0085). Only `sha256=` moved.
 *
 * The GLOBAL PASS and SBI Shinsei lines gained the classes and applications
 * that replace their first ones (ADR 0043); the first ones did not move.
 */
const COLLECTOR_IDENTITIES_BEFORE_THE_PROMOTIONS = [
  "kogane-globalpass-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=COLLECTOR_CONTAINER>GlobalPassCollectorContainer,COLLECTOR>GlobalPassCollector do-migrations=v1[sqlite:GlobalPassCollectorContainer],v2[sqlite:GlobalPassCollector] do-exports=- containers=GlobalPassCollectorContainer:./Dockerfile:basic:2,GlobalPassCollector:./Dockerfile:kogane-globalpass-collector browser=BROWSER vpc=MESH>tunnel:6b0ccf30-68b2-494e-baa8-f4f9f3e46b33,CF_EGRESS>network:cf1:network services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION,RELAY_PUBLIC_URL secrets=- sha256=ffe27a2777ccf350970c61f801645d4f227be181b2db932479c367bae6603948",
  "kogane-mobile-suica-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=BROWSER vpc=- services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION secrets=- sha256=6f51c2359450e5e33bf8766b806512fd7fcffa7085fd200e1378cb11f86bb2e6",
  "kogane-moneyforward-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION secrets=- sha256=d54dad5ab6b42bb5fa337bb690b4d1f74697b46ec0d0e22c97a6e25d5d46f5d3",
  "kogane-myjcb-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=BROWSER vpc=- services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION,MYJCB_CARD_SWITCH secrets=- sha256=47e765e95a324cc86458c4f65af4c96591c1848d2acac99772e510476c457731",
  "kogane-sbi-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION secrets=- sha256=c84418af76a98b714f6593417361c3d2c6d65ec5d260789ba04d769cdea0cb90",
  "kogane-sbi-shinsei-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=COLLECTOR_CONTAINER>SbiShinseiCollectorContainer,COLLECTOR>SbiShinseiCollector do-migrations=v1[sqlite:SbiShinseiCollectorContainer],v2[sqlite:SbiShinseiCollector] do-exports=- containers=SbiShinseiCollectorContainer:./Dockerfile:basic:2,SbiShinseiCollector:./Dockerfile:kogane-sbi-shinsei-collector browser=- vpc=MESH>tunnel:6b0ccf30-68b2-494e-baa8-f4f9f3e46b33 services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION,RELAY_PUBLIC_URL secrets=- sha256=46f16143a4f50bdba4daba5b8b8a4bd3824f57377b0ec33d29e60630e9a1a289",
  "kogane-sbi-vc-session-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=SESSION_STATE>SbiVcSessionState do-migrations=v1[sqlite:SbiVcSessionState] do-exports=- containers=- browser=- vpc=TAMIA>tunnel:6b0ccf30-68b2-494e-baa8-f4f9f3e46b33 services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION secrets=- sha256=e4349ca81009dd0af2cf2ccabdc9e666966254cf79e09ae17f08ce9df1636122",
  "kogane-smbc-direct-backfill-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=- r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=BACKFILL_SESSION>SmbcBackfillSession do-migrations=v1[sqlite:SmbcBackfillSession] do-exports=- containers=- browser=- vpc=TAMIA>tunnel:6b0ccf30-68b2-494e-baa8-f4f9f3e46b33 services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION,DEFAULT_BACKFILL_FROM,SMBC_DIRECT_BASE_URL,SMBC_DIRECT_LOGIN_BASE_URL secrets=- sha256=e95bf5786833b09769505b914d4ef9c3bc8aea2060eb5d33ce1711785f5c70ad",
  "kogane-sony-bank-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=COLLECTOR_SCHEMA_VERSION secrets=- sha256=39807aa96ce1b0dd0637bf79162dc5695f6fd12702db2f7d3380184039b26d4b",
  "kogane-vpass-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=LOGIN>recludat-vault identity-tokens=IDENTITY>recludat-vault/kogane-login-v1 assets=- vars=- secrets=- sha256=5481715ad5507771c6904c053438b128ad1558d3c08dc508bf38addb73d6da20",
  "kogane-vpoint-collector-poc config=wrangler.jsonc live=true role=deployed email=false crons=- d1=SCHEDULE_DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=VPOINT_SESSION>VPointSession do-migrations=- do-exports=VPointSession:sqlite containers=- browser=- vpc=- services=- assets=- vars=COLLECTOR_SCHEMA_VERSION,VPOINT_PAY_EMAIL_RECIPIENT secrets=VPOINT_EMAIL_RECIPIENT,VPOINT_MEMBER_NUMBER sha256=fd6fae8fd045c75f3dfd538a96eae3d0f569915c5a02986b615ff0cb186b57b2",
];

/**
 * Worker name and Wrangler config file name of every config in the repository
 * before U04, from the same ledger. A directory move may not add, drop or
 * rename a deployable target. Unlike the lines above, this survives the other
 * promotions of chapter 07 §1, which do edit configs: the App's asset
 * directory follows the UI to `apps/web`. `kogane-read-migrations` is listed
 * because U11 added it on main while this move was in review; it is a config
 * this item neither moves nor touches. `kogane-vpoint-pay-collector-poc` left
 * on 2026-12-23, when the Worker was retired, and the three
 * `kogane-*-20260825` probes on 2026-12-24, when their experiments were.
 */
const WORKER_CONFIGS_BEFORE_THE_PROMOTIONS = [
  "kogane-evidence-browser wrangler.jsonc",
  "kogane-evidence-browser-test wrangler.test.jsonc",
  "kogane-globalpass-collector-poc wrangler.jsonc",
  "kogane-mobile-suica-collector-poc wrangler.jsonc",
  "kogane-moneyforward-collector-poc wrangler.jsonc",
  "kogane-myjcb-collector-poc wrangler.jsonc",
  "kogane-observation-ops-local wrangler.ops.jsonc",
  "kogane-observation-pipeline wrangler.jsonc",
  "kogane-observation-read-diagnostic wrangler.diagnostic.jsonc",
  "kogane-read-migrations wrangler.read-migrations.jsonc",
  "kogane-sbi-collector-poc wrangler.jsonc",
  "kogane-sbi-shinsei-collector-poc wrangler.jsonc",
  "kogane-sbi-vc-session-poc wrangler.jsonc",
  "kogane-smbc-direct-backfill-poc wrangler.jsonc",
  "kogane-sony-bank-collector-poc wrangler.jsonc",
  "kogane-vpass-collector-poc wrangler.jsonc",
  "kogane-vpoint-collector-poc wrangler.jsonc",
];

describe("JSONC reader", () => {
  test("removes comments and trailing commas without touching string contents", () => {
    expect(parseJsonc('{"a": 1, /* c */ "b": ["x", "y",], // tail\n}', "unit")).toEqual({
      a: 1,
      b: ["x", "y"],
    });
    expect(parseJsonc('{"url": "https://example.test/a//b", "q": "a,}"}', "unit")).toEqual({
      url: "https://example.test/a//b",
      q: "a,}",
    });
    expect(stripJsonc('"\\" // not a comment"')).toBe('"\\" // not a comment"');
  });
});

describe("G0-06/G0-07/G0-12 resource ledger", () => {
  test("custom domains are explicit declarations and unsupported route shapes are not dropped", () => {
    expect(customDomainPatterns([{ pattern: "mcp.synthetic.test", custom_domain: true }])).toEqual([
      "mcp.synthetic.test",
    ]);
    for (const routes of [
      undefined,
      null,
      {},
      "mcp.synthetic.test",
      ["mcp.synthetic.test"],
      [{ pattern: "mcp.synthetic.test" }],
      [{ pattern: "mcp.synthetic.test", custom_domain: false }],
      [{ pattern: "mcp.synthetic.test", custom_domain: "true" }],
      [{ pattern: "mcp.synthetic.test", custom_domain: true, zone_id: "synthetic" }],
      [{ pattern: "mcp.synthetic.test", custom_domain: true }, { pattern: "other.test/*" }],
      [{ pattern: "*.synthetic.test", custom_domain: true }],
      [{ pattern: "https://mcp.synthetic.test/mcp", custom_domain: true }],
      [{ pattern: "mcp..test", custom_domain: true }],
      [
        { pattern: "mcp.synthetic.test", custom_domain: true },
        { pattern: "mcp.synthetic.test", custom_domain: true },
      ],
    ])
      expect(customDomainPatterns(routes)).toBeNull();
    const app = ledger.directories
      .find((entry) => entry.directory === "services/app")!
      .workers.find((worker) => worker.name === "kogane-evidence-browser")!;
    // infra manages the App's hostname, so the configuration declares none.
    expect(app.customDomains).toBeUndefined();
    expect(app.unextractedKeys).toEqual([]);
    expect(renderResourceMarkdown(ledger)).not.toContain("Declared custom domains");
  });
  test("infra/resources.json is the current generator output", () => {
    expect(readFileSync(join(REPO_ROOT, LEDGER_JSON_PATH), "utf8")).toBe(
      `${JSON.stringify(ledger, null, 2)}\n`,
    );
  });

  test("infra/resources.md is the current generator output", () => {
    expect(readFileSync(join(REPO_ROOT, LEDGER_MARKDOWN_PATH), "utf8")).toBe(
      renderResourceMarkdown(ledger),
    );
  });

  test("every wrangler config tracked by git is in the ledger", () => {
    const result = Bun.spawnSync(
      [
        "git",
        "ls-files",
        "-z",
        "--",
        "apps/*/wrangler*",
        "experiments/*/wrangler*",
        "poc/*/wrangler*",
        "services/*/wrangler*",
      ],
      { cwd: REPO_ROOT },
    );
    expect(result.exitCode).toBe(0);
    // wrangler.config.ts controls cf bundling; canonical runtime identities
    // remain in the JSON/TOML configs and native parity is guarded separately.
    const tracked = result.stdout
      .toString()
      .split("\0")
      .filter((path) => /\/wrangler[^/]*\.(?:jsonc|json|toml)$/u.test(path))
      .sort();
    expect(tracked.length).toBeGreaterThan(0);
    expect(
      ledger.directories.flatMap((entry) => entry.workers.map((w) => w.config)).sort(),
    ).toEqual(tracked);
  });

  test("every walked workspace directory carries a plan disposition", () => {
    expect(
      ledger.directories.filter((entry) => entry.disposition === null).map((e) => e.directory),
    ).toEqual([]);
    // A stale disposition key would silently document a directory that no
    // longer exists; the moves of 07 §1 must update this map.
    expect(Object.keys(DISPOSITIONS).sort()).toEqual(
      ledger.directories.map((entry) => entry.directory).sort(),
    );
  });

  test("no wrangler config declares a resource the ledger does not extract", () => {
    expect(
      ledger.directories
        .flatMap((entry) => entry.workers)
        .filter((worker) => worker.unextractedKeys.length > 0)
        .map((worker) => `${worker.config}: ${worker.unextractedKeys.join(",")}`),
    ).toEqual([]);
  });

  test("the deployed identities of the live account are all accounted for", () => {
    // Anything live without a config here cannot be redeployed from this
    // repository; U15 has to decide about it explicitly rather than by silence.
    expect(ledger.summary.liveWorkersWithoutConfig).toEqual([
      ...LIVE_INVENTORY.workersWithoutConfig,
    ]);
    expect(ledger.summary.liveBucketsWithoutConfig).toEqual([]);
    expect(ledger.summary.d1Databases.filter((entry) => entry.live)).toEqual([
      {
        // The READ database of U11: created empty on 2026-09-11; its
        // migrations are applied through the processor's read-migrations
        // configuration only.
        databaseName: "kogane-read",
        databaseId: "320ebe31-a031-48a1-985f-0e6fabbd517a",
        live: true,
        bindings: [
          "kogane-evidence-browser",
          "kogane-observation-pipeline",
          "kogane-read-migrations",
        ],
      },
      {
        databaseName: "kogane-raw-evidence",
        databaseId: "b335a887-250d-45c9-bd72-af83f35fdc60",
        live: true,
        bindings: [
          "kogane-epos-collector",
          "kogane-evidence-browser",
          "kogane-globalpass-collector-poc",
          "kogane-jal-mileage-bank-collector",
          "kogane-mizuho-collector",
          "kogane-mobile-suica-collector-poc",
          "kogane-moneyforward-collector-poc",
          "kogane-mufg-card-collector",
          "kogane-myjcb-collector-poc",
          "kogane-observation-pipeline",
          "kogane-observation-read-diagnostic",
          "kogane-prestia-bank-collector",
          "kogane-recruit-collector",
          "kogane-sbi-collector-poc",
          "kogane-sbi-shinsei-collector-poc",
          "kogane-sbi-vc-session-poc",
          "kogane-smart-ex-collector",
          "kogane-sony-bank-collector-poc",
          "kogane-st-george-collector",
          "kogane-sumishin-sbi-bank-collector",
          "kogane-vpass-collector-poc",
          "kogane-vpoint-collector-poc",
          "kogane-wester-collector",
          "kogane-yodobashi-collector",
        ],
      },
    ]);
  });

  test("PoC directories with a live cron or a live Worker are marked live", () => {
    // G0-12: "nothing imports it" is not a reason to delete a collector.
    const cronWorkers = new Set(ledger.summary.crons.filter((e) => e.live).map((e) => e.worker));
    expect(cronWorkers.size).toBe(0); // ADR 0039 moves all configured jobs to alarms.
    for (const directory of ledger.directories) {
      const hasLive = directory.workers.some(
        (worker) => worker.liveWorker || worker.r2.some((entry) => entry.live),
      );
      expect(directory.disposition?.liveResourceStatus.startsWith("LIVE(") ?? false).toBe(hasLive);
    }
  });

  test("Durable Object classes keep a tag or an explicit sqlite export", () => {
    for (const entry of ledger.summary.durableObjectClasses) {
      expect(entry.className).not.toBe("");
      expect(entry.storage).toBe("sqlite");
    }
  });
});

/**
 * The identity lines of every Wrangler config that moved when
 * `services/evidence-browser` became `services/app` and
 * `services/observation-pipeline` became `services/processor`, captured from
 * the configs' bytes **before** the move.
 *
 * Six of the seven digests are the bytes as they stood on the old path: the
 * move was a rename and nothing inside the configs had to change, because both
 * directories stayed two levels below the repository root and every relative
 * path in them (`../../apps/web/dist`, `../../apps/web/dist-production`,
 * `../../packages/storage-d1/migrations/core`,
 * `../../packages/storage-d1/migrations/read`) still resolves.
 *
 * The exception is `kogane-read-migrations`, whose digest is
 * e5c9c269… rather than the pre-move 2146336c…: its header comment quotes the
 * `wrangler d1 migrations apply --config <path>` command that runs it, and that
 * path is the file's own. Nothing it declares changed — same binding, same
 * database id, same `migrations_dir` — which is exactly what the rest of the
 * line asserts.
 *
 * Three lines were refreshed when U16 landed on main while this move was in
 * review: `kogane-evidence-browser`, `kogane-evidence-browser-test` and
 * `kogane-observation-pipeline` gain `REWARD_READ_PROJECTION_ENABLED` (and the
 * test config `REWARDS_V2_ENABLED`) in `vars=`, with the digest that follows
 * from it. Only those two fields moved on each line — the Worker names, D1 and
 * R2 bindings, the queue consumer, the cron and the asset directories are the
 * pre-move values still, which is what this list exists to prove about the
 * rename. A var added by another change is not a rename changing an identity.
 *
 * Three lines were refreshed again when the command grant lists became
 * explicit allow-lists: `kogane-evidence-browser`,
 * `kogane-evidence-browser-test` and `kogane-demo` declare the new
 * `OPERATOR_SUBJECTS` var (the demo also declares `AGENT_GRANTS`, to state
 * that it grants nobody), with the digests that follow from it. Only `vars=`
 * and `sha256=` moved on each line, for the same reason as above: the Worker
 * names, the D1 and R2 bindings, the service binding and the asset directories
 * are the pre-move values still.
 *
 * Three lines were refreshed once more for the release postcheck (U14,
 * plan 11 §6): `kogane-evidence-browser` and `kogane-evidence-browser-test`
 * gain `HEALTH_PROBE_TOKENS` and `RELEASE_SHA`, and
 * `kogane-observation-pipeline` gains `RELEASE_SHA`, in `vars=` with the
 * digests that follow. Again only `vars=` and `sha256=` moved: the App's
 * `PIPELINE` service binding is the one it already had — the health route
 * reuses it rather than adding a second binding to the same Worker — and no
 * Worker name, database id, bucket, queue, Durable Object class or cron
 * changed.
 *
 * One line was refreshed for card purchase recognition:
 * `kogane-observation-pipeline` gains `PURCHASE_RECOGNITION_ENABLED`
 * (shipped `"0"`, with its comment) in `vars=`, with the digest that follows.
 * Only `vars=` and `sha256=` moved: the Worker name, the D1 and R2 bindings,
 * the queue consumer and the cron are the pre-move values still. The lane
 * reads and writes CORE through the `DB` binding it already had.
 *
 * The same line was refreshed again when the lane was turned on in production
 * on 2026-09-24: `PURCHASE_RECOGNITION_ENABLED` goes from `"0"` to `"true"`,
 * with its comment. `vars=` lists names only, so only `sha256=` moved; the
 * Worker name, bindings, queue consumer and cron are the pre-move values still.
 */
// ADR 0040 adds only the PRESTIA bank RPC service binding and corresponding Processor config digest.
// ADR 0048 adds only the Processor var OPS_COLLECTOR_DISPATCH_CONNECTIONS (shipped empty) and its config digest;
// naming connections in it (owner, 2026-11-08) moves only that digest.
// Approved retirement removes only obsolete projection target vars. Other resource identities stay fixed.
// The App configs drop BALANCE_PROJECTION_ENABLED, EVENTS_V2_ENABLED and REWARDS_V2_ENABLED.
// Processor BALANCE_PROJECTION_ENABLED stays; only that config's comment and sha256 moved.
// ADR 0063 adds inert MCP delegation configuration; physical resource identities stay fixed.
// ADR 0047 activation adds only the App MCP audience/read grant and dedicated custom domain.
// Its reviewed config digest is refreshed; all other moved resource identities stay pinned.
// 2026-11-09: App and Processor digests refreshed for `observability.issues.enabled` only.
// 2026-11-17: Processor digest refreshed for dropping `enable_ctx_exports`, on by date.
// 2026-11-29: App digest refreshed for OPERATOR_SUBJECTS naming the operator's current Access user.
// 2026-12-11: Processor drops OPS_COLLECTOR_DISPATCH_CONNECTIONS (every connection dispatches); vars and digest moved.
// 2026-12-25: App drops its custom domain, which infra manages (ADR 0047); digest moved.
// 2026-12-25: Processor drops RELEASE_CANDIDATES_ENABLED (ADR 0162); vars and digest moved.
const FROZEN_MOVED_IDENTITIES = [
  "kogane-evidence-browser config=wrangler.jsonc live=true role=deployed email=false crons=- d1=DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60,READ>kogane-read#320ebe31-a031-48a1-985f-0e6fabbd517a r2=EVIDENCE>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=PIPELINE>kogane-observation-pipeline assets=../../apps/web/dist-production>ASSETS vars=ACCESS_AUDIENCE,ACCESS_ISSUER,ACCESS_MCP_AUDIENCE,AGENT_GRANTS,COMMANDS_ENABLED,DEPLOYMENT_SCHEDULE_TOKENS,EVIDENCE_SOURCE_ID,HEALTH_PROBE_TOKENS,OPERATOR_SUBJECTS,OPS_API_ENABLED,RELEASE_SHA,SCHEDULES_ENABLED,SESSION_REFRESH_POLICY secrets=- sha256=f9a8e616b99c2bbcb2f213240b65903799f97f850fd7b3343058abece3a7f53e",
  "kogane-evidence-browser-test config=wrangler.test.jsonc live=false role=test-only email=false crons=- d1=DB>test#00000000-0000-0000-0000-000000000001,READ>test-read#00000000-0000-0000-0000-000000000002 r2=EVIDENCE>test kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=- assets=test/assets>ASSETS vars=ACCESS_AUDIENCE,ACCESS_ISSUER,AGENT_GRANTS,COMMANDS_ENABLED,EVIDENCE_SOURCE_ID,HEALTH_PROBE_TOKENS,OPERATOR_SUBJECTS,OPS_API_ENABLED,RELEASE_SHA,SESSION_REFRESH_POLICY secrets=- sha256=d9c04b81a5232b2c80eb8815c8b684c35783f870ed964395d36c5d09b282936a",
  "kogane-observation-ops-local config=wrangler.ops.jsonc live=false role=binding-only email=false crons=- d1=- r2=- kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=OBSERVATIONS>kogane-observation-pipeline assets=- vars=- secrets=- sha256=11d76c572c2a1b73c0533dbd52360ec78b93065808e6c6584c01571c21046b99",
  "kogane-observation-pipeline config=wrangler.jsonc live=true role=deployed email=false crons=- d1=DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60@../../packages/storage-d1/migrations/core,READ>kogane-read#320ebe31-a031-48a1-985f-0e6fabbd517a r2=EVIDENCE>kogane-raw-evidence,DATA>kogane-raw-evidence kv=- queue-producers=- queue-consumers=kogane-collection-terminals[dlq:kogane-collection-terminals-dlq,batch:10,retries:5,concurrency:2] do=SCHEDULE_ALARMS>ScheduleAlarm do-migrations=alarm-v1[sqlite:ScheduleAlarm] do-exports=- containers=- browser=- vpc=- services=SCHEDULE_GLOBALPASS>kogane-globalpass-collector-poc,SCHEDULE_VPASS>kogane-vpass-collector-poc,SCHEDULE_MYJCB>kogane-myjcb-collector-poc,SCHEDULE_SBI_SECURITIES>kogane-sbi-collector-poc,SCHEDULE_SBI_SHINSEI>kogane-sbi-shinsei-collector-poc,SCHEDULE_SONY_BANK>kogane-sony-bank-collector-poc,SCHEDULE_SBI_VC_TRADE>kogane-sbi-vc-session-poc,SCHEDULE_MOBILE_SUICA>kogane-mobile-suica-collector-poc,SCHEDULE_MONEYFORWARD>kogane-moneyforward-collector-poc,SCHEDULE_VPOINT>kogane-vpoint-collector-poc,SCHEDULE_MIZUHO>kogane-mizuho-collector,SCHEDULE_ST_GEORGE>kogane-st-george-collector,SCHEDULE_PRESTIA_BANK>kogane-prestia-bank-collector,SCHEDULE_EPOS>kogane-epos-collector,SCHEDULE_JAL_MILEAGE_BANK>kogane-jal-mileage-bank-collector,SCHEDULE_RECRUIT>kogane-recruit-collector,SCHEDULE_WESTER_POINTS>kogane-wester-collector,SCHEDULE_YODOBASHI>kogane-yodobashi-collector,SCHEDULE_SUMISHIN_SBI_BANK>kogane-sumishin-sbi-bank-collector,SCHEDULE_SMART_EX>kogane-smart-ex-collector,SCHEDULE_MUFG_CARD>kogane-mufg-card-collector assets=- vars=BALANCE_PROJECTION_ENABLED,COLLECTION_ACCOUNT_ID,COLLECTION_DATA_BUCKET,COLLECTION_INGEST_CLIENT,OPS_DISPATCH_ENABLED,PURCHASE_RECOGNITION_ENABLED,RECONCILIATION_ENABLED,RELEASE_SHA,REPORTS_ENABLED,REWARD_CLAIMS_ENABLED,REWARD_READ_PROJECTION_ENABLED,SCHEDULES_ENABLED,SHARED_R2_INGEST_ENABLED secrets=- sha256=3cf8bc0a79db6688af39e4434d309df782cb4b0b885640d3970611f73a956a64",
  "kogane-observation-read-diagnostic config=wrangler.diagnostic.jsonc live=false role=binding-only email=false crons=- d1=DB>kogane-raw-evidence#b335a887-250d-45c9-bd72-af83f35fdc60 r2=EVIDENCE>kogane-raw-evidence kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=- assets=- vars=- secrets=- sha256=217362ccd61c7afe80d99354b372ccb1196f71ceb9759154ffc7c584935fba81",
  "kogane-read-migrations config=wrangler.read-migrations.jsonc live=false role=binding-only email=false crons=- d1=READ>kogane-read#320ebe31-a031-48a1-985f-0e6fabbd517a@../../packages/storage-d1/migrations/read r2=- kv=- queue-producers=- queue-consumers=- do=- do-migrations=- do-exports=- containers=- browser=- vpc=- services=- assets=- vars=- secrets=- sha256=47e68ecd6efcb465096b92103cb8cd336804b3014eb7cced7c2a65b2f1275118",
];

describe("G0-06/G0-07/G5-15 the directory rename changed no runtime identity", () => {
  test("the moved configs declare what they declared before the move", () => {
    const moved = new Set(
      ledger.directories
        .filter(
          (entry) => entry.directory === "services/app" || entry.directory === "services/processor",
        )
        .flatMap((entry) => entry.workers.map((worker) => worker.name)),
    );
    // Six configs remain after public demo retirement; a missing one would pass by
    // comparing nothing.
    expect(moved.size).toBe(6);
    expect(
      resourceIdentityLines(ledger).filter((line) => moved.has(line.split(" ")[0] as string)),
    ).toEqual(FROZEN_MOVED_IDENTITIES);
  });

  test("no Worker name, bucket, queue or database id mentions the new directory names", () => {
    // A directory rename that leaked into a resource name is the failure G0-06
    // and G5-15 are about: `wrangler deploy` would create a second Worker and
    // leave the live one running.
    for (const line of FROZEN_MOVED_IDENTITIES) {
      const [name = "", ...rest] = line.split(" ");
      expect(name.startsWith("kogane-")).toBe(true);
      expect(rest.join(" ")).not.toContain("services/app");
      expect(rest.join(" ")).not.toContain("services/processor");
    }
  });
});

/**
 * Where chapter 07 §1 puts each promoted collector. The Worker name on the left
 * is the identity Cloudflare knows; the directory on the right is the only
 * thing U04 changed about it.
 */
const PROMOTED_COLLECTOR_DIRECTORIES: readonly (readonly [string, string])[] = [
  ["kogane-globalpass-collector-poc", "services/collector-globalpass"],
  ["kogane-mobile-suica-collector-poc", "services/collector-mobile-suica"],
  ["kogane-moneyforward-collector-poc", "services/collector-moneyforward"],
  ["kogane-myjcb-collector-poc", "services/collector-myjcb"],
  ["kogane-sbi-collector-poc", "services/collector-sbi-securities"],
  ["kogane-sbi-shinsei-collector-poc", "services/collector-sbi-shinsei"],
  ["kogane-sbi-vc-session-poc", "services/collector-sbi-vc-trade"],
  ["kogane-smbc-direct-backfill-poc", "services/collector-smbc-direct"],
  ["kogane-sony-bank-collector-poc", "services/collector-sony-bank"],
  ["kogane-vpass-collector-poc", "services/collector-vpass"],
  ["kogane-vpoint-collector-poc", "services/collector-vpoint"],
];

describe("G0-06/G0-07/G5-15 a moved directory keeps its resource identities", () => {
  // The promotions of chapter 07 §1 are `git mv` plus repointing, and 11 §4
  // names the failure mode they must not have: a directory move that renames
  // infrastructure. `resourceIdentityLines` drops exactly what a move changes
  // and keeps everything Cloudflare addresses, so the pre-move lines have to
  // survive the move unchanged.
  const identities = resourceIdentityLines(ledger);

  test("the collectors retain their approved identities after storage and admin-token retirement", () => {
    const promoted = new Set(
      COLLECTOR_IDENTITIES_BEFORE_THE_PROMOTIONS.map((line) => line.split(" ")[0] as string),
    );
    expect(identities.filter((line) => promoted.has(line.split(" ")[0] as string))).toEqual(
      COLLECTOR_IDENTITIES_BEFORE_THE_PROMOTIONS,
    );
  });

  test("each promoted collector is deployable from the directory the plan named", () => {
    // G0-12 read forwards: the collectors are still in the repository, still
    // have a config, and are where 07 §1 says they belong.
    const byWorker = new Map(
      ledger.directories.flatMap((entry) =>
        entry.workers.map((worker) => [worker.name, entry.directory] as const),
      ),
    );
    for (const [worker, directory] of PROMOTED_COLLECTOR_DIRECTORIES)
      expect([worker, byWorker.get(worker)]).toEqual([worker, directory]);
  });

  test("all remaining Worker configs are accounted for after legacy retirement", () => {
    expect(
      ledger.directories
        .flatMap((entry) =>
          entry.workers.map((worker) => `${worker.name} ${basename(worker.config)}`),
        )
        .sort(),
    ).toEqual(
      [
        ...WORKER_CONFIGS_BEFORE_THE_PROMOTIONS,
        // Added after the directory promotions; no historical identity changed.
        "kogane-epos-collector wrangler.jsonc",
        "kogane-recruit-collector wrangler.jsonc",
        "kogane-yodobashi-collector wrangler.jsonc",
        "kogane-mizuho-collector wrangler.jsonc",
        "kogane-st-george-collector wrangler.jsonc",
        "kogane-prestia-bank-collector wrangler.jsonc",
        "kogane-jal-mileage-bank-collector wrangler.jsonc",
        "kogane-wester-collector wrangler.jsonc",
        "kogane-smart-ex-collector wrangler.jsonc",
        "kogane-sumishin-sbi-bank-collector wrangler.jsonc",
        "kogane-mufg-card-collector wrangler.jsonc",
        // Prepared only: disabled synthetic conformance, not a live deployment.
        "kogane-d1-conformance-20261009 wrangler.jsonc",
      ].sort(),
    );
  });
});
