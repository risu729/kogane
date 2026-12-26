// The part of SBI's passkey login that a test needs: the entry page and the
// challenge. Synthetic values only; nothing is contacted.

export const CHALLENGE = "c3ludGhldGljLWNoYWxsZW5nZQ";

/** Answers the entry page and the challenge, and leaves the assertion to `submitted`. */
export function passkeySite(
  submitted: (body: URLSearchParams, url: URL) => Response | Promise<Response>,
  challenge: object = { challenge: CHALLENGE },
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/login/entry")
      return new Response(`<meta name="_csrf" content="synthetic-csrf">`);
    if (url.pathname === "/api/fido2/auth/challenge") return Response.json({ data: challenge });
    if (url.pathname === "/fido2/auth")
      return submitted(new URLSearchParams(String(init?.body)), url);
    throw new Error("unexpected request in this test");
  }) as typeof fetch;
}
