// Run beside bun-timeout-kill.ts by test/bun-timeout-kill.test.ts, so that a
// parallel run has two files and hands them to workers.
import { test } from "bun:test";

test("passes", () => {});
