// Redaction for `collector-trace` lines (ADR 0135). A trace line may carry
// provider text (a URL's host and path, a page title, a notice, the first line
// of an exception), but never a secret: every string goes through
// `redactText` or `redactUrl` first. The rules are deliberately blunt; a
// readable line matters less than a line that cannot hold a credential.

/** The longest string a trace field keeps, after redaction. */
export const MAX_TEXT_LENGTH = 200;

const SECRET_MARK = "<secret>";
// Stands in for a removed secret until the other rules have run, so none of
// them (element previews in particular) can change the mark. One private-use
// character, so no registered secret (three characters or more) can match
// inside it.
const SECRET_SENTINEL = "\uE000";
const TOKEN_MARK = "<token>";
const EMAIL_MARK = "<email>";

export interface RedactedUrl {
  host: string;
  path: string;
  queryKeys: string[];
}

const QUERY_KEY = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/u;
// Digits, half and full width, with spaces or hyphens inside a run.
const DIGIT_RUN = /[0-9０-９](?:[0-9０-９ \-‐－]*[0-9０-９])?/gu;
const DIGIT = /[0-9０-９]/gu;
// 16+ characters of a base64, base64url, hex or JWT alphabet.
const TOKEN_CANDIDATE = /[A-Za-z0-9+/=_.-]{16,}/gu;
// EMAIL and HONORIFIC start only where their word starts (the lookbehind), and
// URL_IN_TEXT's scheme is bounded: an unanchored `[…]+` retried from every
// position of one long word is quadratic, and 100k characters took seconds.
const EMAIL =
  /(?<![^\s@"'<>()[\]{}、。,;:：])[^\s@"'<>()[\]{}、。,;:：]+@[^\s@"'<>()[\]{}、。,;:：]+\.[A-Za-z]{2,}/gu;
const HONORIFIC =
  /(?<![^\s、。,，.．:：|｜()（）[\]「」『』【】<>"'・/／])[^\s、。,，.．:：|｜()（）[\]「」『』【】<>"'・/／]+(様|さん)/gu;
const URL_IN_TEXT = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>`]+/giu;
// A query value left in text that is not an absolute URL (`/a?sid=…&pw=…`).
const QUERY_VALUE_IN_TEXT = /([?&;][A-Za-z0-9_.[\]-]{1,64}=)[^\s&;#"'<>]+/gu;
// An opening quote is excluded from its own body, so a run of unclosed
// openers fails at the next opener instead of rescanning to the line end.
const QUOTED = /"[^"\n]*"|'[^'\n]*'|`[^`\n]*`|\u201C[^\u201C\u201D\n]*\u201D|「[^「」\n]*」/gu;
const ELEMENT_PREVIEW = /<[^<>\n]*>/gu;
const CALL_LOG = /\bCall log:/u;

/**
 * Replaces each run of four or more digits (spaces and hyphens inside it
 * count as part of the run) with `**` and its last two digits: card and
 * account numbers, PINs and one-time codes all have four or more.
 */
function maskDigits(text: string, minDigits = 4): string {
  return text.replace(DIGIT_RUN, (run) => {
    const digits = run.match(DIGIT) ?? [];
    return digits.length >= minDigits ? `**${digits.slice(-2).join("")}` : run;
  });
}

// Path segments name provider screens (`dbca0100`, `BALINQ0301002B.do`), so a
// digit run inside a word is masked from seven digits on (an account or card
// number); a segment that is only a number is masked from four.
const NUMBER_SEGMENT = /^[0-9０-９ \-‐－]+$/u;
const PATH_DIGITS_IN_WORD = 7;

// A code's own identifiers (`transactions_http_500`, `ERR_HTTP2_PROTOCOL`)
// are words joined by `_` or `-`, which a random token almost never is.
const IDENTIFIER = /^(?:[a-z]+(?:[_-][a-z0-9]+)+|[A-Z]+(?:_[A-Z0-9]+)+)$/u;

/** Changes between upper case, lower case and digits, punctuation ignored. */
function classChanges(candidate: string): number {
  let changes = 0;
  let previous = "";
  for (const char of candidate) {
    const kind = /[A-Z]/u.test(char)
      ? "u"
      : /[a-z]/u.test(char)
        ? "l"
        : /[0-9]/u.test(char)
          ? "d"
          : "";
    if (kind === "") continue;
    if (previous !== "" && kind !== previous) changes += 1;
    previous = kind;
  }
  return changes;
}

function isTokenLike(candidate: string, pathSegment = false): boolean {
  if (IDENTIFIER.test(candidate)) return false;
  // In a URL path, a provider's screen or file name (`LOGBNK0000000B.do`,
  // `AIFDDT1meisai.smbc`) changes character class a few times, while a random
  // token changes it often or is plain hex.
  if (pathSegment && !/^[0-9a-f]+$/iu.test(candidate) && classChanges(candidate) < 5) return false;
  const letters = candidate.match(/[A-Za-z]/gu)?.length ?? 0;
  const digits = candidate.match(/[0-9]/gu)?.length ?? 0;
  return letters >= 2 && digits >= 2;
}

function maskTokens(text: string): string {
  return text.replace(TOKEN_CANDIDATE, (candidate) =>
    isTokenLike(candidate) ? TOKEN_MARK : candidate,
  );
}

function scrubSecrets(text: string, secrets: Iterable<string>): string {
  let result = text;
  // Longest first, so a secret that contains another is removed whole.
  const ordered = [...secrets]
    .filter((secret) => secret.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const secret of ordered) result = result.split(secret).join(SECRET_SENTINEL);
  return result;
}

function cap(text: string): string {
  const chars = Array.from(text);
  return chars.length > MAX_TEXT_LENGTH ? `${chars.slice(0, MAX_TEXT_LENGTH).join("")}…` : text;
}

/** One path segment, as a trace line may show it. */
// A digit run of up to nine between upper-case letters in one path segment is
// part of a provider's screen name (`BALINQ0301002B.do`), not a number; a card
// number (ten or more digits) is still masked.
const EMBEDDED_DIGITS = /^[A-Z]{3,}[0-9]{1,9}[A-Z][A-Za-z0-9]*(?:\.[A-Za-z0-9]{1,8})?$/u;

function containsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => secret.length >= 3 && text.includes(secret));
}

function redactSegment(raw: string, secrets: readonly string[]): string {
  // `;jsessionid=…` and any other matrix parameter.
  let segment = raw.split(";", 1)[0] ?? "";
  // ASP.NET cookieless session: `(S(…))`, `(A(…))`, `(F(…))`.
  segment = segment.replace(/\([A-Z]\([^()]*\)\)/gu, "");
  if (segment === "") return segment;
  if (containsSecret(segment, secrets)) return "*";
  if (segment.includes("%") || segment.includes("@")) return "*";
  if (/^[A-Za-z0-9+/=_.-]{16,}$/u.test(segment) && isTokenLike(segment, true)) return "*";
  if (EMBEDDED_DIGITS.test(segment)) return segment;
  return NUMBER_SEGMENT.test(segment)
    ? maskDigits(segment)
    : maskDigits(segment, PATH_DIGITS_IN_WORD);
}

/**
 * The host, path and query key names of a URL, with user and password, query
 * values and fragment dropped, matrix parameters and cookieless session
 * segments removed, a segment or key holding a registered secret dropped, and
 * numbers (a whole segment of four or more digits, seven or more inside a
 * word, none inside an upper-case screen name such as `BALINQ0301002B.do`)
 * and token-like segments masked. Returns
 * `undefined` for anything that does not parse as an absolute http(s) URL.
 */
export function redactUrl(
  input: unknown,
  base?: string,
  secrets: Iterable<string> = [],
): RedactedUrl | undefined {
  try {
    const href =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : typeof Request !== "undefined" && input instanceof Request
            ? input.url
            : undefined;
    if (href === undefined) return undefined;
    const url = base === undefined ? new URL(href) : new URL(href, base);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    const held = [...secrets];
    const path = cap(
      url.pathname
        .split("/")
        .map((segment) => redactSegment(segment, held))
        .join("/"),
    );
    // A key is provider text too: one holding a secret, a long digit run or a
    // token is dropped.
    const queryKeys = [...new Set([...url.searchParams.keys()])]
      .filter(
        (key) =>
          QUERY_KEY.test(key) &&
          !containsSecret(key, held) &&
          maskDigits(key, PATH_DIGITS_IN_WORD) === key &&
          !(key.length >= 16 && isTokenLike(key, true)),
      )
      .slice(0, 16);
    return { host: url.hostname.toLowerCase(), path, queryKeys };
  } catch {
    return undefined;
  }
}

export interface RedactTextOptions {
  /** Exception messages: first line only, quoted strings and `<…>` previews removed. */
  message?: boolean;
}

/**
 * Provider or exception text as a trace line may carry it. The order matters:
 * held secrets are removed by exact match before anything else can split
 * them; URLs are rewritten by `redactUrl`; the rest of the text has e-mail
 * addresses, names before 様/さん, tokens and digit runs masked; the result is
 * capped at `MAX_TEXT_LENGTH` characters. Returns `undefined` for an empty or
 * unreadable value.
 */
export function redactText(
  value: unknown,
  secrets: Iterable<string> = [],
  options: RedactTextOptions = {},
): string | undefined {
  try {
    if (typeof value !== "string") return undefined;
    let text = scrubSecrets(value, secrets);
    if (options.message) {
      const callLog = CALL_LOG.exec(text);
      if (callLog) text = text.slice(0, callLog.index);
      text = (text.split(/\r?\n/u, 1)[0] ?? "").replace(QUOTED, '"…"');
      text = text.replace(ELEMENT_PREVIEW, "<…>");
    }
    const parts: string[] = [];
    let last = 0;
    for (const match of text.matchAll(URL_IN_TEXT)) {
      parts.push(redactPlain(text.slice(last, match.index)));
      const url = redactUrl(match[0]);
      parts.push(url ? `${url.host}${url.path}` : "<url>");
      last = match.index + match[0].length;
    }
    parts.push(redactPlain(text.slice(last)));
    const result = cap(
      parts.join("").replace(/\s+/gu, " ").trim().split(SECRET_SENTINEL).join(SECRET_MARK),
    );
    return result === "" ? undefined : result;
  } catch {
    return undefined;
  }
}

function redactPlain(text: string): string {
  return maskDigits(
    maskTokens(
      text
        .replace(QUERY_VALUE_IN_TEXT, "$1*")
        .replace(EMAIL, EMAIL_MARK)
        .replace(HONORIFIC, (_match, suffix) => `<name>${suffix}`),
    ),
  );
}
