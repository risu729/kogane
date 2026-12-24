import { expect, test } from "bun:test";
import { readPasskey } from "../src/passkey";
import { passkeySecret } from "./passkey-fixture";

test("the member number and the credential come from one secret", () => {
  const passkey = readPasskey(passkeySecret({ username: "123-456 789" }));
  expect(passkey?.memberNumber).toBe("123456789");
  expect(passkey?.credential).toMatchObject({
    credentialId: Buffer.from("00112233445566778899aabbccddeeff", "hex").toString("base64"),
    userHandle: btoa("synthetic-member"),
    rpId: "jallogin.jal.co.jp",
    signCount: -1,
  });
  expect(
    readPasskey(passkeySecret({ rpId: "jal.co.jp", credentialId: "b64.AQID" }))?.credential
      .credentialId,
  ).toBe("AQID");
});

test("anything this collector cannot use is refused", () => {
  for (const secret of [
    "",
    "null",
    "{}",
    passkeySecret({ rpId: "id.jreast.co.jp" }),
    passkeySecret({ username: "member@example.invalid" }),
    passkeySecret({ userHandle: "" }),
    passkeySecret({ credentialId: "" }),
    passkeySecret({ counter: 1 }),
    passkeySecret({ counter: "0" }),
    passkeySecret({ privateKeyPkcs8Base64Url: "AQID" }),
  ])
    expect(readPasskey(secret)).toBeNull();
});
