/**
 * An owner's public display name (migration 0026): store, change log and the Account-page route.
 *
 *   GET /api/portal/account/public-name   { available, name, defaultName, effectiveName, blocked, href }
 *   PUT /api/portal/account/public-name   { name: string | null }  save a name, or null/"" to go back to the default
 *
 * Signed-in owner only, and always the session's own account. Validation is lib/portal/public-name.ts, the same function
 * the browser runs. Every change adds an append-only row to owner_public_name_events (old value, new value, actor, time)
 * in the same batch as the update; an unchanged save writes nothing. Read defensively: before 0026 there is no column,
 * so `available` is false, publishing is not open and a save answers 409 migration_pending.
 */
import { runBatch } from "./car-history";
import type { PortalD1 } from "./d1";
import { json, readJson, validationError } from "./http";
import { DISPLAY_NAME_BLOCKED_ERROR, effectiveDisplayName, isPublicSlug, partnersHref, validateDisplayName } from "./public-name";

export function isMissingPublicNameSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(no such (column|table):?\s*(\w+\.)?(public_display_name|public_slug|owner_public_name_events)|has no column named (public_display_name|public_slug))/i.test(
    message
  );
}

export type OwnerPublicNameView = {
  /** False before migration 0026. */
  available: boolean;
  /** The name the owner saved, or null. */
  name: string | null;
  /** What shows when nothing is saved: first name plus last initial. Null when the owner record gives no usable one. */
  defaultName: string | null;
  /** What shows publicly now, or null when nothing can (no usable name, or blocked). */
  effectiveName: string | null;
  blocked: boolean;
  /** /partners/#<stable slug> once the owner has a slug, else null. */
  href: string | null;
};

const UNAVAILABLE: OwnerPublicNameView = { available: false, name: null, defaultName: null, effectiveName: null, blocked: false, href: null };

export async function readOwnerPublicName(db: PortalD1, ownerId: number): Promise<OwnerPublicNameView> {
  try {
    const row = await db
      .prepare(`SELECT name, public_display_name, public_slug FROM owners WHERE id = ?`)
      .bind(ownerId)
      .first<{ name: string; public_display_name: string | null; public_slug: string | null }>();
    if (!row) return { ...UNAVAILABLE, available: true, blocked: true };
    const effective = effectiveDisplayName(row.name, row.public_display_name);
    return {
      available: true,
      name: effective.set,
      defaultName: effective.defaultName,
      effectiveName: effective.name,
      blocked: effective.blocked,
      href: effective.name && isPublicSlug(row.public_slug) ? partnersHref(row.public_slug) : null,
    };
  } catch (error) {
    if (isMissingPublicNameSchema(error)) return UNAVAILABLE;
    throw error;
  }
}

function newSlug(): string {
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  return `o${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Gives the owner a stable public slug if they have none yet (owners created after 0026). Null before 0026. */
export async function ensureOwnerPublicSlug(db: PortalD1, ownerId: number): Promise<string | null> {
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const row = await db.prepare(`SELECT public_slug FROM owners WHERE id = ?`).bind(ownerId).first<{ public_slug: string | null }>();
      if (!row) return null;
      if (isPublicSlug(row.public_slug)) return row.public_slug;
      try {
        await db.prepare(`UPDATE owners SET public_slug = ? WHERE id = ? AND (public_slug IS NULL OR public_slug = '')`).bind(newSlug(), ownerId).run();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/UNIQUE constraint failed/i.test(message)) throw error;
      }
    }
    return null;
  } catch (error) {
    if (isMissingPublicNameSchema(error)) return null;
    throw error;
  }
}

export type SetPublicNameResult =
  | { ok: true; view: OwnerPublicNameView; changed: boolean }
  | { ok: false; reason: "invalid"; error: string }
  | { ok: false; reason: "not_found" | "migration_pending" };

/** Save (or clear, with null or a blank string) the owner's own public name and log the change. */
export async function setOwnerPublicName(db: PortalD1, ownerId: number, raw: string | null, actorId: number): Promise<SetPublicNameResult> {
  const blank = raw === null || (typeof raw === "string" && raw.trim() === "");
  let next: string | null = null;
  if (!blank) {
    const checked = validateDisplayName(raw);
    if (!checked.ok) return { ok: false, reason: "invalid", error: checked.error };
    next = checked.value;
  }
  try {
    const row = await db
      .prepare(`SELECT name, public_display_name FROM owners WHERE id = ?`)
      .bind(ownerId)
      .first<{ name: string; public_display_name: string | null }>();
    if (!row) return { ok: false, reason: "not_found" };
    // The owner record is on the blocklist: no name can be saved, however innocent it looks.
    if (effectiveDisplayName(row.name, next).blocked) return { ok: false, reason: "invalid", error: DISPLAY_NAME_BLOCKED_ERROR };
    const old = row.public_display_name && row.public_display_name.trim() !== "" ? row.public_display_name : null;
    if (old === next) return { ok: true, view: await readOwnerPublicName(db, ownerId), changed: false };
    await ensureOwnerPublicSlug(db, ownerId);
    await runBatch(db, [
      db.prepare(`UPDATE owners SET public_display_name = ? WHERE id = ?`).bind(next, ownerId),
      db
        .prepare(`INSERT INTO owner_public_name_events (owner_id, actor_id, actor_role, old_name, new_name) VALUES (?, ?, 'owner', ?, ?)`)
        .bind(ownerId, actorId, old, next),
    ]);
    return { ok: true, view: await readOwnerPublicName(db, ownerId), changed: true };
  } catch (error) {
    if (isMissingPublicNameSchema(error)) return { ok: false, reason: "migration_pending" };
    throw error;
  }
}

export type OwnerPublishBlock = "blocked" | "no_name" | "unavailable" | null;

/**
 * Why this owner cannot publish, or null when they can: an effective public name (saved or default) that is not on the
 * blocklist, and migration 0026 applied. A blocked owner record or name always wins.
 */
export async function ownerPublishBlock(db: PortalD1, ownerId: number): Promise<OwnerPublishBlock> {
  const view = await readOwnerPublicName(db, ownerId);
  if (!view.available) return "unavailable";
  if (view.blocked) return "blocked";
  if (!view.effectiveName) return "no_name";
  return null;
}

/** Owner route for /api/portal/account/public-name. Returns null for any other path. */
export async function routeOwnerPublicName(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  ownerId: number
): Promise<Response | null> {
  if (path !== "/api/portal/account/public-name") return null;
  if (method !== "GET" && method !== "PUT") return json({ error: "method_not_allowed" }, 405, { allow: "GET, PUT" });
  if (method === "GET") return json(await readOwnerPublicName(db, ownerId));
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const value = body.value as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value) || !("name" in value)) {
    return validationError({ name: "Send a name, or null to use the default." });
  }
  const name = (value as { name: unknown }).name;
  if (name !== null && typeof name !== "string") return validationError({ name: "Send a name, or null to use the default." });
  const saved = await setOwnerPublicName(db, ownerId, name, ownerId);
  if (!saved.ok) {
    if (saved.reason === "invalid") return validationError({ name: saved.error });
    if (saved.reason === "not_found") return json({ error: "not_found" }, 404);
    return json({ error: "conflict", reason: "migration_pending" }, 409);
  }
  return json({ ...saved.view, changed: saved.changed });
}
