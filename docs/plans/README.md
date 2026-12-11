# Plans

Plans state proposed work, status and acceptance criteria. A merged plan file is
not approval of its remaining recommendations. Accepted design choices are
recorded separately in [ADRs](../adr/README.md); the current delivery sequence
and limits are in [roadmap](../roadmap.md) and
[current status](../current-status.md).

- [2026-09 next-milestone proposal](2026-09-next-milestone.md): proposed,
  partially superseded by later implementation; original migration reservations
  and PR state are historical.

- [2026-11 Phase 2: card usage → statement → bank debit](2026-11-phase2-card-flow.md):
  accepted by the owner on 2026-11-07 (03:58 UTC); units 2a–2g, each its own
  pull request, with the production baseline of 2026-11-06 and the owner's
  decisions of 2026-11-07. Done on 2026-11-08: the roadmap's Phase 2 done-when
  holds.

- [2026-11 Phase 3: coverage, collection requests and cross-source identity](2026-11-phase3-coverage-identity.md):
  accepted by the owner on 2026-11-08 (03:19 UTC); units 3a–3i, each its own
  pull request, with the production baseline of 2026-11-08 and the owner's
  decisions of that day. Done on 2026-11-09: the roadmap's Phase 3 done-when
  holds.

- [2026-11 collect what existing collectors' sites already offer](2026-11-existing-collector-gaps.md):
  accepted by the owner on 2026-11-09 (order at 20:21 UTC); P0 → P3, one issue
  and pull request per item, before any new collector.

- [2026-11 everyday questions over MCP, in one or two calls](2026-11-mcp-everyday-questions.md):
  proposed on 2026-11-19 for #1414; an audit of 22 everyday questions against
  the published tools, which gaps the in-flight units A–F close, and the
  remaining gaps ranked. Gaps G1 (per-card spending, ADR 0125), G2 (compact
  purchase lines, its amendment), G3 (without an event-date filter), G4, G5, G6
  and G9 are merged; G7 and G8 remain proposals.

- [2026-11 one paging contract and consistent arguments across the MCP tools](2026-11-mcp-consistency.md):
  proposed on 2026-11-20 at the owner's request; an inventory of how every
  published tool pages, refuses and names its arguments, with file and line
  references, and the slices of [ADR 0128](../adr/0128-one-paging-contract.md).
  Slice S1 is implemented with the plan; S6 and the part of S7 that needs no
  decision are implemented on a branch stacked on it, and S7's
  `financial-error-v1` refusals wait for the owner's decision.

- [2026-12 which manual decision lanes a recorded rule could take over](2026-12-manual-decision-lanes.md):
  proposed on 2026-12-01, decided on 2026-12-04; a survey of the proposal-only
  lanes outside card settlement, why none has a provider-stated basis for a new
  rule today, and what evidence would allow one. §4: no rule actor for owner
  defaults now (applied per authorized scope when ADR 0034's lane is designed);
  no new observation for pending-to-posted links or transfer destinations.

- [2026-10 PRESTIA bank Worker integration](2026-10-prestia-bank-worker.md):
  implemented collector/parser integration, merged in #437; deployment and first
  production verification pending. The seeded schedule remains disabled.

- [2026-10 AI as a delegated operation path, with a common audit log](2026-10-ai-operation-path.md):
  in progress. Slices S1, S2, S3 (declarations and execution) and S4 are
  merged; #660 also carries parts of S5 (instrument history and audit reads) and
  S6 (command, job, maintenance and operations tools; not survey acceptance). S7
  (#925) and S8 (#923, #926) are merged; survey acceptance and a first
  delegation remain open. Decisions in ADR 0063 and ADR 0064 (accepted); each
  slice is its own pull request.

- [2026-10 publish the integrated MCP execution and maintenance path](2026-10-mcp-maintenance-followups.md):
  integration merged in #660; survey acceptance and real-client write
  activation remain open.

- [2026-10 synthetic remote D1 conformance](2026-10-d1-conformance.md): the
  fixed CORE 0071 remote run is recorded; the later integration has no remote
  evidence.

- [2026-10 instrument resolution after anchor pinning](2026-10-instrument-resolution-remaining.md):
  proposed implementation/test plan; its pure selector and temporal journal
  slices are merged (#637, #652), no temporal command or route is enabled.

- [2026-10 collector refusal and persistence diagnostics](2026-10-collector-refusal-diagnostics.md):
  implemented, merged in #655.

- [2026-10 typed Container image identity verification](2026-10-container-image-identity.md):
  implemented, merged in #658.

- [2026-10 collector admin bearer retirement](2026-10-collector-admin-retirement.md):
  done in code; the first slice (13 of 15 registrations) merged in #665 and the
  last two on 2026-11-08. Removing the two remaining secret registrations from
  the deployed Workers is the only open step.

- [2026-10 SBI Shinsei first history acquisition slice](2026-10-sbi-shinsei-history-first-slice.md):
  in progress; offline validation and evidence adapters merged, acquisition
  not enabled.

- [2026-10 collection quality completion and scoped acceptance](2026-10-collection-quality-completion.md):
  implemented, merged in #968; production acceptance pending.

- [2026-12 detailed step logs in every collector](2026-12-collector-trace-logs.md):
  done; every collector writes `collector-trace` lines (ADR 0135), checked in
  production 2026-12-11.
