// Copies the JAL Mileage Bank passkey from the unlocked local Bitwarden vault
// into the Worker secret. Without `--put` it only says what it found. Values
// are never printed.
import { createPrivateKey } from "node:crypto";
import { spawnSync } from "node:child_process";

const WORKER = "kogane-jal-mileage-bank-collector";
const SECRET = "JMB_PASSKEY_JSON";
const RP_IDS = ["jallogin.jal.co.jp", "jal.co.jp"];

if (!process.env.BW_SESSION) throw new Error("BW_SESSION is required; unlock Bitwarden first");
const listed = spawnSync("bw", ["list", "items"], {
  encoding: "utf8",
  maxBuffer: 256 * 1024 * 1024,
  env: process.env,
});
if (listed.status !== 0) throw new Error(`bw list items failed (${listed.status ?? "signal"})`);
const matches = JSON.parse(listed.stdout).flatMap((item) =>
  (item.login?.fido2Credentials ?? [])
    .filter((credential) => RP_IDS.includes(credential.rpId))
    .map((credential) => ({ username: item.login.username ?? "", credential })),
);
if (matches.length !== 1)
  throw new Error(`expected exactly one JAL passkey in Bitwarden; found ${matches.length}`);
const [{ username, credential }] = matches;
if (!/^(?:\d{7}|\d{9})$/u.test(username.replace(/[\s-]/gu, "")))
  throw new Error("the item's username is not a 7 or 9 digit JMB member number");
if ((Number.parseInt(credential.counter ?? "0", 10) || 0) !== 0)
  throw new Error("the passkey counts its uses, so a copy cannot be used");
if (!credential.userHandle) throw new Error("the passkey has no user handle");
const privateKeyPkcs8Base64Url = credential.keyValue.replace(/=+$/u, "");
const key = createPrivateKey({
  key: Buffer.from(privateKeyPkcs8Base64Url, "base64url"),
  format: "der",
  type: "pkcs8",
});
if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
  throw new Error("the passkey is not ECDSA P-256");
console.log(`Found one JAL passkey for ${credential.rpId}.`);

if (process.argv.includes("--put")) {
  const put = spawnSync("bunx", ["wrangler", "secret", "put", SECRET, "--name", WORKER], {
    cwd: new URL("..", import.meta.url),
    input: JSON.stringify({
      username,
      rpId: credential.rpId,
      credentialId: credential.credentialId,
      userHandle: credential.userHandle,
      counter: 0,
      privateKeyPkcs8Base64Url,
    }),
    stdio: ["pipe", "inherit", "inherit"],
    env: process.env,
  });
  if (put.status !== 0) throw new Error(`wrangler secret put failed (${put.status ?? "signal"})`);
}
