/**
 * Owner ROI from a car's lifetime statement net and an optional purchase price.
 *
 * ROI = lifetime net earnings / purchase price.
 * Lifetime net is the per-car statement's running car net through the latest
 * counted month: rental income minus expenses minus the Panamerica management
 * fee. That statement is built without payouts, so a payout is not subtracted.
 * The net report line "net before fee" is a different number and is not used.
 * Resale value is not part of the figure.
 *
 * A missing or non-positive purchase price means there is no ROI.
 */

export type CarRoi = {
  lifetimeNetCents: number;
  purchasePriceCents: number;
  /** lifetimeNetCents / purchasePriceCents. */
  ratio: number;
  /** One decimal percentage, half away from zero. Example: "20.0%". */
  percentLabel: string;
  /** First day that counts toward the net. */
  ledgerStartDate: string;
  /** Says the window starts when the portal counts the car, not at purchase, and excludes resale. */
  label: string;
};

/** Running car net through the latest counted month. Empty history is zero. */
export function lifetimeStatementNetCents(
  statements: readonly { closingBalanceCents: number }[]
): number {
  const last = statements[statements.length - 1];
  return last ? last.closingBalanceCents : 0;
}

/**
 * Percentage in tenths (20.0% is 200), half away from zero.
 * Integer math so a half tenth rounds away from zero on both signs.
 */
export function roiPercentTenths(lifetimeNetCents: number, purchasePriceCents: number): number {
  if (
    !Number.isSafeInteger(lifetimeNetCents) ||
    !Number.isSafeInteger(purchasePriceCents) ||
    purchasePriceCents <= 0
  ) {
    throw new Error("roi needs integer cents and a positive purchase price");
  }
  const negative = lifetimeNetCents < 0;
  const abs = BigInt(Math.abs(lifetimeNetCents));
  const price = BigInt(purchasePriceCents);
  const tenths = Number((abs * BigInt(2000) + price) / (BigInt(2) * price));
  return negative ? -tenths : tenths;
}

export function formatRoiPercent(lifetimeNetCents: number, purchasePriceCents: number): string {
  const tenths = roiPercentTenths(lifetimeNetCents, purchasePriceCents);
  const negative = tenths < 0;
  const absolute = Math.abs(tenths);
  const whole = Math.floor(absolute / 10);
  const fraction = absolute % 10;
  const body = `${whole.toLocaleString("en-US")}.${fraction}%`;
  return negative ? `-${body}` : body;
}

export function formatLongDate(iso: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return iso;
  }
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(date);
}

export function roiWindowLabel(ledgerStartDate: string): string {
  const start = formatLongDate(ledgerStartDate);
  return `Since ${start}, when the portal started counting this car. That can be later than the day you bought it. ROI equals lifetime net earnings divided by the purchase price. Lifetime net is rental income, minus expenses, minus the Panamerica management fee, and it does not subtract payouts. Resale value is not included.`;
}

/** ROI for a positive purchase price. Callers pass null through as no ROI. */
export function buildCarRoi(
  lifetimeNetCents: number,
  purchasePriceCents: number,
  ledgerStartDate: string
): CarRoi {
  return {
    lifetimeNetCents,
    purchasePriceCents,
    ratio: lifetimeNetCents / purchasePriceCents,
    percentLabel: formatRoiPercent(lifetimeNetCents, purchasePriceCents),
    ledgerStartDate,
    label: roiWindowLabel(ledgerStartDate),
  };
}
