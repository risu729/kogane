import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

const copy = (service: string) =>
  readFileSync(
    path.join(import.meta.dir, "..", "services", service, "container/single-submit.mjs"),
    "utf8",
  );

test("the containers that submit a login form hold the same guard", () => {
  expect(copy("collector-globalpass")).toBe(copy("collector-st-george"));
});
