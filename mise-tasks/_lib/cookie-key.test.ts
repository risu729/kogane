import { afterAll, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./repo-root";

const workflow = Bun.YAML.parse(
  readFileSync(join(REPO_ROOT, ".github/workflows/sumishin-sbi-bank-key.yml"), "utf8"),
) as {
  jobs: { create: { if: string; environment: string; steps: { run?: string; env?: object }[] } };
};
const { create } = workflow.jobs;
const step = create.steps.at(-1)!;
const scratch = mkdtempSync(join(tmpdir(), "cookie-key-"));
afterAll(() => rmSync(scratch, { recursive: true }));

// Takes the place of Wrangler: lists what `list` holds and keeps what it gets.
writeFileSync(
  join(scratch, "wrangler"),
  `#!/usr/bin/env bash
echo "$*" >> calls
if [[ $2 == list ]]; then cat list; exit "$(cat status)"; fi
cat > value
echo '[{"name":"OTHER"},{"name":"COOKIE_KEY"}]' > list
`,
);
chmodSync(join(scratch, "wrangler"), 0o755);

beforeEach(() => {
  for (const name of ["calls", "value"]) rmSync(join(scratch, name), { force: true });
});

function run(list: string, status = 0) {
  writeFileSync(join(scratch, "list"), list);
  writeFileSync(join(scratch, "status"), String(status));
  // As Actions runs `shell: bash`.
  const ran = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], {
    cwd: scratch,
    env: {
      PATH: `${scratch}:${process.env["PATH"]}`,
      WORKER: "synthetic-worker",
      NAME: "COOKIE_KEY",
      GITHUB_STEP_SUMMARY: join(scratch, "summary"),
    },
    encoding: "utf8",
  });
  return { status: ran.status, output: ran.stdout + ran.stderr };
}

test("the key is made once, given to the Worker and never printed", () => {
  const { status, output } = run('[{"name":"OTHER"}]');
  expect(status).toBe(0);
  const key = readFileSync(join(scratch, "value"), "utf8");
  expect(Buffer.from(key, "base64")).toHaveLength(32);
  expect(output + readFileSync(join(scratch, "calls"), "utf8")).not.toContain(key);
  expect(readFileSync(join(scratch, "calls"), "utf8").split("\n")).toEqual([
    "secret list --name synthetic-worker --format json",
    "secret put COOKIE_KEY --name synthetic-worker",
    "secret list --name synthetic-worker --format json",
    "",
  ]);
});

test.each([
  ["a Worker that has the key", '[{"name":"COOKIE_KEY"}]', 0],
  ["a refused list", "", 1],
  ["a refused list with an empty answer", "[]", 1],
  ["an answer that is no list", '{"errors":[]}', 0],
  ["no answer", "", 0],
])("%s changes nothing", (_, list, status) => {
  expect(run(list, status).status).not.toBe(0);
  expect(existsSync(join(scratch, "value"))).toBe(false);
});

test("only main can start it, and only its last step sees the token", () => {
  expect(create.if).toBe("${{ github.ref == 'refs/heads/main' }}");
  expect(create.environment).toBe("production");
  expect(
    create.steps.filter((entry) => JSON.stringify(entry).includes("CLOUDFLARE_API_TOKEN")),
  ).toEqual([step]);
});
