/** Browser path for /admin/managers/<id>/. The static shell is /admin/managers/. */

export function managerLedgerHref(id: number, month?: string): string {
  const path = `/admin/managers/${id}/`;
  return month ? `${path}?month=${encodeURIComponent(month)}` : path;
}

export type ManagerPathTarget = "list" | "not-found" | { id: number };

/** List, one manager's report, or a path that is not a manager id. */
export function managerPathTarget(pathname: string): ManagerPathTarget {
  const trimmed = pathname.replace(/\/+$/, "") || "/";
  if (trimmed === "/admin/managers") return "list";
  const prefix = "/admin/managers/";
  if (!trimmed.startsWith(prefix)) return "list";
  const raw = trimmed.slice(prefix.length);
  if (!raw || raw.includes("/")) return "not-found";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return "not-found";
  }
  if (!/^[1-9]\d*$/.test(decoded)) return "not-found";
  const id = Number(decoded);
  return Number.isSafeInteger(id) ? { id } : "not-found";
}
