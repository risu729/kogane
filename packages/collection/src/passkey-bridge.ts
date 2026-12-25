// Answers a page's passkey request with a signature made elsewhere (ADR 0160).
// The browser never gets a private key.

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

/** What the page asks its passkey for, and the origin that asked. */
export interface PasskeyRequest {
  origin: string;
  request: {
    challenge: string;
    rpId?: string;
    allowCredentials: { type: string; id: string }[];
    userVerification?: string;
  };
}

/** A signature over that request. Every value but the type is base64url. */
export interface Assertion {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle: string | null;
}

/** Signs one request. The private key stays with whoever implements this. */
export type SignPasskey = (input: PasskeyRequest) => Promise<Assertion>;

const BINDING = "__koganePasskey";
const ANSWER = "__koganePasskeyAnswer";

/**
 * Runs in every page before the page's own scripts. It hands the page's passkey
 * request to the Worker and returns the signature as the credential a browser
 * would give. Self contained: nothing outside may be referenced.
 */
export function passkeyBridge(binding: string, answerName: string): void {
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
  type Answer = Record<string, string | null> | null;
  // One entry for each request, because the page can ask again while the first
  // signature is still being made.
  const settle: ((answer: Answer) => void)[] = [];
  Object.defineProperty(global, answerName, {
    value: (index: number, answer: Answer) => settle[index]?.(answer),
  });
  const get = (options?: CredentialRequestOptions) =>
    new Promise<Credential | null>((resolve, reject) => {
      const signal = options?.signal;
      const aborted = () => reject(signal?.reason ?? refused());
      if (signal?.aborted) return aborted();
      signal?.addEventListener("abort", aborted);
      const wanted = options?.publicKey;
      // An offer beside the form waits for a press that never comes.
      if (options?.mediation === "conditional") return;
      if (!wanted) return reject(refused());
      const index = settle.push((answer) => {
        if (!answer) return reject(refused());
        const field = (name: string) => decode(answer[name] ?? "");
        const own = (prototype: object, values: Record<string, unknown>) =>
          Object.create(
            prototype,
            Object.fromEntries(
              Object.entries(values).map(([key, value]) => [key, { value, enumerable: true }]),
            ),
          );
        const id = answer["credentialId"]!;
        const { clientDataJSON, authenticatorData, signature, userHandle } = answer;
        resolve(
          own(PublicKeyCredential.prototype, {
            id,
            rawId: field("credentialId"),
            type: "public-key",
            authenticatorAttachment: "platform",
            response: own(AuthenticatorAssertionResponse.prototype, {
              clientDataJSON: field("clientDataJSON"),
              authenticatorData: field("authenticatorData"),
              signature: field("signature"),
              userHandle: userHandle === null ? null : field("userHandle"),
            }),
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
          }) as Credential,
        );
      });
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
      send(JSON.stringify({ index: index - 1, request }));
    });
  Object.defineProperty(navigator.credentials, "get", { value: get, configurable: true });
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
      const { index, request } = JSON.parse(payload) as {
        index: number;
        request: PasskeyRequest["request"];
      };
      if (!context?.trusted || used) return { index, value: null };
      used = true;
      const signed = sign({ origin: context.origin, request });
      return { index, value: await signed.catch(() => null) };
    };
    void answer()
      .then(async ({ index, value }) => {
        // The page that asked can be gone, and its number in use again.
        if (contexts.get(executionContextId) !== context) return;
        await client.send("Runtime.callFunctionOn", {
          executionContextId,
          functionDeclaration: "function (name, index, value) { globalThis[name](index, value) }",
          arguments: [{ value: ANSWER }, { value: index }, { value }],
        });
      })
      .catch(() => {});
  });
  await client.send("Runtime.enable");
  await client.send("Runtime.addBinding", { name: BINDING });
  // Not through the CDP client: the bundler puts its own helper into named
  // functions, and Puppeteer defines that helper for the page.
  await page.evaluateOnNewDocument(passkeyBridge, BINDING, ANSWER);
}
