/**
 * The public Partners-page owner list, as data. The site is a static export, so the page fetches
 * GET /api/public/partners and renders one card per owner, which returns only { slug, name, partner } per owner:
 *   - name: the public display name the owner set on their portal Account page, exactly as saved. An owner with no saved
 *     name is not in the list. No legal name, email, username or initial-based default ever stands in;
 *   - slug: a random, stable anchor (id of the card, target of the Marketplace "Listed by" link);
 *   - partner: the key of the static card the owner is mapped to ("vivek"), or null for a plain card.
 *
 * Nothing else leaves: no ids, no emails, no legal names, no car data. This file never sees the owner record; it only
 * validates what the loader hands it. A test pins the field set and a lint keeps owners.name out of every public file.
 */
import { isPublicSlug, validateDisplayName } from "../portal/public-name";

/** Static Partners entries that are portal-owner accounts: they keep their cars and notes. SafeWheels and AtlasGO stay static. */
export const PARTNER_OWNER_KEYS = ["mike-volkernick", "vivek"] as const;
export type PartnerOwnerKey = (typeof PARTNER_OWNER_KEYS)[number];

export const PARTNER_OWNER_FIELDS = ["slug", "name", "partner"] as const;

/** One owner after the loader: the saved public display name and the stable public slug. */
export type PartnerOwnerRow = {
  public_slug: string;
  listed_by_name: string;
  partner_key: string | null;
};

export type PartnerOwner = {
  slug: string;
  name: string;
  partner: PartnerOwnerKey | null;
};
export type PartnerOwnersResponse = { owners: PartnerOwner[] };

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
    });
    if (out.length >= max) break;
  }
  return out;
}
