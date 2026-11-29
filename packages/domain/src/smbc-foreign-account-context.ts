// The foreign ordinary account a successful authenticated SMBC request
// selected: the top page's `TPALTOPaccountGaikaFutsuDetail` link supplies the
// branch and account selectors the detail POST sends. Like ADR 0034's yen
// context this is request provenance, never a provider ownership claim.
import { hasExactKeys, isRecord } from "./guards.ts";

export interface SmbcForeignAccountContext {
  basis: "authenticated-request-v1";
  accountType: "foreign-ordinary";
  branchCode: string;
  accountNumber: string;
}

// The digit runs the collector's selection pattern admits. No real selector
// value has been recorded, so the values are kept exactly as selected: never
// padded, trimmed or recut to the yen context's three and seven digits.
const BRANCH = /^[0-9]{1,8}$/u;
const ACCOUNT = /^[0-9]{1,16}$/u;

export function validSmbcForeignAccountContext(value: unknown): value is SmbcForeignAccountContext {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["basis", "accountType", "branchCode", "accountNumber"]) &&
    value.basis === "authenticated-request-v1" &&
    value.accountType === "foreign-ordinary" &&
    typeof value.branchCode === "string" &&
    BRANCH.test(value.branchCode) &&
    typeof value.accountNumber === "string" &&
    ACCOUNT.test(value.accountNumber)
  );
}

/** `null` when a selector is outside the admitted digit runs. */
export function smbcForeignAccountContext(
  branch: string,
  account: string,
): SmbcForeignAccountContext | null {
  if (!BRANCH.test(branch) || !ACCOUNT.test(account)) return null;
  return {
    basis: "authenticated-request-v1",
    accountType: "foreign-ordinary",
    branchCode: branch,
    accountNumber: account,
  };
}
