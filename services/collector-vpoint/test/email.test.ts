import { describe, expect, test } from "bun:test";
import { extractVPointTextCode, isCollectorRecipient, VPOINT_EMAIL_SUBJECT } from "../src/email";

describe("V Point authentication email", () => {
  test("accepts the Web OTP and V Point Pay recipient aliases", () => {
    const recipients = [
      "synthetic-vpoint-auth@example.invalid",
      "synthetic-vpoint-pay@example.invalid",
    ];
    expect(isCollectorRecipient("SYNTHETIC-VPOINT-AUTH@EXAMPLE.INVALID", recipients)).toBeTrue();
    expect(isCollectorRecipient("synthetic-vpoint-pay@example.invalid", recipients)).toBeTrue();
    expect(isCollectorRecipient("other@example.invalid", recipients)).toBeFalse();
  });

  test("extracts the only code from the message preamble", () => {
    expect(
      extractVPointTextCode(
        VPOINT_EMAIL_SUBJECT,
        [
          "認証コードを入力してください。",
          "123456",
          "有効時間は5分間です。",
          "--------------------",
          "https://example.invalid/faq/12345",
        ].join("\n"),
      ),
    ).toBe("123456");
  });

  test("ignores other subjects and ambiguous preambles", () => {
    expect(extractVPointTextCode("other", "1234")).toBeNull();
    expect(extractVPointTextCode(VPOINT_EMAIL_SUBJECT, "1234 and 5678")).toBeNull();
  });
});
