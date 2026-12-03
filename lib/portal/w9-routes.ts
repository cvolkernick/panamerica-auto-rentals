/**
 * W-9 routes (docs/w9.md). Cookie session + CSRF like every other portal write (the handler runs
 * requireCsrf before these). The tax ID is never logged and never appears in a list response.
 *
 *   GET  /api/portal/w9                 this account's W-9, tax ID masked to the last 4
 *   PUT  /api/portal/w9                 submit or replace this account's W-9
 *   GET  /api/portal/admin/w9           admin: every account and whether a W-9 is on file
 *   GET  /api/portal/admin/w9/:id       admin: one account's full W-9, tax ID included
 */
import { getOwnerById, listOwners, ownerJson } from "./db";
import type { PortalD1 } from "./d1";
import type { PortalEnv } from "./env";
import { json, readJson, validationError } from "./http";
import { accountRoleMap } from "./owner-role";
import { formatTin, parseW9Submission, type W9AdminDetailJson, type W9AdminListRow } from "./w9";
import { importW9Key } from "./w9-crypto";
import { getW9Row, listW9Status, openW9, saveW9, w9SelfJson } from "./w9-store";

export const W9_SELF_PATH = "/api/portal/w9";
const ADMIN_LIST_PATH = "/api/portal/admin/w9";
const ADMIN_DETAIL = /^\/api\/portal\/admin\/w9\/([1-9]\d{0,15})$/;

function unconfigured(): Response {
  return json({ error: "w9_unconfigured" }, 503);
}

function migrationPending(): Response {
  return json({ error: "conflict", reason: "migration_pending" }, 409);
}

function unreadable(): Response {
  return json({ error: "w9_unreadable" }, 500);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

/** This account's own W-9. accountId always comes from the session, never from the request. */
export async function routeSelfW9(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  method: string,
  accountId: number,
  now = new Date()
): Promise<Response> {
  if (method === "GET") {
    const row = await getW9Row(db, accountId);
    if (row === "migration_pending") return migrationPending();
    if (!row) return json({ w9: null });
    const key = await importW9Key(env.W9_ENCRYPTION_KEY);
    if (!key) return unconfigured();
    const payload = await openW9(key, row);
    if (!payload) return unreadable();
    return json({ w9: w9SelfJson(row, payload) });
  }
  if (method === "PUT") {
    const key = await importW9Key(env.W9_ENCRYPTION_KEY);
    if (!key) return unconfigured();
    const body = await readJson(request);
    if (!body.ok) return body.response;
    const parsed = parseW9Submission(body.value);
    if (!parsed.ok) return validationError(parsed.fields);
    const nowIso = now.toISOString();
    const saved = await saveW9(db, key, accountId, { ...parsed.value, certifiedAt: nowIso }, nowIso);
    if (saved === "migration_pending") return migrationPending();
    const row = await getW9Row(db, accountId);
    if (!row || row === "migration_pending") return json({ error: "server_error" }, 500);
    const payload = await openW9(key, row);
    if (!payload) return unreadable();
    return json({ w9: w9SelfJson(row, payload) });
  }
  return methodNotAllowed("GET, PUT");
}

/** Admin-only (the handler checks isAdmin first). Returns null when the path is not a W-9 route. */
export async function routeAdminW9(
  env: PortalEnv,
  db: PortalD1,
  path: string,
  method: string
): Promise<Response | null> {
  if (path === ADMIN_LIST_PATH) {
    if (method !== "GET") return methodNotAllowed("GET");
    const [owners, roles, status] = await Promise.all([listOwners(db), accountRoleMap(db), listW9Status(db)]);
    const pending = status === "migration_pending";
    const accounts: W9AdminListRow[] = owners.map((row) => {
      const owner = ownerJson(row, env);
      const flags = roles.get(owner.id) ?? { owner: true, manager: false };
      const form = pending ? undefined : status.get(owner.id);
      return {
        accountId: owner.id,
        name: owner.name,
        email: owner.email,
        roles: { ...flags, admin: owner.isAdmin },
        onFile: Boolean(form),
        tinType: form?.tin_type ?? null,
        tinLast4: form?.tin_last4 ?? null,
        submittedAt: form?.submitted_at ?? null,
        updatedAt: form?.updated_at ?? null,
      };
    });
    return json({ accounts, migrationPending: pending });
  }

  const detail = path.match(ADMIN_DETAIL);
  if (!detail) return null;
  if (method !== "GET") return methodNotAllowed("GET");
  const accountId = Number(detail[1]);
  if (!Number.isSafeInteger(accountId)) return json({ error: "not_found" }, 404);
  const account = await getOwnerById(db, accountId);
  if (!account) return json({ error: "not_found" }, 404);
  const row = await getW9Row(db, accountId);
  if (row === "migration_pending") return migrationPending();
  if (!row) return json({ error: "not_found", reason: "no_w9" }, 404);
  const key = await importW9Key(env.W9_ENCRYPTION_KEY);
  if (!key) return unconfigured();
  const payload = await openW9(key, row);
  if (!payload) return unreadable();
  const w9: W9AdminDetailJson = {
    ...w9SelfJson(row, payload),
    accountId,
    tin: payload.tin,
    tinFormatted: formatTin(row.tin_type, payload.tin),
  };
  return json({ w9, account: { id: accountId, name: account.name, email: account.email.trim().toLowerCase() } });
}
