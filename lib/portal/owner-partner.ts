/**
 * Which Partners-page entry an owner is (migration 0026, owners.partner_slug). Set by an admin only. The Marketplace
 * shows "Listed by <short name>" from it, and an owner without a valid entry cannot publish. The value must be a
 * `slug` in `fleetPartners` (lib/site.ts); anything else is refused on write and treated as "no entry" on read.
 * Read defensively: before 0026 there is no column and every owner reads as having no entry.
 */
import type { PortalD1 } from "./d1";
import { isPartnerSlug } from "../partners";
import { isBlockedPartner, isBlockedPartnerSlug } from "../partners-blocklist";
import { PARTNER_SLUG_BLOCKED_ERROR } from "./sale-listing-ui";

export function isMissingPartnerSlugColumn(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(no such column:?\s*(\w+\.)?partner_slug|has no column named partner_slug)/i.test(message);
}

/** The owner's valid Partners slug, or null (no entry, an unknown slug, a missing owner, or before 0026). */
export async function readOwnerPartnerSlug(db: PortalD1, ownerId: number): Promise<string | null> {
  try {
    const row = await db
      .prepare(`SELECT partner_slug, name FROM owners WHERE id = ?`)
      .bind(ownerId)
      .first<{ partner_slug: string | null; name: string }>();
    if (!row || isBlockedPartner(row.partner_slug, row.name)) return null;
    return isPartnerSlug(row.partner_slug) ? row.partner_slug : null;
  } catch (error) {
    if (isMissingPartnerSlugColumn(error)) return null;
    throw error;
  }
}

export function parsePartnerBody(body: unknown): { ok: true; slug: string | null } | { ok: false; fields: Record<string, string> } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, fields: { body: "Expected an object." } };
  const record = body as Record<string, unknown>;
  if (!("partnerSlug" in record)) return { ok: false, fields: { partnerSlug: "Send a Partners page slug, or null to clear it." } };
  if (record.partnerSlug === null) return { ok: true, slug: null };
  if (isBlockedPartnerSlug(record.partnerSlug)) {
    return { ok: false, fields: { partnerSlug: PARTNER_SLUG_BLOCKED_ERROR } };
  }
  if (!isPartnerSlug(record.partnerSlug)) {
    return { ok: false, fields: { partnerSlug: "That is not an entry on the Partners page." } };
  }
  return { ok: true, slug: record.partnerSlug };
}

export type SetPartnerResult =
  | { ok: true; partnerSlug: string | null }
  | { ok: false; reason: "not_found" | "migration_pending" | "taken" | "blocked" };

export async function setOwnerPartnerSlug(db: PortalD1, ownerId: number, slug: string | null): Promise<SetPartnerResult> {
  try {
    const exists = await db.prepare(`SELECT id FROM owners WHERE id = ?`).bind(ownerId).first<{ id: number }>();
    if (!exists) return { ok: false, reason: "not_found" };
    if (slug !== null && isBlockedPartnerSlug(slug)) return { ok: false, reason: "blocked" };
    await db.prepare(`UPDATE owners SET partner_slug = ? WHERE id = ?`).bind(slug, ownerId).run();
    return { ok: true, partnerSlug: slug };
  } catch (error) {
    if (isMissingPartnerSlugColumn(error)) return { ok: false, reason: "migration_pending" };
    const message = error instanceof Error ? error.message : String(error);
    if (/UNIQUE constraint failed:?\s*(main\.)?owners\.partner_slug/i.test(message)) return { ok: false, reason: "taken" };
    throw error;
  }
}


export type OwnerPublishBlock = "blocked" | "needs_partner" | null;

/** Why this owner cannot publish, or null when they can. A blocked name or slug always wins. */
export async function ownerPublishBlock(db: PortalD1, ownerId: number): Promise<OwnerPublishBlock> {
  try {
    const row = await db
      .prepare(`SELECT partner_slug, name FROM owners WHERE id = ?`)
      .bind(ownerId)
      .first<{ partner_slug: string | null; name: string }>();
    if (!row || isBlockedPartner(row.partner_slug, row.name)) return "blocked";
    if (!isPartnerSlug(row.partner_slug)) return "needs_partner";
    return null;
  } catch (error) {
    if (isMissingPartnerSlugColumn(error)) {
      const row = await db.prepare(`SELECT name FROM owners WHERE id = ?`).bind(ownerId).first<{ name: string }>();
      if (row && isBlockedPartner(undefined, row.name)) return "blocked";
      return "needs_partner";
    }
    throw error;
  }
}
