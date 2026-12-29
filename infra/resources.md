# Runtime resource ledger

Generated from the `wrangler*.jsonc` files under `apps/`, `experiments/`, `poc/` and `services/` by
`scripts/resource-ledger.ts`. Do not edit by hand: `scripts/resource-ledger.test.ts`
regenerates it and fails when this file and the configs disagree.

Live column: Cloudflare account `59ea63cc00914b30ca410b062ae2bb7f`, read 2026-09-13.
Queues, Durable Object namespaces, cron triggers and Email routes are not listable through that
API, so they are derived from the configs and are **unverified against the live account**.

Unified plan U01. The directory moves of chapter 07 §1 must not change any identity in this
file: Worker `name`, Durable Object class name and migration tag, R2 bucket name, Queue name,
cron expression, Email route or D1 id (acceptance tests G0-06, G0-07, G0-12).

## Summary

- Wrangler configs: 29
- Distinct Workers that exist in the account: 13
- Live Workers with no config in this repository: —
- Live R2 buckets no config references: —
- Workers with an `email()` handler (Email routes are configured outside this repository): —

## D1 databases

| database | id | live | bound by |
| --- | --- | --- | --- |
| test | `00000000-0000-0000-0000-000000000001` | no | kogane-evidence-browser-test |
| test-read | `00000000-0000-0000-0000-000000000002` | no | kogane-evidence-browser-test |
| kogane-d1-conformance-20261009 | `00000000-0000-4000-8000-000000000000` | no | kogane-d1-conformance-20261009 |
| kogane-read | `320ebe31-a031-48a1-985f-0e6fabbd517a` | yes | kogane-evidence-browser<br>kogane-observation-pipeline<br>kogane-read-migrations |
| kogane-raw-evidence | `b335a887-250d-45c9-bd72-af83f35fdc60` | yes | kogane-epos-collector<br>kogane-evidence-browser<br>kogane-globalpass-collector-poc<br>kogane-jal-mileage-bank-collector<br>kogane-mizuho-collector<br>kogane-mobile-suica-collector-poc<br>kogane-moneyforward-collector-poc<br>kogane-mufg-card-collector<br>kogane-myjcb-collector-poc<br>kogane-observation-pipeline<br>kogane-observation-read-diagnostic<br>kogane-prestia-bank-collector<br>kogane-recruit-collector<br>kogane-sbi-collector-poc<br>kogane-sbi-shinsei-collector-poc<br>kogane-sbi-vc-session-poc<br>kogane-smart-ex-collector<br>kogane-sony-bank-collector-poc<br>kogane-st-george-collector<br>kogane-sumishin-sbi-bank-collector<br>kogane-vpass-collector-poc<br>kogane-vpoint-collector-poc<br>kogane-wester-collector<br>kogane-yodobashi-collector |

## R2 buckets

| bucket | live | bound by |
| --- | --- | --- |
| kogane-raw-evidence | yes | kogane-epos-collector<br>kogane-evidence-browser<br>kogane-globalpass-collector-poc<br>kogane-jal-mileage-bank-collector<br>kogane-mizuho-collector<br>kogane-mobile-suica-collector-poc<br>kogane-moneyforward-collector-poc<br>kogane-mufg-card-collector<br>kogane-myjcb-collector-poc<br>kogane-observation-pipeline<br>kogane-observation-read-diagnostic<br>kogane-prestia-bank-collector<br>kogane-recruit-collector<br>kogane-sbi-collector-poc<br>kogane-sbi-shinsei-collector-poc<br>kogane-sbi-vc-session-poc<br>kogane-smart-ex-collector<br>kogane-smbc-direct-backfill-poc<br>kogane-sony-bank-collector-poc<br>kogane-st-george-collector<br>kogane-sumishin-sbi-bank-collector<br>kogane-vpass-collector-poc<br>kogane-vpoint-collector-poc<br>kogane-wester-collector<br>kogane-yodobashi-collector |
| test | no | kogane-evidence-browser-test |

## Queues

| queue | producers | consumers | dead letter | exists |
| --- | --- | --- | --- | --- |
| kogane-collection-terminals | — | kogane-observation-pipeline | kogane-collection-terminals-dlq | declared (unverified) |

## Durable Object classes and migration tags

