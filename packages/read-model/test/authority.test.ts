// The source authority policy names sources by CORE `sources.id`. There is no
// closed list of those ids in code: the CORE migrations seed them, so the
// canonical set is what a database migrated from scratch holds. An id the
// policy names that CORE does not know would rank a real source `unreviewed`
// without any error, which is how MoneyForward did under v1 (ADR 0015).
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { COLLECTOR_SOURCE_IDS } from "../../application/src/collection/descriptors.ts";
import {
  CORE_MIGRATIONS_URL,
  migrationFiles,
  migrationSql,
} from "../../storage-d1/src/migrations.ts";
import {
  AUTHORITY_POLICY,
  AUTHORITY_POLICY_RELEASE,
  AUTHORITY_RANKS,
  authorityRank,
} from "../src/authority";

/** Every CORE source id, as the migrations leave the `sources` table. */
function coreSourceIds(): Set<string> {
  const db = new Database(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    for (const file of migrationFiles(CORE_MIGRATIONS_URL))
      db.exec(migrationSql(CORE_MIGRATIONS_URL, file));
    return new Set(
      db
        .query<{ id: string }, []>("SELECT id FROM sources")
        .all()
        .map((r) => r.id),
    );
  } finally {
    db.close();
  }
}

describe("source authority policy", () => {
  test("PRESTIA bank is a direct witness, not an inferred alias of GLOBAL PASS", () => {
    expect(authorityRank("prestia")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("prestia-bank")).toBe(AUTHORITY_RANKS.unreviewed);
  });
  const core = coreSourceIds();

  test("every source the policy ranks is a CORE source id", () => {
    expect(core.size).toBeGreaterThan(0);
    const ids = AUTHORITY_POLICY.map(({ sourceId }) => sourceId);
    expect(ids.filter((id) => !core.has(id))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("every CORE source a collector registers under has a reviewed rank", () => {
    // A card-use notice is no balance, position or valuation, so there is
    // nothing its source could witness (ADR 0159).
    const collected = [...new Set(Object.values(COLLECTOR_SOURCE_IDS))]
      .filter((id) => core.has(id) && id !== "card-use-notice")
      .sort();
    expect(collected.length).toBeGreaterThan(0);
    expect(collected.filter((id) => authorityRank(id) === AUTHORITY_RANKS.unreviewed)).toEqual([]);
  });

  test("the authority policy keeps direct witnesses separate from the aggregator", () => {
    expect(AUTHORITY_POLICY_RELEASE).toBe("source-authority-v15");
    expect(authorityRank("jal")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("mercari-family")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("mufg-card")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("moppy")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("ponta")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("wester")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("yodobashi")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("smart-ex")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("sumishin-sbi-bank")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("d-point")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("recruit-point")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("epos")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("moneyforward-me")).toBe(AUTHORITY_RANKS.aggregator);
    expect(authorityRank("mizuho-bank")).toBe(AUTHORITY_RANKS.direct);
    expect(authorityRank("st-george")).toBe(AUTHORITY_RANKS.direct);
    // The v1 spelling is not a CORE id, so it is unreviewed like any unknown.
    expect(authorityRank("moneyforward")).toBe(AUTHORITY_RANKS.unreviewed);
  });
});
