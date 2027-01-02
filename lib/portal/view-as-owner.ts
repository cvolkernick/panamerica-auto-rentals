import { getOwnerById, ownerJson } from "./db";
import type { PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { forbidden, json } from "./http";
import type { OwnerJson } from "./types";

/**
 * Admin "View as owner" preview (read-only).
 *
 * An admin opens /owner/?ownerId=<id>; the owner pages pass that ownerId on every /api/portal read.
 * The override is honored only when the session's account is an admin (checked here from the
 * authenticated session row, never from a client flag), and only on GET/HEAD reads of owner data.
 * - no ownerId: no change (the session account's own data).
 * - non-admin passing another account's id: 403 (own id is a no-op).
 * - malformed id: 400. Unknown id (admin): 404.
 * - any non-GET/HEAD request carrying ownerId: 403, so the preview can never write.
 */
export type ViewAsResolution =
  | { kind: "none" }
  | { kind: "preview"; owner: OwnerJson }
  | { kind: "error"; response: Response };

export const VIEW_AS_PARAM = "ownerId";

const OWNER_ID_RE = /^[1-9]\d{0,9}$/;

/** Paths whose reads are scoped to the session owner and therefore support the admin preview. */
export function isOwnerScopedReadPath(path: string): boolean {
  if (path === "/api/portal/session" || path === "/api/portal/cars" || path === "/api/portal/w9" || path === "/api/portal/w9-gate") return true;
  if (path === "/api/portal/account/public-name") return true;
  if (path === "/api/portal/account/sms" || path === "/api/portal/account/sms/opt-out") return true;
  if (path.startsWith("/api/portal/fleet/")) return true;
  if (path.startsWith("/api/portal/owner/")) return true;
  if (/^\/api\/portal\/cars\/[1-9]\d*(\/(detail|statement|report|archive|expenses|listing|my-costs(\/.*)?)?)?$/.test(path)) return true;
  return false;
}

/** Owner mutation paths: any write here that carries ownerId is refused. */
function isOwnerMutationPath(path: string): boolean {
  return isOwnerScopedReadPath(path) || path === "/api/portal/logout";
}

export async function resolveViewAs(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  auth: { owner: OwnerJson },
  path: string,
  method: string
): Promise<ViewAsResolution> {
  const url = new URL(request.url);
  if (!url.searchParams.has(VIEW_AS_PARAM)) return { kind: "none" };
  const read = method === "GET" || method === "HEAD";
  const adminRoute = path.startsWith("/api/portal/admin/") || path.startsWith("/api/portal/manager");
  if (adminRoute) return { kind: "none" };

  if (!read) {
    if (!isOwnerMutationPath(path)) return { kind: "none" };
    return { kind: "error", response: forbidden("view_as_read_only") };
  }
  if (!isOwnerScopedReadPath(path)) return { kind: "none" };

  const raw = (url.searchParams.get(VIEW_AS_PARAM) ?? "").trim();
  if (!OWNER_ID_RE.test(raw)) {
    return { kind: "error", response: json({ error: "validation", reason: "invalid_owner_id" }, 400) };
  }
  const targetId = Number(raw);
  if (!auth.owner.isAdmin) {
    if (targetId === auth.owner.id) return { kind: "none" };
    return { kind: "error", response: forbidden("view_as_admin_only") };
  }
  if (targetId === auth.owner.id) {
    return { kind: "preview", owner: auth.owner };
  }
  const row = await getOwnerById(db, targetId);
  if (!row) return { kind: "error", response: json({ error: "not_found" }, 404) };
  return { kind: "preview", owner: ownerJson(row, env) };
}