| worker | class | migration tag | storage |
| --- | --- | --- | --- |
| kogane-globalpass-collector-poc | GlobalPassCollector | v2 | sqlite |
| kogane-globalpass-collector-poc | GlobalPassCollectorContainer | v1 | sqlite |
| kogane-observation-pipeline | ScheduleAlarm | alarm-v1 | sqlite |
| kogane-sbi-shinsei-collector-poc | SbiShinseiCollector | v2 | sqlite |
| kogane-sbi-shinsei-collector-poc | SbiShinseiCollectorContainer | v1 | sqlite |
| kogane-sbi-vc-session-poc | SbiVcSessionState | v1 | sqlite |
| kogane-smbc-direct-backfill-poc | SmbcBackfillSession | v1 | sqlite |
| kogane-st-george-collector | StGeorgeCollectionState | v1 | sqlite |
| kogane-st-george-collector | StGeorgeCollector | v2 | sqlite |
| kogane-st-george-collector | StGeorgeCollectorContainer | v1 | sqlite |
| kogane-vpoint-collector-poc | VPointSession | (declared via exports) | sqlite |

## Cron triggers

| worker | cron (UTC) | deployed |
| --- | --- | --- |

## Executed plan rows that left the table

Directories the plan's dispositions retired, or promoted into `packages/`, where no runtime
resource is declared. They are listed here because they are no longer in the table below; the
commit column is what `git show` needs to read removed code back (acceptance test G0-12: none
of these was retired merely because nothing imported it). A directory promoted *within* the
scanned workspaces keeps its row below with `EXECUTED_U04`.

| was | action | result | last commit | live-resource check |
| --- | --- | --- | --- | --- |
| `services/raw-evidence` | `retire-legacy-service` | packages/application in-process registration; central R2 retirement archive | `bdee142d49f8` | 2026-09-13: old Worker, old queues and per-source buckets deleted and absence verified; 2989 original objects preserved and hash-verified in central R2 |
| `services/collector-r2-importer` | `retire-legacy-service` | packages/application in-process registration; central R2 retirement archive | `bdee142d49f8` | 2026-09-13: old Worker, old queues and per-source buckets deleted and absence verified; 2989 original objects preserved and hash-verified in central R2 |
| `poc/camoufox-container-probe` | `retire-candidate` | docs/research/camoufox.md (code removed) | `5fb143e0f77a` | no wrangler config, no Worker, no bucket, no cron, no container application; local image deleted 2026-08-26 |
| `poc/collector-diagnostics` | `promote-shared` | packages/collector-diagnostics (7 collector Workers; exports createDiagnostics, safeErrorDetails) | `5fb143e0f77a` | no wrangler config of its own; it is a library every collector Worker on the account links into its bundle, so it is promoted rather than retired |
| `poc/kameleo-container-probe` | `retire-candidate` | docs/research/kameleo.md (code removed) | `5fb143e0f77a` | no wrangler config, no Worker, no bucket, no cron; local container, volume and image deleted 2026-08-26 |
| `poc/oci-browser-probe` | `isolate-or-retire` | docs/research/oci-browser.md (code removed; conclusions in docs/authenticated-collectors.md) | `5fb143e0f77a` | retire branch: no wrangler config, no Worker and no OCI relay — the only collector relay is the pre-existing tamia Tunnel (GLOBAL PASS, exit JP/KIX ASN 18144); the probe's own install on host bots was purged and verified on 2026-08-26 |
| `poc/sbi-securities` | `classify-before-delete` | docs/research/sbi-securities.md (code removed; no operational CLI added to the collector) | `5fb143e0f77a` | no wrangler config, Worker, bucket or cron; a local overlay on an external checkout, superseded by services/collector-sbi-securities (kogane-sbi-collector-poc), which reimplements the same read-only paths without mnie |
| `poc/sbi-vc-trade-client` | `promote-shared-if-used` | packages/sbi-vc-trade-client | `5fb143e0f77a` | no wrangler config of its own; services/collector-sbi-vc-trade links it into the bundle of kogane-sbi-vc-session-poc, so it is promoted rather than retired |
| `experiments/cloudflare-browser-run` | `isolate-or-promote` | docs/research/cloudflare-browser-run.md (code removed) | `0f1e5b1fe337` | 2026-12-24: Worker kogane-vpass-browser-run-20260825 absent from the live Workers; it, its secrets and its sessions were deleted on 2026-08-26 |
| `experiments/cloudflare-runtime-probe` | `isolate` | docs/research/cloudflare-runtime.md (code removed) | `0f1e5b1fe337` | 2026-12-24: Worker kogane-vpass-runtime-probe-20260825 absent from the live Workers; it and its Durable Object namespace were deleted on 2026-08-26, and its container application was never created |
| `experiments/tamia-tcp-bridge` | `promote-service-if-used` | docs/research/tamia-tcp-bridge.md (code removed) | `0f1e5b1fe337` | 2026-12-24: Worker kogane-tamia-tcp-bridge-20260825 absent from the live Workers; it and its secret were deleted on 2026-08-26, and the shared tamia Tunnel is not the probe's and stays |
| `services/collector-vpoint-pay` | `retire-legacy-service` | docs/legacy-retirement.md (code removed; notices are recorded by services/collector-vpoint) | `9d3ef4fd6f75` | 2026-12-24: Worker kogane-vpoint-pay-collector-poc and its empty Durable Object namespace deleted through risu729/infra PR 748, absence verified at 18:36 UTC; objects in the shared DATA bucket stay |

