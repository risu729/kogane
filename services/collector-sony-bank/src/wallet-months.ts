// The terminal declares one inclusive WALLET range. Every month between
// its endpoints must occur exactly once, even across a year boundary.
export function contiguousWalletMonths(keys: readonly string[]): boolean {
  if (keys.length < 1 || keys.length > 15) return false;
  const months = new Set<number>();
  for (const key of keys) {
    if (!/^\d{4}(?:0[1-9]|1[0-2])$/u.test(key)) return false;
    months.add(Number(key.slice(0, 4)) * 12 + Number(key.slice(4)));
  }
  return (
    months.size === keys.length && Math.max(...months) - Math.min(...months) + 1 === keys.length
  );
}
