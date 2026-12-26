import { describe, expect, test } from "bun:test";
import { decryptJson, encryptJson } from "../src/crypto";

const encryptionKey = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

describe("session encryption", () => {
  test("round-trips structured state without plaintext in the envelope", async () => {
    const value = { cookie: "sensitive", nested: { count: 3 } };
    const encrypted = await encryptJson(value, encryptionKey);
    expect(JSON.stringify(encrypted)).not.toContain("sensitive");
    expect(await decryptJson<typeof value>(encrypted, encryptionKey)).toEqual(value);
  });
});
