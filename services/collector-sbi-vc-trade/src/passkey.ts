import { logRefusal, type SessionRequest } from "./refusal";
import { parseSession } from "./session";
import type { SignPasskey } from "../../../packages/collection/src/passkey";
import type { SessionMaterial } from "./types";

const ORIGIN = "https://simple.sbivc.co.jp";
const RP_ID = "sbivc.co.jp";
const INITIATE_URL = `${ORIGIN}/api/cccmdipresen/gw/initiateLoginWithPasskey`;
const LOGIN_URL = `${ORIGIN}/api/cccmdipresen/gw/loginWithPasskey`;
const MAX_RESPONSE_BYTES = 64 * 1024;
const COOKIE_NAMES = new Set([
  "vct_bff_sid",
  "JSESSIONID",
  "AWSALBAPP-0",
  "AWSALBAPP-1",
  "AWSALBAPP-2",
  "AWSALBAPP-3",
  "AWSALB",
  "AWSALBCORS",
]);

/** Sends one request to the site; the Worker sends it through its tunnel. */
export type SiteFetch = (input: string, init: RequestInit) => Promise<Response>;

interface GatewayEnvelope {
  meta: { status: string };
  body: Record<string, unknown>;
}

export async function createPasskeySession(
  /** Asked only after the site opened a challenge; a refusal sends no assertion. */
  sign: SignPasskey,
  fetcher: SiteFetch,
  /** Records the login just before the assertion is submitted (ADR 0140); never throws. */
  beforeLogin?: () => Promise<void>,
): Promise<SessionMaterial> {
  const cookies = new Map<string, string>();
  const initiateResponse = await postGateway(
    fetcher,
    "passkey-initiate",
    INITIATE_URL,
    { event: "initiateLoginWithPasskey", data: { channel: "SIMPLE_MODE" } },
    cookies,
  );
  applySetCookies(cookies, initiateResponse.response.headers.getSetCookie());
  const initiate = initiateResponse.envelope;
  if (
    initiate.meta.status !== "OK" ||
    typeof initiate.body.challenge !== "string" ||
    initiate.body.rpId !== RP_ID ||
    initiate.body.userVerification !== "required"
  ) {
    throw new Error("passkey_initiation_rejected");
  }

  const { challenge } = initiate.body;
  if (!/^[A-Za-z0-9_-]+$/u.test(challenge)) throw new Error("invalid_passkey_challenge");
  const { credentialId, authenticatorData, clientDataJSON, signature, userHandle } = await sign({
    origin: ORIGIN,
    // The site names no credential, so the authenticator finds its own.
    request: { challenge, rpId: RP_ID, allowCredentials: [], userVerification: "required" },
  });
  await beforeLogin?.();
  const loginResponse = await postGateway(
    fetcher,
    "passkey-login",
    LOGIN_URL,
    {
      event: "loginWithPasskey",
      data: {
        challenge,
        credentialId,
        authenticatorData,
        clientDataJSON,
        signature,
        userHandle,
      },
    },
    cookies,
  );
  applySetCookies(cookies, loginResponse.response.headers.getSetCookie());
  const login = loginResponse.envelope;
  if (login.meta.status !== "OK") throw new Error("passkey_login_rejected");
  if (login.body.isAgreed !== true) throw new Error("manual_agreement_required");
  if (typeof login.body.accountId !== "string" || !login.body.accountId) {
    throw new Error("passkey_login_missing_account_id");
  }

  return parseSession({
    secureKey: login.body.accountId,
    cookies: {
      vctBffSid: cookies.get("vct_bff_sid"),
      jSessionId: cookies.get("JSESSIONID"),
      awsAlbApp: [0, 1, 2, 3].map((index) => cookies.get(`AWSALBAPP-${index}`)),
      awsAlb: cookies.get("AWSALB"),
      awsAlbCors: cookies.get("AWSALBCORS"),
    },
  });
}

async function postGateway(
  fetcher: SiteFetch,
  request: SessionRequest,
  url: string,
  body: unknown,
  cookies: Map<string, string>,
): Promise<{ response: Response; envelope: GatewayEnvelope }> {
  const cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  const response = await fetcher(url, {
    method: "POST",
    redirect: "manual",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      Origin: ORIGIN,
      Referer: `${ORIGIN}/login`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    await logRefusal(request, response);
    throw new Error(`passkey_http_${response.status}`);
  }
  if (!response.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new Error("passkey_non_json_response");
  }
  const parsed = JSON.parse(await readBoundedText(response.clone(), MAX_RESPONSE_BYTES)) as unknown;
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.meta) ||
    typeof parsed.meta.status !== "string" ||
    !isRecord(parsed.body)
  ) {
    throw new Error("invalid_passkey_gateway_envelope");
  }
  return { response, envelope: { meta: { status: parsed.meta.status }, body: parsed.body } };
}

function applySetCookies(cookies: Map<string, string>, headers: readonly string[]): void {
  for (const header of headers) {
    const firstPart = header.split(";", 1)[0];
    if (!firstPart) continue;
    const separator = firstPart.indexOf("=");
    if (separator <= 0) continue;
    const name = firstPart.slice(0, separator);
    const value = firstPart.slice(separator + 1);
    if (COOKIE_NAMES.has(name) && value) cookies.set(name, value);
  }
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  if (!response.body) throw new Error("missing_response_body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("response_too_large");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
