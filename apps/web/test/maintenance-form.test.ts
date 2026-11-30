import { describe, expect, test } from "bun:test";
import {
  firstProblem,
  japanInstant,
  maintenanceProblems,
  type MaintenanceDraft,
} from "../src/maintenance-form.ts";
import { validInstant, validMaintenance } from "../../../packages/collection/src/schedule-model.ts";

const NOW = Date.parse("2026-10-05T00:00:00.000Z");
const CONTEXT = {
  reference: "https://example.test/maintenance",
  taken: ["sony-weekly"],
  now: NOW,
};
const ONCE: MaintenanceDraft = {
  id: "synthetic-outage",
  creating: true,
  source: "sony-bank",
  kind: "once",
  from: "2026-10-06T01:00",
  to: "2026-10-06T05:00",
  weekdays: [0],
  nth: 3,
  offsetDays: 0,
  start: "00:00",
  end: "05:00",
  url: "https://example.test/maintenance",
  verified: "2026-10-04T23:00",
};
const problems = (change: Partial<MaintenanceDraft>, context = CONTEXT) =>
  maintenanceProblems({ ...ONCE, ...change }, context);

describe("japanInstant", () => {
  test("reads a datetime-local value as Japan time, in the Processor's instant form", () => {
    expect(japanInstant("2026-10-06T01:00")).toBe("2026-10-05T16:00:00.000Z");
    expect(validInstant(japanInstant("2026-10-06T01:00")!)).toBe(true);
  });
  test("names no instant for an empty, malformed or nonexistent value", () => {
    for (const value of ["", "2026-10-06", "2026-10-06T1:00", "2026-02-30T00:00", "x"])
      expect(japanInstant(value)).toBeNull();
  });
});

describe("maintenanceProblems", () => {
  test("a draft the Processor stores has no problem", () => {
    expect(problems({})).toEqual({});
    expect(problems({ kind: "weekly", weekdays: [0, 6] })).toEqual({});
    expect(
      problems({ kind: "monthly", nth: 5, offsetDays: 6, start: "23:00", end: "01:00" }),
    ).toEqual({});
  });
  test("a rule id outside the Processor's RULE_ID, or one a stored rule has, is refused", () => {
    expect(Object.keys(problems({ id: "" }))).toEqual(["id"]);
    expect(Object.keys(problems({ id: "Synthetic" }))).toEqual(["id"]);
    expect(Object.keys(problems({ id: "a".repeat(101) }))).toEqual(["id"]);
    expect(problems({ id: "sony-weekly" }).id).toContain("すでに使われています");
    // An existing rule keeps its own id.
    expect(problems({ id: "sony-weekly", creating: false })).toEqual({});
  });
  test("a dated window must end after it starts", () => {
    expect(problems({ to: "2026-10-06T01:00" })).toEqual({
      to: "終了は開始より後の日時にしてください。",
    });
    expect(problems({ to: "2026-10-05T23:00" }).to).toBe("終了は開始より後の日時にしてください。");
    expect(problems({ from: "", to: "" })).toEqual({
      from: "開始の日時を入力してください。",
      to: "終了の日時を入力してください。",
    });
  });
  test("a recurring window needs a weekday, distinct times and a week and offset in range", () => {
    expect(problems({ kind: "weekly", weekdays: [] })).toEqual({
      weekdays: "開始曜日を1つ以上選んでください。",
    });
    expect(problems({ kind: "weekly", start: "01:00", end: "01:00" })).toEqual({
      end: "終了時刻は開始時刻と別の時刻にしてください。",
    });
    expect(Object.keys(problems({ kind: "weekly", start: "", end: "24:00" })).sort()).toEqual([
      "end",
      "start",
    ]);
    expect(Object.keys(problems({ kind: "monthly", nth: 0, offsetDays: 7 })).sort()).toEqual([
      "nth",
      "offsetDays",
    ]);
    expect(Object.keys(problems({ kind: "monthly", nth: 2.5, offsetDays: -1 })).sort()).toEqual([
      "nth",
      "offsetDays",
    ]);
  });
  test("the reference must be https without credentials on the source's registered host", () => {
    expect(problems({ url: "" }).url).toBe("公式案内のURLを入力してください。");
    expect(problems({ url: "example.test/maintenance" }).url).toContain("https://");
    expect(problems({ url: "http://example.test/maintenance" }).url).toContain("https://");
    expect(problems({ url: "https://user:pass@example.test/" }).url).toContain("パスワード");
    expect(problems({ url: `https://example.test/${"a".repeat(1500)}` }).url).toContain("1500");
    expect(problems({ url: "https://other.test/maintenance" }).url).toBe(
      "この取得元の公式案内と同じホスト（example.test）のURLを入力してください。",
    );
    expect(problems({}, { ...CONTEXT, reference: "" }).url).toContain("登録済みの公式案内がない");
  });
  test("the verification instant must be given and not after now", () => {
    expect(problems({ verified: "" })).toEqual({
      verified: "公式案内を確認した日時を入力してください。",
    });
    // Five minutes past the browser's now are allowed for its clock trailing the server's.
    expect(problems({ verified: "2026-10-05T09:06" })).toEqual({
      verified: "公式案内を確認した日時に、これから先の日時は指定できません。",
    });
    expect(problems({ verified: "2026-10-05T09:05" })).toEqual({});
  });
  test("the first problem follows the form's order", () => {
    expect(firstProblem(problems({ verified: "", id: "", to: "" }))).toBe("id");
    expect(firstProblem(problems({ url: "", to: "" }))).toBe("to");
    expect(firstProblem({})).toBeNull();
  });
  test("every pattern a draft without problems makes passes the Processor's validMaintenance", () => {
    for (const draft of [
      ONCE,
      { ...ONCE, kind: "weekly" as const, weekdays: [1, 3], start: "22:00", end: "02:00" },
      { ...ONCE, kind: "monthly" as const, nth: 1, offsetDays: 2 },
    ]) {
      expect(maintenanceProblems(draft, CONTEXT)).toEqual({});
      const pattern =
        draft.kind === "once"
          ? { kind: "once", from: japanInstant(draft.from), to: japanInstant(draft.to) }
          : draft.kind === "weekly"
            ? { kind: "weekly", weekdays: draft.weekdays, start: draft.start, end: draft.end }
            : {
                kind: "monthly",
                weekday: 6,
                nth: draft.nth,
                offsetDays: draft.offsetDays,
                start: draft.start,
                end: draft.end,
              };
      expect(validMaintenance(pattern)).toBe(true);
    }
  });
});
