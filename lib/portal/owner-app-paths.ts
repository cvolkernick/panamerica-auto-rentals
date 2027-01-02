/**
 * Owner portal v1 pages (Chris's mockup layout). These render full screen with their own sidebar,
 * so the public site header and footer are left off on them. /owner/ is the Overview (go-live).
 * Classic phone, SMS consent, W-9, purchase price, VIN and statement history live at /owner/account/.
 * /owner/statement/ (printable) and /owner/invite/ keep the public chrome.
 */
export const OWNER_APP_PATHS = [
  "/owner/overview",
  "/owner/earnings",
  "/owner/expenses",
  "/owner/utilization",
  "/owner/vehicle",
  "/owner/approvals",
  "/owner/account",
] as const;

export function isOwnerAppPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/owner") return true;
  return OWNER_APP_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** Month from a ?month=YYYY-MM query value, or null when absent or malformed. */
export function monthFromQuery(value: string | null | undefined): string | null {
  return value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : null;
}

/** Car id from a ?car= query value, or null when absent or malformed. */
export function carFromQuery(value: string | null | undefined): number | null {
  if (!value || !/^[1-9]\d{0,9}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/** Link to an owner app page that keeps the selected month (and car, for the vehicle page). */
export function ownerHref(path: string, month: string | null, car?: number | null): string {
  const params = new URLSearchParams();
  if (car) params.set("car", String(car));
  if (month) params.set("month", month);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
