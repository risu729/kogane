-- ADR 0152: what the scheduled runs last said about data the provider offers
-- and Kogane does not collect. One row per check of a source, and per scope
-- when each run sees only one card or connection. The Processor writes it from
-- a terminal's usage check reports (packages/collection/src/usage-check.ts)
-- and the collection quality status view reads it.
--
-- `answer` is the newest answer. `conclusive_answer` is the newest one that is
-- not `unreadable`: a page that could not be read does not take back what an
-- earlier run saw. Both are ordered by the run's own completion, so a terminal
-- registered late or again never replaces a newer answer. The terminals keep
-- every answer; this is where the newest is found.
--
-- No name, number or amount: closed codes, instants and an opaque scope.
-- Additive only: no existing table, view, trigger or row is altered, and a
-- Worker build that predates this migration never names it.
CREATE TABLE usage_check_state (
  source_id TEXT NOT NULL REFERENCES sources(id),
  check_name TEXT NOT NULL
    CHECK(length(check_name) BETWEEN 1 AND 64 AND check_name NOT GLOB '*[^a-z0-9-]*'),
  -- '' for a check that covers the whole source.
  scope TEXT NOT NULL
    CHECK(length(scope) <= 100 AND scope NOT GLOB '*[^A-Za-z0-9._-]*'),
  answer TEXT NOT NULL CHECK(answer IN ('unused','in_use','unreadable')),
  answered_at TEXT NOT NULL,
  conclusive_answer TEXT CHECK(conclusive_answer IN ('unused','in_use')),
  conclusive_at TEXT,
  CHECK((conclusive_answer IS NULL) = (conclusive_at IS NULL)),
  PRIMARY KEY(source_id, check_name, scope)
) STRICT, WITHOUT ROWID;