## Directories

### `apps/web`

- Disposition (poc_disposition.csv row poc/observation-pipeline + decision D1): `promoted-from-poc` → apps/web (the React client and its frontend tests)
- Required verification: U04 executed the move; the three bundles are byte-identical and the client imports no service internal
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: NO_LIVE_RESOURCE

No wrangler config.

### `experiments/d1-conformance`

- Disposition (docs/plans/2026-10-d1-conformance.md; ADR 0054 remote gate): `isolated-synthetic-preparation` → experiments/d1-conformance
- Required verification: Local binding tests and independent review; root-approved new-resource identity, remote evidence, CPU telemetry and cleanup remain separate gates
- Execution status: PREPARED_REMOTE_APPROVAL_REQUIRED (plan recorded `NOT_PROVISIONED_BY_THIS_PREPARATION`)
- Live resources: NO_LIVE_RESOURCE

#### `kogane-d1-conformance-20261009` — `experiments/d1-conformance/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/worker.ts
- D1: DB → kogane-d1-conformance-20261009 `00000000-0000-4000-8000-000000000000` (migrations_dir `../../packages/storage-d1/migrations/core`) (not live)
- R2: —
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: —
- Crons: —
- Assets: —
- Vars (names only): RUN_AUTHORIZATION
- Required secrets (names only): —

### `experiments/mizuho-direct`

- Disposition (direct collector feasibility follow-up, 2026-09-13): `isolated-as-experiment` → experiments/mizuho-direct (public-entry diagnostics; parsers promoted to packages/parsers)
- Required verification: Integrated local account/history reads verified; unattended renewal and cloud execution unverified
- Execution status: LOCAL_FEASIBILITY_ONLY (plan recorded `NO_RESOURCES_DECLARED`)
- Live resources: NO_LIVE_RESOURCE

No wrangler config.

### `experiments/observation-pipeline-local`

- Disposition (poc_disposition.csv row poc/observation-pipeline + decision D1): `isolated-as-experiment` → experiments/observation-pipeline-local (EXPERIMENT.md: risu729, 2026-12-31)
- Required verification: U04 executed the move; retire once the App API covers replay and status (docs/research/observation-pipeline-poc.md)
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: NO_LIVE_RESOURCE

No wrangler config.

### `experiments/st-george-automation`

- Disposition (St.George automation proof of concept, 2026-09-13): `isolate` → experiments/st-george-automation
- Required verification: Local browser automation and synthetic checks only; authenticated routes require Kuebiko evidence before promotion
- Execution status: LOCAL_POC (plan recorded `NOT_VERIFIED`)
- Live resources: NO_LIVE_RESOURCE

No wrangler config.

### `services/app`

- Disposition (plan 07 §1 + decision D1): `rename-directory` → services/app
- Required verification: Production Worker identity retained; public synthetic demo retired on 2026-09-13
- Execution status: EXECUTED_RENAME (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-evidence-browser; buckets=kogane-raw-evidence)

