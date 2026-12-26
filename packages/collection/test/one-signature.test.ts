import { expect, test } from "bun:test";
import { signatureOnce } from "../src/one-signature";
import { ASSERTION } from "./login-fixture";

const REQUEST = {
  origin: "https://login.example.test",
  request: { challenge: "c3ludGhldGlj", allowCredentials: [] },
};
const OUTSIDE = "The page asked for the passkey outside the login";

test("a signature is given within the login only, and recorded before the page gets it", async () => {
  const order: string[] = [];
  const signature = signatureOnce(
    async () => {
      order.push("signed");
      return ASSERTION;
    },
    async () => void order.push("recorded"),
  );
  signature.start();
  expect(await signature.answer(REQUEST)).toBe(ASSERTION);
  expect(order).toEqual(["signed", "recorded"]);
});

test("a request before the login gets none, and the login does not start", async () => {
  let asked = 0;
  const signature = signatureOnce(async () => {
    asked += 1;
    return ASSERTION;
  });
  await expect(signature.answer(REQUEST)).rejects.toThrow(OUTSIDE);
  expect(() => signature.start()).toThrow(OUTSIDE);
  expect(asked).toBe(0);
});

test("a signature that comes after the login was given up is neither recorded nor used", async () => {
  let recorded = 0;
  let finish: (assertion: typeof ASSERTION) => void = () => {};
  const signature = signatureOnce(
    () => new Promise((resolve) => (finish = resolve)),
    async () => void (recorded += 1),
  );
  signature.start();
  const answer = signature.answer(REQUEST);
  signature.stop();
  finish(ASSERTION);
  await expect(answer).rejects.toThrow(OUTSIDE);
  expect(recorded).toBe(0);
});

test("the login learns why there is no signature", async () => {
  const reason = new Error("login-refused");
  const signature = signatureOnce(() => Promise.reject(reason));
  signature.start();
  await expect(signature.answer(REQUEST)).rejects.toBe(reason);
  await expect(signature.refused).rejects.toBe(reason);
});
