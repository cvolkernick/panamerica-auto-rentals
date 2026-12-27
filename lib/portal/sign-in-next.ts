import { signInRoute, type PortalRoleFlags, type SignInRoute } from "./destinations";

const MAX_NEXT_LENGTH = 1024;
const ALLOWED_PREFIXES = ["/owner", "/manager", "/admin", "/maintenance"] as const;

/**
 * Safe `next` after sign-in: same-origin relative path + query only.
 * Rejects protocol-relative URLs, schemes, backslashes, and encoded variants
 * of those. After normalizing `.` / `..`, the path must be under /owner/,
 * /manager/, /admin/, or /maintenance/ (invite pages excluded).
 */
export function safeSignInNext(raw: string | null | undefined): string | null {
  if (raw == null || raw === "") return null;
  if (raw.length > MAX_NEXT_LENGTH) return null;
  if (/[\0\r\n\\]/.test(raw)) return null;

  let value = raw;
  for (let i = 0; i < 5; i++) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (decoded === value) break;
    value = decoded;
    if (value.length > MAX_NEXT_LENGTH) return null;
  }

  if (/[\0\r\n\\]/.test(value)) return null;
  const noHash = value.split("#")[0] ?? value;
  if (!noHash.startsWith("/") || noHash.startsWith("//")) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(noHash)) return null;

  const q = noHash.indexOf("?");
  const pathname = q === -1 ? noHash : noHash.slice(0, q);
  const search = q === -1 ? "" : noHash.slice(q);
  if (!pathname.startsWith("/") || pathname.startsWith("//")) return null;
  if (/[\0\r\n\\\s]/.test(pathname)) return null;
  if (search && (!search.startsWith("?") || /[\0\r\n\\]/.test(search))) return null;

  const normalized = normalizePath(pathname);
  if (!normalized || !isAllowedNextPath(normalized)) return null;
  return `${normalized}${search}`;
}

/** Resolve `.` and `..`. Returns null if the path climbs above the root. */
export function normalizePath(pathname: string): string | null {
  const trailing = pathname.endsWith("/") && pathname !== "/";
  const parts: string[] = [];
  for (const part of pathname.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (parts.length === 0) return "/";
  return `/${parts.join("/")}${trailing ? "/" : ""}`;
}

export function isOwnerInvitePath(pathname: string): boolean {
  const path = pathname.toLowerCase();
  return path === "/owner/invite" || path.startsWith("/owner/invite/");
}

/** /owner and /owner/* pages that require a session. Invite acceptance stays public. */
export function isProtectedOwnerPath(pathname: string): boolean {
  const path = pathname.toLowerCase();
  if (isOwnerInvitePath(path)) return false;
  return path === "/owner" || path.startsWith("/owner/");
}

export function isAllowedNextPath(pathname: string): boolean {
  const path = pathname.toLowerCase().replace(/\/+$/, "") || "/";
  if (path === "/owner/invite" || path === "/manager/invite") return false;
  return ALLOWED_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function nextAllowedForRoles(next: string, roles: PortalRoleFlags | null | undefined): boolean {
  const path = (next.split("?")[0] ?? next).toLowerCase().replace(/\/+$/, "") || "/";
  if (path === "/owner" || path.startsWith("/owner/")) return roles?.owner === true;
  if (path === "/manager" || path.startsWith("/manager/")) return roles?.manager === true;
  if (path === "/admin" || path.startsWith("/admin/")) return roles?.admin === true;
  // Canonical maintenance item links (/maintenance/?item=<id>) forward by role on that page.
  if (path === "/maintenance" || path.startsWith("/maintenance/")) {
    return roles?.admin === true || roles?.manager === true;
  }
  return false;
}

/**
 * After login, honor a safe `next` the account is allowed to see.
 * Otherwise keep the usual role landing (admin → /admin/, chooser, etc.).
 */
export function signInRouteWithNext(
  roles: PortalRoleFlags | null | undefined,
  nextRaw: string | null | undefined
): SignInRoute {
  const next = safeSignInNext(nextRaw);
  if (next && nextAllowedForRoles(next, roles)) return { kind: "redirect", href: next };
  return signInRoute(roles);
}

/** `/sign-in/?next=` for a same-origin path + query (already known to be our page). */
export function signInHrefFor(pathAndQuery: string): string {
  return `/sign-in/?next=${encodeURIComponent(pathAndQuery)}`;
}

export function currentSignInHref(): string {
  return signInHrefFor(`${window.location.pathname}${window.location.search}`);
}

export function signInRedirectResponse(request: Request): Response {
  const url = new URL(request.url);
  const location = new URL(signInHrefFor(`${url.pathname}${url.search}`), url);
  return new Response(null, {
    status: 302,
    headers: {
      location: location.toString(),
      "cache-control": "no-store",
    },
  });
}
