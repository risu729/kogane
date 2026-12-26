// Answers a page's passkey request with a signature made elsewhere (ADR 0160).
// The browser never gets a private key.

import type { PasskeyRequest, SignPasskey } from "./passkey";

/** The structural slice of Puppeteer this needs, whose event maps are generic. */
interface CdpClient {
  send(method: string, params?: object): Promise<any>;
  on(event: string, listener: (event: any) => void): unknown;
}
interface BridgedPage {
  createCDPSession(): Promise<unknown>;
  evaluateOnNewDocument(
    script: typeof passkeyBridge,
    ...names: Parameters<typeof passkeyBridge>
  ): Promise<unknown>;
}

const BINDING = "__koganePasskey";
const ANSWER = "__koganePasskeyAnswer";
const EXTENSIONS = new Set(["appid", "credProps", "largeBlob", "prf", "uvm"]);
/** A property name, below `response` or not, and whether it had no value. */
const FIELD = /^(?:response\.)?[A-Za-z]{1,40}(?: null| undefined)?$/u;

/**
 * Runs in every page before the page's own scripts. It hands the page's passkey
 * request to the Worker and returns the signature as the credential a browser
 * would give. Self contained: nothing outside may be referenced.
 */
export function passkeyBridge(
  binding: string,
  answerName: string,
  conditional: boolean,
  reports: boolean,
  platform: boolean,
): void {
  const global = globalThis as unknown as Record<string, unknown>;
  const send = global[binding] as ((payload: string) => void) | undefined;
  if (!send || !navigator.credentials) return;
  const encode = (source: BufferSource) => {
    const bytes = ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : new Uint8Array(source);
    return btoa(String.fromCharCode(...bytes))
      .replace(/\+/gu, "-")
      .replace(/\//gu, "_")
      .replace(/=+$/u, "");
  };
  const decode = (text: string) =>
    Uint8Array.from(atob(text.replace(/-/gu, "+").replace(/_/gu, "/")), (character) =>
      character.charCodeAt(0),
    ).buffer;
  const refused = () => new DOMException("The operation is not allowed.", "NotAllowedError");
  /** Reports which fields the page reads, so that a page that fails with the
   * answer shows where. Never a value. */
  const watched = <T extends object>(answer: T, path = ""): T => {
    if (!reports) return answer;
    return new Proxy(answer, {
      get: (target, key) => {
        const value: unknown = Reflect.get(target, key);
        const empty = value === null ? " null" : value === undefined ? " undefined" : "";
        // `await` asks every object for `then`.
        if (typeof key === "string" && key !== "then")
          send(JSON.stringify({ read: path + key + empty }));
        return value;
      },
    });
  };
  type Answer = Record<string, string | null> | null;
  // One entry for each request, because the page can ask again while the first
  // signature is still being made.
  const settle: ((answer: Answer) => void)[] = [];
  Object.defineProperty(global, answerName, {
    /** Whether the page was still waiting for this answer. */
    value: (index: number, answer: Answer) => {
      const waiting = settle[index];
      delete settle[index];
      waiting?.(answer);
      return waiting !== undefined;
    },
  });
  const get = (options?: CredentialRequestOptions) =>
    new Promise<Credential | null>((resolve, reject) => {
      const signal = options?.signal;
      let index = -1;
      const aborted = () => {
        delete settle[index];
        reject(signal?.reason ?? refused());
      };
      if (signal?.aborted) return aborted();
      signal?.addEventListener("abort", aborted);
      const wanted = options?.publicKey;
      // An offer beside the form waits for a press that never comes, unless the
      // collector takes it.
      if (options?.mediation === "conditional" && !conditional) return;
      if (!wanted) return reject(refused());
      const waiting = (answer: Answer) => {
        if (!answer) return reject(refused());
        const field = (name: string) => decode(answer[name] ?? "");
        // Writable as in the browser's own answer: @github/webauthn-json puts its
        // `toJSON` on it.
        const own = (prototype: object, values: Record<string, unknown>) =>
          Object.create(
            prototype,
            Object.fromEntries(
              Object.entries(values).map(([key, value]) => [
                key,
                { value, enumerable: true, configurable: true, writable: true },
              ]),
            ),
          );
        const id = answer["credentialId"]!;
        const { clientDataJSON, authenticatorData, signature, userHandle } = answer;
        resolve(
          watched<Credential>(
            own(PublicKeyCredential.prototype, {
              id,
              rawId: field("credentialId"),
              type: "public-key",
              authenticatorAttachment: "platform",
              response: watched(
                own(AuthenticatorAssertionResponse.prototype, {
                  clientDataJSON: field("clientDataJSON"),
                  authenticatorData: field("authenticatorData"),
                  signature: field("signature"),
                  userHandle: userHandle === null ? null : field("userHandle"),
                }),
                "response.",
              ),
              getClientExtensionResults: () => ({}),
              toJSON: () => ({
                id,
                rawId: id,
                type: "public-key",
                authenticatorAttachment: "platform",
                clientExtensionResults: {},
                response: {
                  clientDataJSON,
                  authenticatorData,
                  signature,
                  ...(userHandle === null ? {} : { userHandle }),
                },
              }),
            }),
          ),
        );
      };
      index = settle.push(waiting) - 1;
      const request = {
        challenge: encode(wanted.challenge),
        ...(wanted.rpId === undefined ? {} : { rpId: wanted.rpId }),
        allowCredentials: (wanted.allowCredentials ?? []).map(({ type, id }) => ({
          type,
          id: encode(id),
        })),
        ...(wanted.userVerification === undefined
          ? {}
          : { userVerification: wanted.userVerification }),
      };
      send(JSON.stringify({ index, request, extensions: Object.keys(wanted.extensions ?? {}) }));
    });
  Object.defineProperty(navigator.credentials, "get", {
    value: get,
    configurable: true,
    writable: true,
  });
  // A page asks this before it makes its offer, and a hosted browser has no
  // passkey of its own.
  if (conditional && typeof PublicKeyCredential !== "undefined")
    Object.defineProperty(PublicKeyCredential, "isConditionalMediationAvailable", {
      value: async () => true,
      configurable: true,
    });
  if (platform && typeof PublicKeyCredential !== "undefined")
    Object.defineProperty(PublicKeyCredential, "isUserVerifyingPlatformAuthenticatorAvailable", {
      value: async () => true,
      configurable: true,
    });
}

/**
 * Lets `sign` answer the first passkey request of the tab's main frame. The
 * origin comes from the browser, never from the page's message. A request from
 * another frame or origin, and every later one, is refused, so one browser
 * session can sign in once at most.
 */
export async function installPasskeyBridge(
  page: BridgedPage,
  allowedOrigin: string,
  sign: SignPasskey,
  options: {
    /** Also answers the offer that a page makes beside its form by itself. */
    conditional?: boolean;
    /** Tells a page that asks before its request that this browser has a passkey
     * of its own, as the answer says as well. */
    platform?: boolean;
    /** Called after a signature was made: whether the page still took it. */
    onAnswer?: (taken: boolean) => void;
    /** Called with the name of each field the page reads from the answer,
     * followed by `null` or `undefined` if it had no value. */
    onRead?: (field: string) => void;
    /** Called with `again` for a request after the first, which is refused, and
     * with `extension <name>` for each extension, which is not answered. */
    onAsk?: (what: string) => void;
  } = {},
): Promise<void> {
  const client = (await page.createCDPSession()) as CdpClient;
  const { frameTree } = await client.send("Page.getFrameTree");
  const mainFrame = frameTree.frame.id;
  const contexts = new Map<number, { origin: string; trusted: boolean }>();
  client.on("Runtime.executionContextCreated", ({ context }) => {
    const { frameId, isDefault } = (context.auxData ?? {}) as Record<string, unknown>;
    contexts.set(context.id, {
      origin: context.origin,
      trusted: isDefault === true && frameId === mainFrame && context.origin === allowedOrigin,
    });
  });
  client.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
    contexts.delete(executionContextId);
  });
  client.on("Runtime.executionContextsCleared", () => contexts.clear());
  let used = false;
  client.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
    if (name !== BINDING) return;
    const context = contexts.get(executionContextId);
    const answer = async () => {
      // Any script of the page can call the binding with any text.
      const { index, request, extensions, read } = JSON.parse(payload) as {
        index: number;
        request: PasskeyRequest["request"];
        extensions?: unknown;
        read?: unknown;
      };
      if (read !== undefined) {
        if (context?.trusted && typeof read === "string" && FIELD.test(read))
          options.onRead?.(read);
        return undefined;
      }
      if (context?.trusted && used) options.onAsk?.("again");
      if (!context?.trusted || used) return { index, value: null };
      for (const name of Array.isArray(extensions) ? extensions : [])
        if (EXTENSIONS.has(name)) options.onAsk?.("extension " + name);
      used = true;
      const signed = sign({ origin: context.origin, request });
      return { index, value: await signed.catch(() => null), first: true };
    };
    void answer()
      .then(async (settled) => {
        if (!settled) return;
        const { index, value, first } = settled;
        let taken = false;
        try {
          // The page that asked can be gone, and its number in use again.
          if (contexts.get(executionContextId) !== context) return;
          const { result } = await client.send("Runtime.callFunctionOn", {
            executionContextId,
            functionDeclaration:
              "function (name, index, value) { return globalThis[name](index, value) }",
            arguments: [{ value: ANSWER }, { value: index }, { value }],
            returnByValue: true,
          });
          taken = result?.value === true;
        } finally {
          if (first && value) options.onAnswer?.(taken);
        }
      })
      .catch(() => {});
  });
  await client.send("Runtime.enable");
  await client.send("Runtime.addBinding", { name: BINDING });
  // Not through the CDP client: the bundler puts its own helper into named
  // functions, and Puppeteer defines that helper for the page.
  await page.evaluateOnNewDocument(
    passkeyBridge,
    BINDING,
    ANSWER,
    options.conditional === true,
    options.onRead !== undefined,
    options.platform === true,
  );
}
