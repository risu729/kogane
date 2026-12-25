// Apart from the bridge, whose code runs in a page: Workers without the DOM's
// types read these too.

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
