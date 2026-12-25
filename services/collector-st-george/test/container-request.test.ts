import { describe, expect, test } from "bun:test";
import { requestCollection } from "../src/container-request";
import { snapshot } from "./fixture";

const accountKey = snapshot().accounts[0]!.accountKey;
const archive = {
  stored: [`${accountKey}/2025-06-30`],
  fileless: [],
  walked: { [accountKey]: "2025-01-25" },
};
const success = (extra = {}) =>
  Response.json({ status: "success", snapshot: snapshot(), termDeposit: "unused", ...extra });
const ask = async (...answers: Response[]) => {
  const sent: object[] = [];
  const output = await requestCollection(
    async (body) => {
      sent.push(body);
      return answers.shift()!;
    },
    { egress: "direct" },
    archive,
    (read) => read(),
  );
  return { sent, output };
};

describe("the request to the container", () => {
  test("says what is stored, and takes the files of a full run", async () => {
    const pdf = btoa("%PDF-".padEnd(2 * 1024 * 1024));
    const files = ["2026-06-30", "2024-06-30", "2023-06-30"].map((date) => ({
      accountKey,
      date,
      pdf,
    }));
    const { sent, output } = await ask(
      success({ statements: { files, result: "unused", fileless: [], walked: {} } }),
    );
    expect(sent).toEqual([{ egress: "direct", archive }]);
    expect(output.status === "success" && output.statements!.files).toHaveLength(3);
  });

  test("a container of the release before is asked again without the archive, once", async () => {
    const refused = () =>
      Response.json({ status: "failed", reason: "invalid-request" }, { status: 400 });
    const { sent, output } = await ask(refused(), success());
    expect(sent).toEqual([{ egress: "direct", archive }, { egress: "direct" }]);
    expect(output).toMatchObject({ status: "success", statements: { result: "unreadable" } });
    expect((await ask(refused(), refused())).output).toEqual({
      status: "failed",
      reason: "invalid-request",
    });
  });

  test("no other failure is asked for again, as it may have signed in", async () => {
    const { sent, output } = await ask(
      Response.json({ status: "failed", reason: "login-rejected" }, { status: 503 }),
    );
    expect(sent).toHaveLength(1);
    expect(output).toMatchObject({ status: "failed", reason: "login-rejected" });
  });

  test("an answer over the limit is refused", async () => {
    await expect(ask(new Response("x".repeat(11 * 1024 * 1024)))).rejects.toThrow(
      "invalid-snapshot",
    );
  });
});
