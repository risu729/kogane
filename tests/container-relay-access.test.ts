import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// An image is built from its service folder alone, so each keeps a copy.
const copy = (service: string) =>
  readFileSync(
    path.join(import.meta.dir, "..", "services", service, "container/relay-access.mjs"),
    "utf8",
  );

// GLOBAL PASS has the shorter copy, without the public relay: the other two
// take it over when their earlier containers go (ADR 0043, clean up).
test("the containers that still have a public relay admit the same relays", () => {
  expect(copy("collector-sbi-shinsei")).toBe(copy("collector-st-george"));
});
