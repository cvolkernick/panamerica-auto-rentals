/**
 * The public Marketplace card, as data. Everything a visitor can learn about a listing is built here, field by
 * field, from rows the query already narrowed to published, eligible ads. Nothing is spread, nothing is read with
 * a wildcard, and a field not named in MARKETPLACE_LISTING_KEYS cannot appear (a test pins the key set).
 *
 * Named design (Grok FL research 2:20 AM ET, Chris 2:08 AM ET): every card is the owner's own ad, "Listed by <public display name>"
 * (the name the owner set on their Account page) linked to /partners/. Panamerica hosts the page, is not the advertiser or
 * the seller, charges no fee, and these are not Panamerica inventory. No contact details of any kind are published.
 * This file never touches identifiers or private owner data, and a CI check keeps it that way (tests/portal/public-marketplace-lint.test.ts).
 */
import { isBlockedListedBy } from "../partners-blocklist";
import { isPublicSlug, partnersHref, validateDisplayName, type ListedBy } from "../portal/public-name";

/** The most cards one response carries. */
export const MARKETPLACE_MAX_LISTINGS = 60;

export const MARKETPLACE_LISTING_KEYS = ["ref", "year", "make", "model", "askLabel", "state", "listedBy"] as const;
export const MARKETPLACE_LISTED_BY_KEYS = ["name", "href"] as const;

const REF_PATTERN = /^MK-[0-9A-HJ-NP-Z]{6}$/;

/**
 * A row for the Marketplace after the query: the seven public columns plus the owner's effective public display name
 * and stable slug (resolved in lib/portal/marketplace-rows.ts, which is the only place the owner record is read).
 */
export type MarketplaceRow = {
  public_ref: string;
  ask_cents: number | bigint;
  state: string;
  year: number | bigint;
  make: string;
  model: string;
  /** The owner's public display name (their own, or first name plus last initial). Never the legal name by default. */
  listed_by_name: string;
  /** The owner's stable public anchor ('o' + 10 hex), used for /partners/#<slug>. */
  public_slug: string;
};

export type MarketplaceListing = {
  ref: string;
  year: number;
  make: string;
  model: string;
  /** Whole dollars, for example "$17,900". */
  askLabel: string;
  state: "ok" | "pending";
  listedBy: ListedBy;
};

export type MarketplaceResponse = { listings: MarketplaceListing[] };

export function isMarketplaceRef(value: unknown): value is string {
  return typeof value === "string" && REF_PATTERN.test(value);
}

/** Subject of the "Contact the owner" mail, set by the page (never typed by the visitor). */
export function marketplaceInquirySubject(listing: Pick<MarketplaceListing, "ref" | "year" | "make" | "model">): string {
  return `Marketplace inquiry ${listing.ref}: ${listing.year} ${listing.make} ${listing.model}`;
}

export function formatAsk(askCents: number): string {
  return `$${Math.trunc(askCents / 100).toLocaleString("en-US")}`;
}

/** One card, or null when the row cannot be shown (bad ref, unknown state, no usable public name, odd price). */
export function buildMarketplaceListing(row: MarketplaceRow): MarketplaceListing | null {
  if (!isPublicSlug(row.public_slug)) return null;
  // Re-validated here: a name that fails today's rules (or is blocked) never reaches a card, whatever the table holds.
  const name = validateDisplayName(row.listed_by_name);
  if (!name.ok) return null;
  const listedBy: ListedBy = { name: name.value, href: partnersHref(row.public_slug) };
  if (isBlockedListedBy(listedBy)) return null;
  if (!isMarketplaceRef(row.public_ref)) return null;
  if (row.state !== "ok" && row.state !== "pending") return null;
  const askCents = Number(row.ask_cents);
  if (!Number.isSafeInteger(askCents) || askCents <= 0) return null;
  const year = Number(row.year);
  if (!Number.isInteger(year)) return null;
  return {
    ref: row.public_ref,
    year,
    make: String(row.make),
    model: String(row.model),
    askLabel: formatAsk(askCents),
    state: row.state,
    listedBy: { name: listedBy.name, href: listedBy.href },
  };
}

export function buildMarketplaceListings(rows: readonly MarketplaceRow[], max: number = MARKETPLACE_MAX_LISTINGS): MarketplaceListing[] {
  const out: MarketplaceListing[] = [];
  for (const row of rows) {
    const listing = buildMarketplaceListing(row);
    if (listing) out.push(listing);
    if (out.length >= max) break;
  }
  return out;
}
