import { sha256Hex } from "./codec";
import { getOwnerById, getSessionByHash } from "./db";
import type { PortalEnv } from "./env";
import { devAuthEmail } from "./hosts";
import { isProtectedOwnerPath, signInRedirectResponse } from "./sign-in-next";
import { readCookie, SESSION_COOKIE } from "./session";

/**
 * 302 signed-out visitors of /owner/* pages to /sign-in/?next=...
 * Leaves /api/* (401 JSON) and /owner/invite/ alone. A missing cookie
 * redirects immediately; a presented cookie is checked against D1.
 * When D1 is unavailable, a presented cookie is left to the page (client
 * fallback) rather than bouncing a possibly valid session.
 */
export async function ownerSignedOutRedirect(
  request: Request,
  env?: PortalEnv,
  now = new Date()
): Promise<Response | null> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  const path = url.pathname;
  if (path === "/api" || path.startsWith("/api/")) return null;
  if (!isProtectedOwnerPath(path)) return null;
  if (env && devAuthEmail(request, env)) return null;

  const token = readCookie(request, SESSION_COOKIE);
  if (!token) return signInRedirectResponse(request);

  const db = env?.DB;
  if (!db) return null;

  // A D1 failure must not turn every /owner page into a 500: fall through to the page (client gate).
  try {
    const session = await getSessionByHash(db, await sha256Hex(token));
    const nowIso = now.toISOString();
    if (!session || session.expires_at <= nowIso) return signInRedirectResponse(request);
    const owner = await getOwnerById(db, Number(session.owner_id));
    if (!owner) return signInRedirectResponse(request);
    return null;
  } catch {
    return null;
  }
}
