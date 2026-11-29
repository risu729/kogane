import { expect, test } from "bun:test";
import { validSmbcAccountContext } from "../src/smbc-account-context.ts";
import {
  smbcForeignAccountContext,
  validSmbcForeignAccountContext,
} from "../src/smbc-foreign-account-context.ts";

test("the foreign selection keeps its digits exactly as selected", () => {
  const context = smbcForeignAccountContext("0123", "001234");
  expect(context).toEqual({
    basis: "authenticated-request-v1",
    accountType: "foreign-ordinary",
    branchCode: "0123",
    accountNumber: "001234",
  });
  expect(validSmbcForeignAccountContext(context)).toBe(true);
  // Never recut to the yen context's shape, and never mistaken for it.
  expect(smbcForeignAccountContext("123", "1")?.branchCode).toBe("123");
  expect(validSmbcAccountContext(context)).toBe(false);
  for (const [branch, account] of [
    ["", "001234"],
    ["123456789", "001234"],
    ["0123", ""],
    ["0123", "12345678901234567"],
    ["0123", "１２３４"],
    [" 0123", "001234"],
  ])
    expect(smbcForeignAccountContext(branch!, account!)).toBeNull();
  for (const changed of [
    { password: "synthetic" },
    { basis: "provider-confirmed" },
    { accountType: "ordinary" },
    { accountNumber: 1234 },
  ])
    expect(validSmbcForeignAccountContext({ ...context, ...changed })).toBe(false);
});
