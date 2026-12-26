import type { SignPasskey } from "./passkey";

/** What {@link signatureOnce} gives a login. */
export interface OneSignature {
  /** For `installPasskeyBridge`. */
  answer: SignPasskey;
  /** Rejects with why no signature was given. The page only sees that none came. */
  refused: Promise<never>;
  /** Throws when the page already used up its one answer, so that the login is not started. */
  start(): void;
  stop(): void;
}

/**
 * The page's one signature (ADR 0160). It is asked for only between `start`
 * and `stop`, and one that comes after the login was given up is not used.
 * `beforeLogin` runs with the signature in hand, right before the page gets it.
 */
export function signatureOnce(
  sign: SignPasskey,
  beforeLogin: () => Promise<void> = async () => {},
): OneSignature {
  let waiting = false;
  let refusal: { reason: unknown } | undefined;
  let onRefusal: (reason: unknown) => void = () => {};
  const refused = new Promise<never>((_resolve, reject) => {
    onRefusal = (reason) => {
      refusal ??= { reason };
      reject(reason);
    };
  });
  refused.catch(() => undefined);
  const proceed = () => {
    if (!waiting) throw new Error("The page asked for the passkey outside the login");
  };
  return {
    answer: async (input) => {
      try {
        proceed();
        const assertion = await sign(input);
        proceed();
        await beforeLogin();
        proceed();
        return assertion;
      } catch (error) {
        onRefusal(error);
        throw error;
      }
    },
    refused,
    start: () => {
      if (refusal) throw refusal.reason;
      waiting = true;
    },
    stop: () => {
      waiting = false;
    },
  };
}
