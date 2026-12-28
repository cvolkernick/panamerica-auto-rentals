/**
 * Client helpers for the admin "View as owner" preview. The preview is active on any /owner/ page
 * whose URL carries ?ownerId=<id>. The server decides whether the caller may use it (admins only);
 * these helpers only keep the scope on links and reads and keep the preview read-only in the UI.
 */
export const VIEW_AS_PARAM = "ownerId";

const OWNER_ID_RE = /^[1-9]\d{0,9}$/;

export function isOwnerPagePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === "/owner" || pathname.startsWith("/owner/");
}

/** The previewed owner id from a page location, or null when not previewing. */
export function previewOwnerIdFrom(pathname: string | null | undefined, search: string | null | undefined): string | null {
  if (!isOwnerPagePath(pathname)) return null;
  const raw = new URLSearchParams(search ?? "").get(VIEW_AS_PARAM);
  return raw && OWNER_ID_RE.test(raw) ? raw : null;
}

/** Current preview owner id in the browser, or null (also null during static prerender). */
export function currentPreviewOwnerId(): string | null {
  if (typeof window === "undefined") return null;
  return previewOwnerIdFrom(window.location.pathname, window.location.search);
}

function splitHash(href: string): [string, string] {
  const i = href.indexOf("#");
  return i === -1 ? [href, ""] : [href.slice(0, i), href.slice(i)];
}

/**
 * Adds ownerId to an internal /owner/ link or an owner /api/portal/ read link (statement archive CSV,
 * receipts). Other links (/, /admin/, external) are returned unchanged.
 */
export function withPreviewOwnerId(href: string, ownerId: string | null): string {
  if (!ownerId || !href) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) return href;
  const [pathAndQuery, hash] = splitHash(href);
  const q = pathAndQuery.indexOf("?");
  const path = q === -1 ? pathAndQuery : pathAndQuery.slice(0, q);
  const ownerLink = isOwnerPagePath(path);
  const apiRead = path.startsWith("/api/portal/") && !path.startsWith("/api/portal/admin/");
  if (!ownerLink && !apiRead) return href;
  const params = new URLSearchParams(q === -1 ? "" : pathAndQuery.slice(q + 1));
  if (params.get(VIEW_AS_PARAM) === ownerId) return href;
  params.set(VIEW_AS_PARAM, ownerId);
  return path + "?" + params.toString() + hash;
}

/** Owner API reads that should carry the preview ownerId. */
export function isOwnerApiRead(path: string): boolean {
  const clean = path.split("?")[0].split("#")[0];
  return clean.startsWith("/api/portal/") && !clean.startsWith("/api/portal/admin/") && !clean.startsWith("/api/portal/manager");
}

/** Adds ownerId to a GET path made from an /owner/ preview page. */
export function previewApiPath(path: string, ownerId: string | null): string {
  if (!ownerId || !isOwnerApiRead(path)) return path;
  return withPreviewOwnerId(path.startsWith("/") ? path : "/" + path, ownerId);
}

export function previewBannerText(name: string | null | undefined): string {
  const who = (name ?? "").trim() || "owner";
  return "Viewing as " + who + " (read-only)";
}
