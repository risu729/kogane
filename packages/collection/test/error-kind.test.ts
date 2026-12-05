import { expect, test } from "bun:test";
import { errorKind } from "../src/error-kind";

test("D1's documented overload errors are overloaded, its other errors keep their class", () => {
  for (const message of [
    "D1_ERROR: D1 DB is overloaded. Requests queued for too long.",
    "D1 DB is overloaded. Too many requests queued.",
    "D1 DB is overloaded. Too many resources consumed within a 10 second window.",
    "Durable Object is overloaded.",
  ])
    expect(errorKind(new Error(message))).toBe("overloaded");
  expect(errorKind(new Error("D1_ERROR: Network connection lost."))).toBe("network_lost");
  expect(errorKind(new Error("D1 DB reset because its code was updated."))).toBe("object_reset");
  expect(
    errorKind(
      new Error("D1 DB storage operation exceeded timeout which caused object to be reset."),
    ),
  ).toBe("timeout");
  expect(errorKind(new Error("D1 DB exceeded its CPU time limit and was reset."))).toBe(
    "limit_exceeded",
  );
  expect(errorKind(new Error("D1_ERROR: no such table: synthetic"))).toBe("d1");
  expect(errorKind(new TypeError("synthetic is not a function"))).toBe("other");
  expect(errorKind("text")).toBe("other");
  expect(
    errorKind(
      Object.defineProperty(new Error(), "message", {
        get() {
          throw new Error("unreadable");
        },
      }),
    ),
  ).toBe("other");
});
