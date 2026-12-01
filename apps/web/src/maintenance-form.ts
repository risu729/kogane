import { TIME, validInstant } from "../../../packages/collection/src/schedule-model.ts";

/**
 * The maintenance editor's fields as typed. Dates and times of a dated window
 * and the verification instant are `datetime-local` values in Japan time
 * (`2026-10-06T01:00`).
 */
export interface MaintenanceDraft {
  id: string;
  /** A new rule: its id is chosen here and must not name a stored rule. */
  creating: boolean;
  source: string;
  kind: "once" | "weekly" | "monthly";
  from: string;
  to: string;
  weekdays: readonly number[];
  nth: number;
  offsetDays: number;
  start: string;
  end: string;
  url: string;
  verified: string;
}

/** The form's fields that can carry a problem, in the order the form shows them. */
const MAINTENANCE_FIELDS = [
  "id",
  "source",
  "from",
  "to",
  "weekdays",
  "nth",
  "offsetDays",
  "start",
  "end",
  "url",
  "verified",
] as const;
export type MaintenanceField = (typeof MAINTENANCE_FIELDS)[number];
type MaintenanceProblems = Partial<Record<MaintenanceField, string>>;

/** What the page knows that the Processor checks against (`validMaintenanceInput`). */
interface MaintenanceContext {
  /** The source's registered reference URL from the snapshot, `""` when it has none. */
  reference: string;
  /**
   * The ids of stored rules that hold another change: a create under one of
   * them is refused as `revision_conflict`. A rule holding exactly the draft's
   * change is left out: it is this create, stored by an attempt whose answer
   * was lost, and the page sends it to read the `409` back as saved.
   */
  taken: readonly string[];
  /** Now, in epoch milliseconds: a verification instant after it is refused. */
  now: number;
}

/** The Processor's `RULE_ID`. */
const RULE_ID = /^[a-z0-9-]{1,100}$/u;
const LOCAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/u;
const JST_MS = 9 * 3_600_000;
/** The Processor's bound on a reference URL's length. */
const MAX_URL = 1500;
/**
 * How far past the browser's now a verification time may be: the Processor
 * refuses one after its own clock, which the browser's may trail.
 */
const CLOCK_ALLOWANCE_MS = 5 * 60_000;

/**
 * A `datetime-local` value in Japan time as the instant the Processor stores
 * (`2026-10-05T16:00:00.000Z`), or null when it names no such instant: empty,
 * malformed, a calendar day that does not exist, or a year the instant format
 * cannot carry.
 */
export function japanInstant(local: string): string | null {
  if (!LOCAL.test(local)) return null;
  const ms = Date.parse(`${local}:00+09:00`);
  if (!Number.isFinite(ms)) return null;
  const instant = new Date(ms).toISOString();
  // A day that does not exist (02-30) would roll over into the next month.
  if (new Date(ms + JST_MS).toISOString().slice(0, 16) !== local) return null;
  return validInstant(instant) ? instant : null;
}

function urlProblem(text: string, reference: string): string | null {
  if (text.trim() === "") return "公式案内のURLを入力してください。";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "公式案内のURLを https:// から始まる形で入力してください。";
  }
  if (url.protocol !== "https:") return "公式案内のURLは https:// で始まるものだけ保存できます。";
  if (url.username || url.password) return "ユーザー名やパスワードを含むURLは保存できません。";
  if (text.length > MAX_URL) return "公式案内のURLは1500文字以内にしてください。";
  if (reference === "")
    return "この取得元には登録済みの公式案内がないため、停止時間を保存できません。";
  let host: string;
  try {
    host = new URL(reference).hostname;
  } catch {
    return "この取得元には登録済みの公式案内がないため、停止時間を保存できません。";
  }
  if (url.hostname !== host)
    return `この取得元の公式案内と同じホスト（${host}）のURLを入力してください。`;
  return null;
}

/**
 * The problems the Processor would refuse the draft for, one message per
 * field; empty when the draft may be sent. It restates the Processor's field
 * validation (`validMaintenanceInput` and `validMaintenance` in
 * services/processor/src/schedule-store.ts and the shared schedule model),
 * which checks everything again; the revision check is the server's alone.
 */
export function maintenanceProblems(
  draft: MaintenanceDraft,
  context: MaintenanceContext,
): MaintenanceProblems {
  const problems: MaintenanceProblems = {};
  if (!RULE_ID.test(draft.id))
    problems.id = "設定名は半角の英小文字・数字・ハイフンで、100文字以内で入力してください。";
  else if (draft.creating && context.taken.includes(draft.id))
    problems.id =
      "この設定名はすでに使われています。別の名前にするか、一覧の「変更」から編集してください。";
  if (draft.source === "") problems.source = "取得元を選んでください。";
  if (draft.kind === "once") {
    const from = japanInstant(draft.from),
      to = japanInstant(draft.to);
    if (from === null) problems.from = "開始の日時を入力してください。";
    if (to === null) problems.to = "終了の日時を入力してください。";
    else if (from !== null && to <= from) problems.to = "終了は開始より後の日時にしてください。";
  } else {
    if (draft.kind === "weekly" && draft.weekdays.length === 0)
      problems.weekdays = "開始曜日を1つ以上選んでください。";
    if (draft.kind === "monthly") {
      if (!Number.isInteger(draft.nth) || draft.nth < 1 || draft.nth > 5)
        problems.nth = "第何週は1から5までの整数で入力してください。";
      if (!Number.isInteger(draft.offsetDays) || draft.offsetDays < 0 || draft.offsetDays > 6)
        problems.offsetDays = "何日後かは0から6までの整数で入力してください。";
    }
    if (!TIME.test(draft.start)) problems.start = "開始時刻を入力してください。";
    if (!TIME.test(draft.end)) problems.end = "終了時刻を入力してください。";
    else if (draft.start === draft.end)
      problems.end = "終了時刻は開始時刻と別の時刻にしてください。";
  }
  const url = urlProblem(draft.url, context.reference);
  if (url !== null) problems.url = url;
  const verified = japanInstant(draft.verified);
  if (verified === null) problems.verified = "公式案内を確認した日時を入力してください。";
  else if (Date.parse(verified) > context.now + CLOCK_ALLOWANCE_MS)
    problems.verified = "公式案内を確認した日時に、これから先の日時は指定できません。";
  return problems;
}

/** The first field, in the form's order, that has a problem. */
export function firstProblem(problems: MaintenanceProblems): MaintenanceField | null {
  return MAINTENANCE_FIELDS.find((field) => problems[field] !== undefined) ?? null;
}