#### `kogane-evidence-browser` — `services/app/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/worker.ts
- D1: DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`<br>READ → kogane-read `320ebe31-a031-48a1-985f-0e6fabbd517a`
- R2: EVIDENCE → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: PIPELINE → kogane-observation-pipeline
- Crons: —
- Assets: `../../apps/web/dist-production` → ASSETS
- Vars (names only): ACCESS_AUDIENCE<br>ACCESS_ISSUER<br>ACCESS_MCP_AUDIENCE<br>AGENT_GRANTS<br>COMMANDS_ENABLED<br>DEPLOYMENT_SCHEDULE_TOKENS<br>EVIDENCE_SOURCE_ID<br>HEALTH_PROBE_TOKENS<br>OPERATOR_SUBJECTS<br>OPS_API_ENABLED<br>RELEASE_SHA<br>SCHEDULES_ENABLED<br>SESSION_REFRESH_POLICY
- Required secrets (names only): —

#### `kogane-evidence-browser-test` — `services/app/wrangler.test.jsonc`

- Role: test-only; exists in the account: no
- Entry point: src/worker.ts
- D1: DB → test `00000000-0000-0000-0000-000000000001` (not live)<br>READ → test-read `00000000-0000-0000-0000-000000000002` (not live)
- R2: EVIDENCE → test (not live)
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: —
- Crons: —
- Assets: `test/assets` → ASSETS
- Vars (names only): ACCESS_AUDIENCE<br>ACCESS_ISSUER<br>AGENT_GRANTS<br>COMMANDS_ENABLED<br>EVIDENCE_SOURCE_ID<br>HEALTH_PROBE_TOKENS<br>OPERATOR_SUBJECTS<br>OPS_API_ENABLED<br>RELEASE_SHA<br>SESSION_REFRESH_POLICY
- Required secrets (names only): —

### `services/collector-epos`

- Disposition (EPOS Net inquiries, ADR 0141): `promote-service` → services/collector-epos
- Required verification: Verify the first Browser Run collection, challenge stop and registered datasets before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-epos-collector` — `services/collector-epos/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: —
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): EPOS_PASSWORD<br>EPOS_USER_ID

### `services/collector-globalpass`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-globalpass
- Required verification: keep Container, relay, browser diagnostics and resource identity
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-globalpass-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-globalpass-collector-poc` — `services/collector-globalpass/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: COLLECTOR_CONTAINER → GlobalPassCollectorContainer<br>COLLECTOR → GlobalPassCollector
- DO migration tags: v1: GlobalPassCollectorContainer<br>v2: GlobalPassCollector
- Containers: GlobalPassCollectorContainer (./Dockerfile, basic, max 2)<br>GlobalPassCollector (./Dockerfile, started by its Durable Object, kogane-globalpass-collector)
- Browser binding: BROWSER
- VPC networks: MESH → 6b0ccf30-68b2-494e-baa8-f4f9f3e46b33<br>CF_EGRESS → cf1:network
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELAY_PUBLIC_URL
- Required secrets (names only): —

### `services/collector-jal-mileage-bank`

- Disposition (JAL Mileage Bank mileage detail page, ADR 0151): `promote-service` → services/collector-jal-mileage-bank
- Required verification: Verify the first passkey sign-in from Browser Run and the registered dataset before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-jal-mileage-bank-collector` — `services/collector-jal-mileage-bank/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): —

### `services/collector-mizuho`

- Disposition (Mizuho direct collector integration, 2026-09-13): `promoted-to-service` → services/collector-mizuho
- Required verification: Daily 06:25 JST login and collection with the login from Recludat (ADR 0160); additional authentication stops without retry. Verify password login/cloud collection separately. Explicit-session trigger remains available.
- Execution status: DEPLOYMENT_ENABLED (plan recorded `DEPLOYMENT_PENDING_VERIFICATION`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-mizuho-collector` — `services/collector-mizuho/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION
- Required secrets (names only): —

### `services/collector-mobile-suica`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-mobile-suica
- Required verification: contract tests, live/secret/resource mapping confirmed
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-mobile-suica-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-mobile-suica-collector-poc` — `services/collector-mobile-suica/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION
- Required secrets (names only): —

### `services/collector-moneyforward`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-moneyforward
- Required verification: collector/importer/CORE mapping and resource identity kept
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-moneyforward-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-moneyforward-collector-poc` — `services/collector-moneyforward/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION
- Required secrets (names only): —

### `services/collector-mufg-card`

- Disposition (My Digital Connect card inquiry, ADR 0148): `promote-service` → services/collector-mufg-card
- Required verification: Verify the first Browser Run collection, challenge stop and registered datasets before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-mufg-card-collector` — `services/collector-mufg-card/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): —

### `services/collector-myjcb`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-myjcb
- Required verification: keep the Browser Run login and fetch boundary
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-myjcb-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-myjcb-collector-poc` — `services/collector-myjcb/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>MYJCB_CARD_SWITCH
- Required secrets (names only): —

### `services/collector-prestia-bank`

- Disposition (PRESTIA bank integration, ADR 0040): `promote-service` → services/collector-prestia-bank
- Required verification: Verify the portable HTTP client in the Worker runtime and first production collection before enabling its schedule; keep OTP human-required
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-prestia-bank-collector` — `services/collector-prestia-bank/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>PRESTIA_BANK_USER_AGENT<br>RELEASE_SHA
- Required secrets (names only): —

### `services/collector-recruit`

- Disposition (Recruit ID point pages, ADR 0142 and ADR 0146): `promote-service` → services/collector-recruit
- Required verification: Verify the first Browser Run collection of each connection, the challenge stop and registered datasets before enabling the schedules
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-recruit-collector` — `services/collector-recruit/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): —

### `services/collector-sbi-securities`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-sbi-securities
- Required verification: contract tests and resource identity; secret material is not moved
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-sbi-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-sbi-collector-poc` — `services/collector-sbi-securities/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION
- Required secrets (names only): —

### `services/collector-sbi-shinsei`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-sbi-shinsei
- Required verification: keep the container/relay/credential operation contract
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-sbi-shinsei-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-sbi-shinsei-collector-poc` — `services/collector-sbi-shinsei/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: COLLECTOR_CONTAINER → SbiShinseiCollectorContainer<br>COLLECTOR → SbiShinseiCollector
- DO migration tags: v1: SbiShinseiCollectorContainer<br>v2: SbiShinseiCollector
- Containers: SbiShinseiCollectorContainer (./Dockerfile, basic, max 2)<br>SbiShinseiCollector (./Dockerfile, started by its Durable Object, kogane-sbi-shinsei-collector)
- Browser binding: —
- VPC networks: MESH → 6b0ccf30-68b2-494e-baa8-f4f9f3e46b33
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELAY_PUBLIC_URL
- Required secrets (names only): —

### `services/collector-sbi-vc-trade`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-sbi-vc-trade
- Required verification: keep the client dependency and the resource identity
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-sbi-vc-session-poc; buckets=kogane-raw-evidence)

#### `kogane-sbi-vc-session-poc` — `services/collector-sbi-vc-trade/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: SESSION_STATE → SbiVcSessionState
- DO migration tags: v1: SbiVcSessionState
- Containers: —
- Browser binding: —
- VPC networks: TAMIA → 6b0ccf30-68b2-494e-baa8-f4f9f3e46b33
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION
- Required secrets (names only): —

