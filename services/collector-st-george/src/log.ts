/** One JSON line. A log that fails never changes a run. */
export function emitDiagnostic(level: "log" | "warn" | "error", record: object): void {
  try {
    console[level](JSON.stringify(record));
  } catch {
    /* Diagnostics are advisory. */
  }
}
