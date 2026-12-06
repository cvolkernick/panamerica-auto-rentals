/**
 * Geometry for the owner overview "Revenue vs costs" chart: grouped bars (revenue, expenses +
 * fleet management) and an owner-share line, in a fixed viewBox. Pure, so it is unit-tested
 * without a browser. Negative owner share (a shortfall month) is drawn below a zero line.
 */
export type ChartPoint = {
  month: string;
  revenueCents: number;
  costsCents: number;
  ownerNetCents: number;
};

export const CHART = { width: 640, height: 260, left: 52, right: 12, top: 12, bottom: 30 } as const;

/** Smallest "nice" step (1, 2, 2.5, 5 x 10^n) giving at most 4 intervals above zero. */
export function niceStep(maxCents: number): number {
  if (maxCents <= 0) return 250_000; // $2,500 when there is nothing to show
  const raw = maxCents / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  for (const factor of [1, 2, 2.5, 5, 10]) {
    if (factor * power >= raw) return factor * power;
  }
  return 10 * power;
}

export function axisLabel(cents: number): string {
  const dollars = cents / 100;
  const sign = dollars < 0 ? "-" : "";
  const abs = Math.abs(dollars);
  if (abs >= 1000) return `${sign}$${Number((abs / 1000).toFixed(1))}k`;
  return `${sign}$${Math.round(abs)}`;
}

export function chartGeometry(points: readonly ChartPoint[]) {
  const max = Math.max(0, ...points.flatMap((p) => [p.revenueCents, p.costsCents, p.ownerNetCents]));
  const min = Math.min(0, ...points.map((p) => p.ownerNetCents));
  const step = niceStep(Math.max(max, -min));
  const top = Math.max(step, Math.ceil(max / step) * step);
  const bottom = min < 0 ? -Math.ceil(-min / step) * step : 0;
  const plotHeight = CHART.height - CHART.top - CHART.bottom;
  const plotWidth = CHART.width - CHART.left - CHART.right;
  const y = (cents: number) => CHART.top + ((top - cents) / (top - bottom)) * plotHeight;
  const ticks: number[] = [];
  for (let value = bottom; value <= top; value += step) ticks.push(value);
  const slot = points.length > 0 ? plotWidth / points.length : plotWidth;
  const barWidth = Math.min(28, slot / 4);
  const zero = y(0);
  const bar = (center: number, cents: number) => {
    const end = y(Math.max(0, cents));
    return { x: center, y: end, width: barWidth, height: Math.max(0, zero - end) };
  };
  return {
    ticks: ticks.map((value) => ({ value, y: y(value), label: axisLabel(value) })),
    zeroY: zero,
    groups: points.map((point, index) => {
      const center = CHART.left + slot * index + slot / 2;
      return {
        month: point.month,
        labelX: center,
        revenue: bar(center - barWidth - 2, point.revenueCents),
        costs: bar(center + 2, point.costsCents),
        net: { x: center, y: y(point.ownerNetCents) },
      };
    }),
  };
}