### `services/collector-smart-ex`

- Disposition (Smart EX points, ADR 0153): `promote-service` → services/collector-smart-ex
- Required verification: Verify the first Browser Run sign-in, its single submit and the registered datasets before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-smart-ex-collector` — `services/collector-smart-ex/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): —

### `services/collector-smbc-direct`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-smbc-direct
- Required verification: keep the human-required boundary; never turn it into unattended re-authentication
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-smbc-direct-backfill-poc; buckets=kogane-raw-evidence)

#### `kogane-smbc-direct-backfill-poc` — `services/collector-smbc-direct/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/worker.ts
- D1: —
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: BACKFILL_SESSION → SmbcBackfillSession
- DO migration tags: v1: SmbcBackfillSession
- Containers: —
- Browser binding: —
- VPC networks: TAMIA → 6b0ccf30-68b2-494e-baa8-f4f9f3e46b33
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>DEFAULT_BACKFILL_FROM<br>SMBC_DIRECT_BASE_URL<br>SMBC_DIRECT_LOGIN_BASE_URL
- Required secrets (names only): —

### `services/collector-sony-bank`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-sony-bank
- Required verification: keep the sanitize/HTML/CSV contract and the resource identity
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-sony-bank-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-sony-bank-collector-poc` — `services/collector-sony-bank/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION
- Required secrets (names only): —

