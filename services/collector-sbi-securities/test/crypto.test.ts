import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { constants, createHash, generateKeyPairSync, publicEncrypt } from "node:crypto";
import { base64Url, decryptPasskeyToken } from "../src/crypto";

test("decrypts SBI mixed OAEP (SHA-256 label, MGF1-SHA1)", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicExponent: 0x10001,
  });
  const message = Buffer.from("worker-passkey-token");
  const encoded = mixedOaepEncode(message, 256);
  const encrypted = publicEncrypt({ key: publicKey, padding: constants.RSA_NO_PADDING }, encoded);
  const privateKeyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

  expect(decryptPasskeyToken(base64Url(encrypted), privateKeyPem)).toBe(message.toString());
});

function mixedOaepEncode(message: Buffer, modulusBytes: number): Buffer {
  const labelHash = createHash("sha256").update(Buffer.alloc(0)).digest();
  const seed = Buffer.alloc(labelHash.length, 0x42);
  const padding = Buffer.alloc(modulusBytes - message.length - 2 * labelHash.length - 2);
  const db = Buffer.concat([labelHash, padding, Buffer.from([1]), message]);
  const maskedDb = xor(db, mgf1(seed, db.length));
  const maskedSeed = xor(seed, mgf1(maskedDb, seed.length));
  return Buffer.concat([Buffer.from([0]), maskedSeed, maskedDb]);
}

function mgf1(seed: Buffer, length: number): Buffer {
  const output = Buffer.alloc(length);
  let offset = 0;
  for (let counter = 0; offset < length; counter += 1) {
    const encodedCounter = Buffer.alloc(4);
    encodedCounter.writeUInt32BE(counter);
    const digest = createHash("sha1").update(seed).update(encodedCounter).digest();
    offset += digest.copy(output, offset);
  }
  return output;
}

function xor(left: Buffer, right: Buffer): Buffer {
  return Buffer.from(left.map((value, index) => value ^ right[index]!));
}
