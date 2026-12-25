# Kogane

Kogane collects financial records from banks, cards, brokers, exchanges and
reward programs, preserves their original evidence, and builds financial views
whose source and interpretation can be traced. Saved evidence can be parsed and
interpreted again under versioned rules without rewriting the original.

- [Documentation index](docs/README.md)
- [Current implementation and limits](docs/current-status.md)
- [Roadmap](docs/roadmap.md)
- [Design](docs/design.md)
- [Architecture decision records](docs/adr/README.md)
- [Agent instructions](AGENTS.md)

## What works today

- **Evidence and observations:** shared raw storage, sealed collection history,
  versioned parsing, adoption and replay. The protected Japanese UI displays
  transactions, balances, positions, reported state and their evidence.
- **Card review:** Vpass/MyJCB single-payment purchase/refund recognition,
  pending-to-posted review, and statement/debit matching with SMBC and SBI
  Shinsei adapters. Decisions retain their history and do not create a second
  expense.
- **Scheduling:** fourteen Processor-owned alarm jobs cover twelve daily
  collectors, SBI VC session keepalive and the Processor tick. The management
  screen connects schedule/maintenance revisions to execution history.
- **Rewards and calculations:** typed reward buckets, observed expiry, READ
  projections, valuation components and fixed report artifacts exist. Useful
  forecasts and simulations still need verified rules and complete inputs.

Collection, parsing and adoption are separate outcomes. A saved capture or an
empty view does not prove complete source coverage. Vpass collector statement
pages remain withheld from parsing pending card-identity continuity. Full
transaction matching, reconstructed state, portfolio valuation, lots, cost
basis and P&L are incomplete. Kogane does not calculate tax.

The operator HTTP API can edit schedules and maintenance. Research is not
automatically refreshed. MCP query/explanation/proposal tools,
maintenance-window, instrument-history and audit reads, and delegated operations
exist; no table grants them: every MCP client the MCP Access application admits
reads the whole store and plans, decides, requests operations and revises job
and maintenance settings as itself, never as the operator
([ADR 0084](docs/adr/0084-mcp-operator-authority-without-delegation.md)).
Accepted collection and session-refresh requests run through the alarm's private
named collector RPC ([ADR 0048](docs/adr/0048-operation-collector-dispatch.md)),
but no connection is enabled for that dispatch.

Card usage → statement → bank debit, with an explainable trail and no double
expense, works for the representative cases (done 2026-11-08). Phase 3's
done-when (coverage, collection requests and telling resolved from unresolved
accounts and instruments) held on 2026-11-09; no account is resolved across
sources yet. The next milestone is **non-card events and dated state**.
Valuation and lots/P&L follow; rewards can progress in parallel. See
[current status](docs/current-status.md) for the bounded implementation
assessment and [roadmap](docs/roadmap.md) for the delivery order and acceptance
criteria.

## Repository map

| Path                        | Role                                                                  |
| --------------------------- | --------------------------------------------------------------------- |
| `services/collector-*`      | Per-source acquisition Workers and their runtime adapters             |
| `services/processor`        | Alarm coordination, registration, parsing and derived jobs            |
| `services/app` + `apps/web` | Protected APIs and the Japanese management/evidence UI                |
| `packages/`                 | Shared domain, collection, parsing, application and storage contracts |
| `infra/`                    | Generated resource/schema ledgers and release ordering                |
| `docs/`                     | Maintained references, decisions, plans and dated evidence            |

## Getting started

One Bun workspace, one lockfile, and mise as the only task runner. There are no
`package.json` scripts; every entry point is a mise task.

```sh
mise trust
mise install              # pinned tools (bun, node, hk, oxlint, ...)
mise run install          # frozen Bun install for every workspace
mise exec -- hk check --all --no-fail-fast # complete validation graph
mise run //services/app:ci # one workspace's checks
mise run fix              # explicitly apply lint/format fixes
mise tasks ls --all        # discover the monorepo tasks
```

See [Development checks and CI](docs/ci.md) for the task naming convention, how
CI uses the same `hk check` entry point, and what to do when adding a workspace.

## Collectors

Each source implementation lives under `services/collector-<source>`. Twelve
have daily automatic jobs; SMBC Direct and V Point Pay automatic login remain
unsupported, and the PRESTIA bank, Smart EX, EPOS, WESTER Points, Yodobashi, two
Recruit ID, JAL Mileage Bank, Sumishin SBI Net Bank and My Digital Connect jobs
are seeded disabled. Their presence below does not claim unattended collection.
The runtime each of them needs, and why, is in the
[collector runtime inventory](docs/collector-runtime-profiles.md).

- [SMCC Vpass](services/collector-vpass/README.md)
- [SBI証券](services/collector-sbi-securities/README.md)
- [SBI新生銀行](services/collector-sbi-shinsei/README.md)
- [SBI VC TRADE](services/collector-sbi-vc-trade/README.md)
  (and its [local read-only client](packages/sbi-vc-trade-client/README.md))
- [Sony銀行](services/collector-sony-bank/README.md)
- [みずほ銀行](services/collector-mizuho/README.md)
- [St.George](services/collector-st-george/README.md)
- [三井住友銀行 SMBCダイレクト](services/collector-smbc-direct/README.md)
- [EPOS Net](services/collector-epos/README.md) (card, points and Visa prepaid)
- [JAL Mileage Bank](services/collector-jal-mileage-bank/README.md)
- [Recruit ID](services/collector-recruit/README.md) (Recruit points and Ponta)
- [WESTER Points](services/collector-wester-points/README.md)
- [Yodobashi Gold Point](services/collector-yodobashi/README.md)
- [Smart EX](services/collector-smart-ex/README.md) (EX points)
- [ドコモSMTBネット銀行](services/collector-sumishin-sbi-bank/README.md)
  (formerly 住信SBIネット銀行)
- [My Digital Connect](services/collector-mufg-card/README.md) (MUFG card)
- [PRESTIA GLOBAL PASS](services/collector-globalpass/README.md)
- [PRESTIA bank](services/collector-prestia-bank/README.md) (see
  [ADR 0042](docs/adr/0042-prestia-bank-worker.md))
- [MyJCB](services/collector-myjcb/README.md)
- [Mobile Suica](services/collector-mobile-suica/README.md)
- [Money Forward](services/collector-moneyforward/README.md)
- [Vポイント](services/collector-vpoint/README.md)

## Open experiments

Each one carries an `EXPERIMENT.md` with its owner, expiry and stop condition.
Deployed code never imports them.

- [Mizuho direct collection](experiments/mizuho-direct/EXPERIMENT.md)
- [Local observation pipeline](experiments/observation-pipeline-local/EXPERIMENT.md)

`experiments/d1-conformance` ([plan](docs/plans/2026-10-d1-conformance.md))
and `experiments/st-george-automation` (its README) carry no `EXPERIMENT.md`.

## Finished experiments

Their code is no longer on `main`; the result, the commit that carried it and
how to read it back are in [`docs/research/`](docs/research/).

- [SBI証券 Bitwarden CLI passkey overlay](docs/research/sbi-securities.md)
- [OCI/WSL Vpass browser comparison](docs/research/oci-browser.md)
- [Cloudflare Browser Run probe](docs/research/cloudflare-browser-run.md)
- [Cloudflare runtime and egress probe](docs/research/cloudflare-runtime.md)
- [TAMIA raw TCP bridge](docs/research/tamia-tcp-bridge.md)
- [Camoufox Windows/macOS fingerprint controls](docs/research/camoufox.md)
- [Kameleo Windows Chrome container control](docs/research/kameleo.md)
