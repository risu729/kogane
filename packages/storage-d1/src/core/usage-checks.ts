// The newest answer of each usage check (migration 0164, ADR 0152).
import { run, type D1Like } from "../d1.ts";

export interface UsageCheckAnswerInput {
  check: string;
  /** `""` for a check that covers the whole source. */
  scope: string;
  result: "unused" | "in_use" | "unreadable";
}

/**
 * Records what one run answered, `answeredAt` being that run's completion as a
 * `toISOString` instant. An answer older than the one held changes nothing, so
 * runs may be recorded in any order and more than once.
 */
export async function recordUsageCheckAnswers(
  db: D1Like,
  sourceId: string,
  answeredAt: string,
  answers: readonly UsageCheckAnswerInput[],
): Promise<void> {
  await run(
    db,
    `INSERT INTO usage_check_state
       (source_id, check_name, scope, answer, answered_at, conclusive_answer, conclusive_at)
     SELECT ?1, item.value ->> 'check', item.value ->> 'scope', item.value ->> 'result', ?2,
            nullif(item.value ->> 'result', 'unreadable'),
            CASE WHEN item.value ->> 'result' <> 'unreadable' THEN ?2 END
       FROM json_each(?3) item
      WHERE true
     ON CONFLICT(source_id, check_name, scope) DO UPDATE SET
       answer = CASE WHEN excluded.answered_at > answered_at
                     THEN excluded.answer ELSE answer END,
       answered_at = max(excluded.answered_at, answered_at),
       conclusive_answer = CASE WHEN excluded.conclusive_at > coalesce(conclusive_at, '')
                                THEN excluded.conclusive_answer ELSE conclusive_answer END,
       conclusive_at = CASE WHEN excluded.conclusive_at > coalesce(conclusive_at, '')
                            THEN excluded.conclusive_at ELSE conclusive_at END
      WHERE excluded.answered_at > answered_at
         OR excluded.conclusive_at > coalesce(conclusive_at, '')`,
    [sourceId, answeredAt, JSON.stringify(answers)],
  );
}
