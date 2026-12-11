export const VPOINT_EMAIL_SUBJECT = "Vポイントサイト認証コードのお知らせ";

export function isCollectorRecipient(recipient: string, configuredRecipients: string[]): boolean {
  const normalizedRecipient = recipient.trim().toLowerCase();
  return configuredRecipients.some(
    (configured) => normalizedRecipient === configured.trim().toLowerCase(),
  );
}

export function extractVPointTextCode(subject: string, text: string): string | null {
  if (subject !== VPOINT_EMAIL_SUBJECT) return null;
  const preamble = text.split(/-{10,}/u, 1)[0] ?? "";
  const candidates = [...new Set(preamble.match(/(?<![0-9])[0-9]{4,6}(?![0-9])/gu) ?? [])];
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}