### `services/collector-st-george`

- Disposition (St.George automation integration, 2026-09-13): `promote-service` → services/collector-st-george
- Required verification: Keep authentication challenges human-required and collection read-only; validate Cloudflare or Tamia egress before enabling a schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-st-george-collector` — `services/collector-st-george/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: COLLECTOR_CONTAINER → StGeorgeCollectorContainer<br>SESSION_STATE → StGeorgeCollectionState<br>COLLECTOR → StGeorgeCollector
- DO migration tags: v1: StGeorgeCollectorContainer, StGeorgeCollectionState<br>v2: StGeorgeCollector
- Containers: StGeorgeCollectorContainer (./Dockerfile, basic, max 1)<br>StGeorgeCollector (./Dockerfile, started by its Durable Object, kogane-st-george-collector)
- Browser binding: —
- VPC networks: TAMIA → 6b0ccf30-68b2-494e-baa8-f4f9f3e46b33
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>EGRESS_MODE<br>RELAY_PUBLIC_URL
- Required secrets (names only): —

### `services/collector-sumishin-sbi-bank`

- Disposition (Sumishin SBI Net Bank deposit, ADR 0161): `promote-service` → services/collector-sumishin-sbi-bank
- Required verification: Verify the first passkey sign-in from Browser Run and the registered datasets before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-sumishin-sbi-bank-collector` — `services/collector-sumishin-sbi-bank/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): COOKIE_KEY

### `services/collector-vpass`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-vpass
- Required verification: keep the Worker name and the R2/cron/auth contract
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-vpass-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-vpass-collector-poc` — `services/collector-vpass/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): —
- Required secrets (names only): —

### `services/collector-vpoint`

- Disposition (poc_disposition.csv): `promote-service` → services/collector-vpoint
- Required verification: keep the DO class/tag/storage
- Execution status: EXECUTED_U04 (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-vpoint-collector-poc; buckets=kogane-raw-evidence)

#### `kogane-vpoint-collector-poc` — `services/collector-vpoint/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: VPOINT_SESSION → VPointSession
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: —
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>VPOINT_PAY_EMAIL_RECIPIENT
- Required secrets (names only): VPOINT_EMAIL_RECIPIENT<br>VPOINT_MEMBER_NUMBER

### `services/collector-wester-points`

- Disposition (WESTER Points inquiry, ADR 0145): `promote-service` → services/collector-wester-points
- Required verification: Verify the first Browser Run collection, challenge stop and registered dataset before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-wester-collector` — `services/collector-wester-points/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): —

### `services/collector-yodobashi`

