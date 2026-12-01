// The reward capture's membership bound (docs/rewards.md §12). Every row is
// synthetic. A file of its own: membership claims are append-only, so a set
// past the bound would refuse every later capture in a shared database.
import { afterAll, expect } from "bun:test";
import type { Miniflare } from "miniflare";
import { captureRewardInput } from "../src/reward-read-projection.ts";
import { startPipeline } from "./harness.ts";
import { settledTest } from "./support/settle.ts";

let mf: Miniflare;
let env: Env;

// Started while the module loads, never in a hook (test/support/settle.ts).
({ mf, env } = await startPipeline());
const test = settledTest();

afterAll(async () => {
  await mf?.dispose();
});

/** Self-reported claims of tiers `from` to `to - 1`, each its own current row. */
async function storeTiers(from: number, to: number) {
  const statements = [];
  for (let index = from; index < to; index += 1)
    statements.push(
      env.DB.prepare(
        `INSERT INTO membership_state_claims(claim_digest,parse_run_id,program_id,holding_ref,
          tier,valid_json,source,evidence_refs_json,recorded_at)
         VALUES(?1,NULL,'program:v-point','program:v-point:member',?2,
           '{"kind":"unknown","reasonCode":"synthetic"}','self-reported','[]',
           '2026-09-08T00:00:00.000Z')`,
      ).bind(`synthetic-membership-${index}`, `tier:synthetic-${String(index).padStart(3, "0")}`),
    );
  await env.DB.batch(statements);
}

test("a membership set at its bound is captured, and one past it is refused, not cut", async () => {
  const now = () => "2026-09-11T00:00:00.000Z";
  await storeTiers(0, 200);
  const at = await captureRewardInput(env.DB as never, { now });
  expect(at.ok).toBe(true);
  if (!at.ok) throw new Error("the bounded membership set was not captured");
  expect(at.captured.input.content.membership).toHaveLength(200);
  expect(at.captured.input.content.manifest.membershipCount).toBe(200);

  // A second claim of a stored tier is not a new current row.
  await env.DB.prepare(
    `INSERT INTO membership_state_claims(claim_digest,parse_run_id,program_id,holding_ref,tier,
      valid_json,source,evidence_refs_json,recorded_at)
     VALUES('synthetic-membership-again',NULL,'program:v-point','program:v-point:member',
       'tier:synthetic-000','{"kind":"unknown","reasonCode":"synthetic"}','self-reported','[]',
       '2026-09-09T00:00:00.000Z')`,
  ).run();
  expect(await captureRewardInput(env.DB as never, { now })).toMatchObject({ ok: true });

  await storeTiers(200, 201);
  expect(await captureRewardInput(env.DB as never, { now })).toEqual({
    ok: false,
    status: "refused",
    code: "membership_set_too_large",
  });
});
