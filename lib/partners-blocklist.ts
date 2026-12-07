/**
 * Partners Panamerica does not work with. Marketplace listings, mappings, fixtures, screenshots and
 * previews never use these. A lint keeps the names in this file only (marketplace pages, components
 * and fixtures must not spell them). The public Partners page is unchanged in this PR.
 */
export const BLOCKED_PARTNER_SLUGS = ["safewheels"] as const;

/** Lower-case needles matched against a slug or a display name (contains, not exact). */
export const BLOCKED_NAME_NEEDLES = ["safewheels", "djahankhah"] as const;

/** A synthetic owner name tests can assign so they never spell a blocked name themselves. */
export const BLOCKED_OWNER_NAME_FIXTURE = `Fixture ${BLOCKED_NAME_NEEDLES[1]}`;

export function isBlockedPartnerSlug(slug: unknown): boolean {
  if (typeof slug !== "string" || slug.trim() === "") return false;
  return (BLOCKED_PARTNER_SLUGS as readonly string[]).includes(slug.trim().toLowerCase());
}

export function isBlockedPartnerName(value: unknown): boolean {
  if (typeof value !== "string" || value === "") return false;
  const hay = value.toLowerCase();
  return BLOCKED_NAME_NEEDLES.some((needle) => hay.includes(needle));
}

/** True when a slug or a display name is on the blocklist. Either match is enough. */
export function isBlockedPartner(slug?: unknown, name?: unknown): boolean {
  return isBlockedPartnerSlug(slug) || isBlockedPartnerName(slug) || isBlockedPartnerName(name);
}

export function isBlockedListedBy(listedBy: { name?: string; href?: string } | null | undefined): boolean {
  if (!listedBy) return false;
  const href = listedBy.href ?? "";
  const hash = href.includes("#") ? href.slice(href.indexOf("#") + 1) : "";
  return isBlockedPartner(hash, listedBy.name);
}
