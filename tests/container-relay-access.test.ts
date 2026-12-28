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
  for (const service of ["collector-sbi-shinsei", "collector-st-george"])
    expect(copy(service)).toBe(copy("collector-globalpass"));
});
