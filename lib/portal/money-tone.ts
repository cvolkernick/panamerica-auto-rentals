/**
 * Uniform money color for share / net / amount-due / adjustment figures (Chris 2026-12-09, after #106):
 * positive is the statement green (text-green, #22c55e), negative is red (text-red), zero stays the
 * neutral text color of its surroundings. Not for revenue, gross, expenses, fees or counts.
 *
 * "neutral" is the class the element used before, so zero looks exactly as it did.
 */
export function moneyToneClass(cents: number | null | undefined, neutral = "text-white"): string {
  if (cents === null || cents === undefined || cents === 0) return neutral;
  return cents > 0 ? "text-green" : "text-red";
}
