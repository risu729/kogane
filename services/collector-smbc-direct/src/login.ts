import {
  LoginReadFailure,
  readPasswordLogin,
  type LoginReadOptions,
} from "../../../packages/collection/src/recludat-login";
import type { Credentials } from "./types";

/** The item's released field with the three-digit branch number. */
export const BRANCH_FIELD = "店番号";

/**
 * The saved login (ADR 0160): the username is the account number. The person who
 * pressed the button is waiting, and can press it again, so a temporary failure
 * is not asked again here.
 */
export async function readCredentials(
  options: Pick<LoginReadOptions, "vault" | "identity" | "trace">,
): Promise<Credentials> {
  const { username, password, fields } = await readPasswordLogin({
    ...options,
    signal: new AbortController().signal,
    attempts: 1,
  });
  const branchNo = fields[BRANCH_FIELD];
  if (!branchNo) throw new LoginReadFailure("login-missing");
  // The bank would count a mistyped number as a failed sign-in.
  if (!/^\d{3}$/u.test(branchNo) || !/^\d{7}$/u.test(username))
    throw new Error("smbc_credentials_invalid");
  return { branchNo, accountNo: username, password };
}
