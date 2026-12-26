import type { SbiShinseiCredential } from "./types";

/** The saved login as the container takes it. The username is the branch and the account number. */
export function loginCredentialJson(login: { username: string; password: string }): string {
  return JSON.stringify({
    branchNumber: login.username.slice(0, 3),
    accountNumber: login.username.slice(3),
    powerDirectPassword: login.password,
  });
}

export function parseCredential(value: string): SbiShinseiCredential {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("SBI Shinsei credential is not valid JSON");
  }
  if (
    !isRecord(parsed) ||
    !hasExactKeys(parsed, ["branchNumber", "accountNumber", "powerDirectPassword"])
  ) {
    throw new Error("SBI Shinsei credential has an invalid shape");
  }
  if (
    typeof parsed.branchNumber !== "string" ||
    !/^\d{3}$/u.test(parsed.branchNumber) ||
    typeof parsed.accountNumber !== "string" ||
    !/^\d{7}$/u.test(parsed.accountNumber) ||
    typeof parsed.powerDirectPassword !== "string" ||
    parsed.powerDirectPassword.length === 0 ||
    parsed.powerDirectPassword.length > 128 ||
    /[\r\n\0]/u.test(parsed.powerDirectPassword)
  ) {
    throw new Error("SBI Shinsei credential has invalid fields");
  }
  return {
    branchNumber: parsed.branchNumber,
    accountNumber: parsed.accountNumber,
    powerDirectPassword: parsed.powerDirectPassword,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}
