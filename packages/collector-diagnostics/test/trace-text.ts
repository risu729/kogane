/**
 * Trace lines as one text, without the two fields that chance decides: the
 * random `invocation` (six hex digits) and the measured `durationMs`. A check
 * that a short amount such as `1200` is absent would otherwise fail now and
 * then. Every other field stays, so a value logged anywhere else is still seen.
 * The lines may also be the calls of a console mock as one JSON text.
 */
const CHANCE = /"invocation\\?":\\?"[0-9a-f]{6}\\?"|"durationMs\\?":\d+/gu;

export function traceText(lines: readonly string[]): string {
  return lines.join("\n").replace(CHANCE, "");
}