- Disposition (Yodobashi Gold Point, ADR 0144): `promote-service` → services/collector-yodobashi
- Required verification: Verify the first Browser Run sign-in, its single submit and the stored balance before enabling the schedule
- Execution status: INTEGRATED_UNDEPLOYED (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(buckets=kogane-raw-evidence)

#### `kogane-yodobashi-collector` — `services/collector-yodobashi/wrangler.jsonc`

- Role: not-deployed; exists in the account: no
- Entry point: src/schedule-entrypoint.ts
- D1: SCHEDULE_DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: DATA → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: BROWSER
- VPC networks: —
- Service bindings: LOGIN → recludat-vault
- Identity tokens: IDENTITY → recludat-vault/kogane-login-v1
- Crons: —
- Assets: —
- Vars (names only): COLLECTOR_SCHEMA_VERSION<br>RELEASE_SHA
- Required secrets (names only): —

### `services/processor`

- Disposition (plan 07 §1 + decision D1): `rename-directory` → services/processor
- Required verification: git mv only; Worker name kogane-observation-pipeline and cron stay
- Execution status: EXECUTED_RENAME (plan recorded `NOT_VERIFIED`)
- Live resources: LIVE(workers=kogane-observation-pipeline; buckets=kogane-raw-evidence)

#### `kogane-observation-read-diagnostic` — `services/processor/wrangler.diagnostic.jsonc`

- Role: binding-only; exists in the account: no
- Entry point: —
- D1: DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60`
- R2: EVIDENCE → kogane-raw-evidence
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: —
- Crons: —
- Assets: —
- Vars (names only): —
- Required secrets (names only): —

#### `kogane-observation-pipeline` — `services/processor/wrangler.jsonc`

- Role: deployed; exists in the account: yes
- Entry point: src/schedule-entrypoint.ts
- D1: DB → kogane-raw-evidence `b335a887-250d-45c9-bd72-af83f35fdc60` (migrations_dir `../../packages/storage-d1/migrations/core`)<br>READ → kogane-read `320ebe31-a031-48a1-985f-0e6fabbd517a`
- R2: EVIDENCE → kogane-raw-evidence<br>DATA → kogane-raw-evidence
- KV: —
- Queues: consume kogane-collection-terminals (dlq kogane-collection-terminals-dlq)
- Durable Objects: SCHEDULE_ALARMS → ScheduleAlarm
- DO migration tags: alarm-v1: ScheduleAlarm
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: SCHEDULE_GLOBALPASS → kogane-globalpass-collector-poc<br>SCHEDULE_VPASS → kogane-vpass-collector-poc<br>SCHEDULE_MYJCB → kogane-myjcb-collector-poc<br>SCHEDULE_SBI_SECURITIES → kogane-sbi-collector-poc<br>SCHEDULE_SBI_SHINSEI → kogane-sbi-shinsei-collector-poc<br>SCHEDULE_SONY_BANK → kogane-sony-bank-collector-poc<br>SCHEDULE_SBI_VC_TRADE → kogane-sbi-vc-session-poc<br>SCHEDULE_MOBILE_SUICA → kogane-mobile-suica-collector-poc<br>SCHEDULE_MONEYFORWARD → kogane-moneyforward-collector-poc<br>SCHEDULE_VPOINT → kogane-vpoint-collector-poc<br>SCHEDULE_MIZUHO → kogane-mizuho-collector<br>SCHEDULE_ST_GEORGE → kogane-st-george-collector<br>SCHEDULE_PRESTIA_BANK → kogane-prestia-bank-collector<br>SCHEDULE_EPOS → kogane-epos-collector<br>SCHEDULE_JAL_MILEAGE_BANK → kogane-jal-mileage-bank-collector<br>SCHEDULE_RECRUIT → kogane-recruit-collector<br>SCHEDULE_WESTER_POINTS → kogane-wester-collector<br>SCHEDULE_YODOBASHI → kogane-yodobashi-collector<br>SCHEDULE_SUMISHIN_SBI_BANK → kogane-sumishin-sbi-bank-collector<br>SCHEDULE_SMART_EX → kogane-smart-ex-collector<br>SCHEDULE_MUFG_CARD → kogane-mufg-card-collector
- Crons: —
- Assets: —
- Vars (names only): BALANCE_PROJECTION_ENABLED<br>COLLECTION_ACCOUNT_ID<br>COLLECTION_DATA_BUCKET<br>COLLECTION_INGEST_CLIENT<br>OPS_DISPATCH_ENABLED<br>PURCHASE_RECOGNITION_ENABLED<br>RECONCILIATION_ENABLED<br>RELEASE_SHA<br>REPORTS_ENABLED<br>REWARD_CLAIMS_ENABLED<br>REWARD_READ_PROJECTION_ENABLED<br>SCHEDULES_ENABLED<br>SHARED_R2_INGEST_ENABLED
- Required secrets (names only): —

#### `kogane-observation-ops-local` — `services/processor/wrangler.ops.jsonc`

- Role: binding-only; exists in the account: no
- Entry point: —
- D1: —
- R2: —
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: OBSERVATIONS → kogane-observation-pipeline
- Crons: —
- Assets: —
- Vars (names only): —
- Required secrets (names only): —

#### `kogane-read-migrations` — `services/processor/wrangler.read-migrations.jsonc`

- Role: binding-only; exists in the account: no
- Entry point: —
- D1: READ → kogane-read `320ebe31-a031-48a1-985f-0e6fabbd517a` (migrations_dir `../../packages/storage-d1/migrations/read`)
- R2: —
- KV: —
- Queues: —
- Durable Objects: —
- DO migration tags: —
- Containers: —
- Browser binding: —
- VPC networks: —
- Service bindings: —
- Crons: —
- Assets: —
- Vars (names only): —
- Required secrets (names only): —
