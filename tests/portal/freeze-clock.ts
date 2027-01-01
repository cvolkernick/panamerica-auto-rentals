import { mock } from "node:test";

/** Noon Eastern on 15 Dec 2026, inside the month used by the seeded portal fixtures. */
export const FROZEN_DECEMBER_2026 = "2026-12-15T17:00:00.000Z";

/** Pin Date so todayEastern() / currentMonthEastern() stay on the seeded month. */
export function freezeClock(iso = FROZEN_DECEMBER_2026): void {
  mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) });
}

export function unfreezeClock(): void {
  mock.timers.reset();
}
