import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

// An image is built from its service folder alone, so each keeps a copy.
const copy = (service: string) =>
  readFileSync(
    path.join(import.meta.dir, "..", "services", service, "container/relay-access.mjs"),
    "utf8",
  );

test("the containers that move to a managed application admit the same relays", () => {
  expect(copy("collector-sbi-shinsei")).toBe(copy("collector-globalpass"));
});
