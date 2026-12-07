/**
 * One place that turns a `fleetPartners` entry (lib/site.ts) into the words and links the site uses for it.
 * The Partners page and the Marketplace card both call these helpers, so the name on a card always matches
 * the entry it links to. No server imports: safe for the page, the client card and the Pages Functions bundle.
 */
import { isBlockedPartner, isBlockedPartnerSlug } from "./partners-blocklist";
import { fleetPartners } from "./site";

export type FleetPartner = (typeof fleetPartners)[number];

/** The Partners page this card links to. Anchors are the partner's slug. */
export const PARTNERS_PATH = "/partners/";

export function findPartner(slug: unknown): FleetPartner | null {
  if (typeof slug !== "string" || slug === "") return null;
  if (isBlockedPartnerSlug(slug)) return null;
  const partner = fleetPartners.find((entry) => entry.slug === slug);
  if (!partner || isBlockedPartner(partner.slug, partner.name)) return null;
  return partner;
}

export function isPartnerSlug(slug: unknown): slug is string {
  return findPartner(slug) !== null;
}

/** The short name a Marketplace card shows: "Vivek" when the entry has one, else its full name. */
export function partnerShortName(partner: FleetPartner): string {
  return "shortName" in partner && partner.shortName ? partner.shortName : partner.name;
}

/** The heading the Partners page shows: the full name, plus the short name in brackets when there is one. */
export function partnerHeading(partner: FleetPartner): string {
  return "shortName" in partner && partner.shortName ? `${partner.name} (${partner.shortName})` : partner.name;
}

/** Link target for "Listed by <name>": the partner's own entry on the Partners page. */
export function partnerHref(partner: FleetPartner): string {
  return `${PARTNERS_PATH}#${partner.slug}`;
}

export type ListedBy = { name: string; href: string };

/** What a card shows for a partner slug, or null when the slug is not a Partners entry (so nothing can be shown). */
export function listedByForSlug(slug: unknown): ListedBy | null {
  const partner = findPartner(slug);
  if (!partner) return null;
  const listedBy = { name: partnerShortName(partner), href: partnerHref(partner) };
  if (isBlockedPartner(partner.slug, listedBy.name)) return null;
  return listedBy;
}
