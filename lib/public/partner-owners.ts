/**
 * The public Partners-page overlay, as data (Chris 2026-12-07 4:19 AM ET: owner names are uniform across the whole
 * public site). Anywhere a portal owner's name shows publicly it is that owner's public name: the name they set on their
 * Account page, else first name plus last initial. The site is a static export, so the page ships a safe fallback name and
 * replaces it client-side from GET /api/public/partners, which returns only { slug, name, partner, cars } per owner.
 *
 * Two kinds of entry come back:
 *   - an owner mapped to a static Partners entry (the mapping lives server-side in lib/portal/partner-owner-rows.ts and
 *     is named here only by its public key, for example "vivek"): always included, they are on /partners/ today;
 *   - an owner with a live Marketplace listing who is NOT on /partners/ today: included only while MARKETPLACE_PUBLIC is
 *     "1" and only while the listing is live, so the card's "Listed by" link has a real anchor target (id = slug).
 *
 * Nothing else leaves: no ids, no emails, no legal names. cars holds only fleet slugs of the owner's active cars that
 * are on the public /fleet/ page (see lib/public/partner-cars.ts). This file never sees the owner record; it only
 * validates what the loader hands it. A test pins the field set and a lint keeps owners.name out of every public file.
 */
import { isPublicSlug, validateDisplayName } from "../portal/public-name";

/** Static Partners entries that are portal-owner accounts. Entries not listed here (SafeWheels) stay static. */
export const PARTNER_OWNER_KEYS = ["mike-volkernick", "vivek"] as const;
export type PartnerOwnerKey = (typeof PARTNER_OWNER_KEYS)[number];

export const PARTNER_OWNER_FIELDS = ["slug", "name", "partner", "cars"] as const;

/** One owner after the loader: the effective public name (already resolved) and the stable public slug. */
export type PartnerOwnerRow = {
  public_slug: string;
  listed_by_name: string;
  partner_key: string | null;
  /** Server-side only (owners.id). Used to attach public fleet cars; never part of the response. */
  account?: number;
};

export type PartnerOwner = {
  slug: string;
  name: string;
  partner: PartnerOwnerKey | null;
  /**
   * Fleet slugs of this owner's active cars that are on the public /fleet/ page, in fleet-page order. Empty when the
   * owner has no car on the public fleet. Only slugs from data/fleet.ts: the page looks up the public name and photo.
   */
  cars: string[];
};
/**
 * "ok": every owner's cars list is known. "failed": the car lookup failed (or no DB is bound), so an empty cars list
 * does not mean "no public cars".
 */
export type CarsLookup = "ok" | "failed";
export type PartnerOwnersResponse = { owners: PartnerOwner[]; carsLookup: CarsLookup };

export const PARTNER_OWNERS_MAX = 80;

export function isPartnerOwnerKey(value: unknown): value is PartnerOwnerKey {
  return (
    typeof value === "string" &&
    (PARTNER_OWNER_KEYS as readonly string[]).includes(value)
  );
}

/** Validated, de-duplicated by slug (the first row wins, so mapped owners listed first keep their partner key). */
export function buildPartnerOwners(
  rows: readonly PartnerOwnerRow[],
  max: number = PARTNER_OWNERS_MAX,
): PartnerOwner[] {
  const seen = new Set<string>();
  const out: PartnerOwner[] = [];
  for (const row of rows) {
    if (!isPublicSlug(row.public_slug) || seen.has(row.public_slug)) continue;
    const name = validateDisplayName(row.listed_by_name);
    if (!name.ok) continue;
    seen.add(row.public_slug);
    out.push({
      slug: row.public_slug,
      name: name.value,
      partner: isPartnerOwnerKey(row.partner_key) ? row.partner_key : null,
      cars: [],
    });
    if (out.length >= max) break;
  }
  return out;
}
