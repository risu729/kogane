import type { SignPasskey } from "./passkey";
import { installPasskeyBridge } from "./passkey-bridge";
import { guardSingleSignature } from "./single-submit";

type OfferedPage = Parameters<typeof installPasskeyBridge>[0] &
  Parameters<typeof guardSingleSignature>[0] & {
    on(event: "request" | "console" | "pageerror", listener: (value: any) => void): unknown;
  };

/** The errors a script can report by their class. */
const ERRORS = new Set(
  (
    "Error TypeError RangeError ReferenceError SyntaxError URIError DOMException AbortError " +
    "ConstraintError DataCloneError DataError EncodingError InvalidCharacterError " +
    "InvalidStateError NetworkError NotAllowedError NotReadableError NotSupportedError " +
    "OperationError SecurityError TimeoutError UnknownError"
  ).split(" "),
);
/** The names that can't be a value of the page. */
const FIELDS = new Set(
  (
    "id rawId type response clientDataJSON authenticatorData signature userHandle " +
    "authenticatorAttachment getClientExtensionResults clientExtensionResults toJSON " +
    "getTransports attestationObject transports publicKey error code name message " +
    "buffer byteLength byteOffset length"
  ).split(" "),
);

/** What a script's error says without any value of the page: its class, the
 * property it could not read and the function it did not find. Browsers write
 * values into these texts, so any other name is only `other`. */
function errorNames(text: string): string[] {
  // A form escapes the text.
  const plain = text
    .replaceAll("+", " ")
    .replace(/%([\da-f]{2})/giu, (_, code: string) => String.fromCharCode(parseInt(code, 16)));
  const classes = (plain.match(/\w+/gu) ?? []).filter((word) => ERRORS.has(word));
  const names = plain.match(/(?<=reading ')[^']+(?=')|\b\w+(?= is not a function)/gu) ?? [];
  return [...classes, ...names.map((name) => (FIELDS.has(name) ? name : "other"))];
}
/** How many different names one sign-in reports. */
const MAX_NOTES = 60;

export interface OfferedPasskeyOptions {
  /** The origin of the sign-in page. */
  origin: string;
  sign: SignPasskey;
  /** Called with a signature in hand, right before the page can send it. */
  beforeLogin: () => Promise<void>;
  onSubmit?: (sent: number) => void;
  onRepeat?: (blocked: number) => void;
  /** Called with what the page did, each label once: a request after the first
   * (`asked-again`), an extension it asked for and does not get
   * (`asked-extension-cred-props`), a field it read from the answer
   * (`read-response-user-handle`), or what its scripts reported after they got
   * the answer (`error-type-error`). Names only, never a value. */
  onNote?: (label: string) => void;
}

/**
 * Signs in through the passkey request that a sign-in page makes by itself when
 * it opens, beside its form (`mediation: "conditional"`). Await this before the
 * page is opened. The caller then waits for `asked`, checks the page, calls
 * `checked`, and waits for `answered`.
 *
 * Nothing is signed before `checked`. `answered` is fulfilled once the page took
 * the signature. It rejects with what `sign` or `beforeLogin` threw, or if the
 * page no longer waited, and then nothing was sent. One request with the
 * signature may leave the browser, and none after `stop`.
 */
export async function answerOfferedPasskey(
  page: OfferedPage,
  { origin, sign, beforeLogin, onSubmit, onRepeat, onNote }: OfferedPasskeyOptions,
) {
  let markAsked = () => {};
  const request = new Promise<void>((resolve) => (markAsked = resolve));
  let checked = () => {};
  const pageChecked = new Promise<void>((resolve) => (checked = resolve));
  let settle: { resolve: () => void; reject: (reason: unknown) => void };
  const answered = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  // A run can end before anyone waits for the reason.
  answered.catch(() => {});
  let stopped = false;
  let left = false;
  const proceed = () => {
    if (stopped) throw new Error("the run has ended");
  };
  const noted = new Set<string>();
  const note = (kind: "asked" | "read" | "error", name: string) => {
    const words = name.replace(/([a-z\d])([A-Z])/gu, "$1-$2").split(/[^A-Za-z\d]+/u);
    const label = [kind, ...words].filter(Boolean).join("-").toLowerCase();
    if (noted.size >= MAX_NOTES || noted.has(label)) return;
    noted.add(label);
    onNote?.(label);
  };
  let given = false;
  const noteErrors = (text: string | undefined) => {
    if (given) for (const name of errorNames(text ?? "")) note("error", name);
  };
  page.on("request", (request: { url(): string; postData(): string | undefined }) => {
    if (request.url().startsWith(origin + "/")) noteErrors(request.postData());
  });
  page.on("console", (message: { text(): string }) => noteErrors(message.text()));
  page.on("pageerror", (error: unknown) => noteErrors(String(error)));
  const expectSignature = await guardSingleSignature(page, origin, {
    allowed: () => !stopped,
    onSubmit: (sent) => {
      left = true;
      onSubmit?.(sent);
    },
    ...(onRepeat && { onRepeat }),
  });
  const answer: SignPasskey = async (input) => {
    markAsked();
    try {
      await pageChecked;
      proceed();
      const assertion = await sign(input);
      proceed();
      await beforeLogin();
      proceed();
      expectSignature(assertion.signature);
      given = true;
      return assertion;
    } catch (error) {
      settle.reject(error);
      throw error;
    }
  };
  await installPasskeyBridge(page, origin, answer, {
    conditional: true,
    onRead: (field) => {
      const known = (name: string) =>
        name === "null" || name === "undefined" || FIELDS.has(name) ? name : "other";
      if (given) note("read", field.replace(/\w+/gu, known));
    },
    onAsk: (what) => note("asked", what),
    // A page that leaves at once can take the signature and not say so.
    onAnswer: (taken) =>
      taken || left ? settle.resolve() : settle.reject(new Error("the page no longer waits")),
  });
  return {
    /** Whether the page has made its request within this time. */
    async asked(timeoutMs: number): Promise<boolean> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      try {
        return await Promise.race([request.then(() => true), late]);
      } finally {
        clearTimeout(timer);
      }
    },
    checked,
    answered,
    /** From here on, no signature reaches the page or leaves the browser. */
    stop: () => {
      stopped = true;
    },
  };
}
