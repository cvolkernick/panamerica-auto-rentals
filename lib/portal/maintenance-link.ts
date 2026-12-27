/**
 * Shareable maintenance item links.
 *
 * One canonical link per item: /maintenance/?item=<id> (static export, trailing slash).
 * The /maintenance/ page is a dispatcher: it checks the session and sends admins to
 * /admin/maintenance/?item=<id> and managers to /manager/?item=<id>. It never loads
 * maintenance data itself, so the link reveals nothing to anyone who is not signed in
 * or not allowed to see the item. Authorization stays with the existing
 * GET /api/portal/admin/maintenance/:id and GET /api/portal/manager/maintenance/:id.
 */

/** Same message everywhere an item cannot be opened, so it never says whether the item exists. */
export const MAINTENANCE_LINK_UNAVAILABLE = "This maintenance item isn't available.";

export const MAINTENANCE_LINK_PATH = "/maintenance/";

/** Largest id the maintenance API routes accept (they match [1-9]\d* and must stay a safe integer). */
const MAX_ITEM_ID = Number.MAX_SAFE_INTEGER;

/**
 * Strict positive-integer item id. Accepts only ASCII digits with no leading zero,
 * so "0", "-1", "1.5", " 1", "1e3", "+1", "01", "" and values above 2^53-1 are rejected.
 */
export function parseMaintenanceItemId(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== "string") return null;
  if (!/^[1-9]\d{0,15}$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_ITEM_ID) return null;
  return value;
}

/** Reads `item` from a query string ("?item=45" or "item=45"). Missing or repeated values are invalid. */
export function maintenanceItemIdFromSearch(search: string | null | undefined): number | null {
  if (!search) return null;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const values = params.getAll("item");
  if (values.length !== 1) return null;
  return parseMaintenanceItemId(values[0]);
}

/** True when the query string carries an `item` parameter at all (valid or not). */
export function hasMaintenanceItemParam(search: string | null | undefined): boolean {
  if (!search) return false;
  return new URLSearchParams(search.startsWith("?") ? search.slice(1) : search).has("item");
}

/** Relative canonical path, e.g. /maintenance/?item=45. */
export function maintenanceItemPath(id: number): string {
  const parsed = parseMaintenanceItemId(id);
  if (parsed === null) throw new Error("maintenance item id must be a positive integer");
  return `${MAINTENANCE_LINK_PATH}?item=${parsed}`;
}

/** Absolute canonical link on the given origin, e.g. https://www.panamericafleet.com/maintenance/?item=45. */
export function maintenanceItemUrl(origin: string, id: number): string {
  return `${origin.replace(/\/+$/, "")}${maintenanceItemPath(id)}`;
}

export function adminMaintenanceItemPath(id: number): string {
  return `/admin/maintenance/?item=${parseMaintenanceItemId(id)}`;
}

export function managerMaintenanceItemPath(id: number): string {
  return `/manager/?item=${parseMaintenanceItemId(id)}`;
}

export type MaintenanceLinkRoles = { admin?: boolean; manager?: boolean; owner?: boolean } | null | undefined;

export type MaintenanceLinkDecision =
  | { kind: "sign-in"; href: string }
  | { kind: "redirect"; href: string; target: "admin" | "manager" }
  | { kind: "unavailable" }
  | { kind: "error" };

/**
 * Where /maintenance/?item=<id> sends the visitor.
 * - signed out (401): /sign-in/?next=<canonical link>, or plain /sign-in/ when the id is invalid
 * - admin (including admin + manager): /admin/maintenance/?item=<id>
 * - manager (not admin): /manager/?item=<id>
 * - owner-only, no portal role, or invalid/missing id: generic notice
 * - anything else (network failure, 5xx): retry notice
 */
export function maintenanceLinkDecision(input: {
  itemId: number | null;
  status: number;
  ok: boolean;
  network?: boolean;
  roles?: MaintenanceLinkRoles;
}): MaintenanceLinkDecision {
  const { itemId } = input;
  if (input.network) return { kind: "error" };
  if (input.status === 401) {
    if (itemId === null) return { kind: "sign-in", href: "/sign-in/" };
    return { kind: "sign-in", href: `/sign-in/?next=${encodeURIComponent(maintenanceItemPath(itemId))}` };
  }
  if (input.status === 403) return { kind: "unavailable" };
  if (!input.ok) return { kind: "error" };
  if (itemId === null) return { kind: "unavailable" };
  if (input.roles?.admin === true) return { kind: "redirect", href: adminMaintenanceItemPath(itemId), target: "admin" };
  if (input.roles?.manager === true) return { kind: "redirect", href: managerMaintenanceItemPath(itemId), target: "manager" };
  return { kind: "unavailable" };
}

/** Copies text to the clipboard; falls back to a hidden textarea when the async clipboard is unavailable. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to the legacy path
  }
  try {
    if (typeof document === "undefined") return false;
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
