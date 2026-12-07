/**
 * Client-safe pieces of the Make Me Sell panel (no server imports): limits, the asking-price input parser, and
 * the Marketplace framing copy. The server (sale-listing.ts) uses the same limits.
 */
export const SALE_ASK_MIN_CENTS = 100_000;
export const SALE_ASK_MAX_CENTS = 200_000_000;
export const SALE_ASK_ERROR = "Enter a whole-dollar asking price from $1,000 to $2,000,000.";

/**
 * Marketplace framing (Chris 2026-12-07): the owner who publishes is the one advertising; the site is the medium.
 * Saving a Make Me Sell price is private. The owner publishes by ticking the consent checkbox below.
 * Public cards say "Listed by owner" and carry the disclaimer. Panamerica is not the seller or a dealer, takes no
 * fee, and is not a party to the sale.
 */
export const MAKE_ME_SELL_INTRO =
  "The price you would accept if someone offered to buy this car. It is an asking price, not a binding offer.";
export const MAKE_ME_SELL_PRIVATE =
  "Your price is private until you tick the box below. It then shows on the Marketplace as your own ad, under your partner name from the Partners page and linked to your entry there. Your contact details stay private. Unticking takes it down, and the price stays saved either way.";
/** The card disclaimer (Grok FL research 2:20 AM ET, final). The same words render on the public card and the owner preview. */
export const MARKETPLACE_CARD_DISCLAIMER =
  "Listed by the owner. Panamerica is not the advertiser or the seller, charges no fee, and is not a party to the sale. This is not Panamerica inventory.";
export const MAKE_ME_SELL_DISCLAIMER = MARKETPLACE_CARD_DISCLAIMER;
export const MARKETPLACE_TERMS_LINE = "Buyers sign Panamerica's standard Fleet Management agreement.";
export const MARKETPLACE_CONTACT_LABEL = "Contact the owner";
export const MARKETPLACE_EMPTY = "No cars listed right now.";
export const MARKETPLACE_INTRO =
  "Asking prices are not offers. Each listing is the owner's own ad. Panamerica only hosts the page and introduces interested people to the owner; Panamerica is not the advertiser or the seller, takes no fee, and these cars are not Panamerica inventory. Figures, when shown, come from Panamerica's records for the current owner's period and exclude financing, taxes and depreciation; they are not a guarantee. Buyers who want the car to stay in the fleet sign Panamerica's standard Fleet Management agreement.";
export const MARKETPLACE_INQUIRY_INTRO =
  "This message goes to Panamerica, which will introduce you to the owner of this listing. The owner's email and phone are not shown here.";
export const MAKE_ME_SELL_PREVIEW_NOTE =
  "This is how your card will look on the Marketplace. The Marketplace page is not open yet, so nothing is public.";
/** Publishing needs an admin-set Partners page entry (migration 0026). The API refuses and the checkbox is disabled. */
export const PUBLISH_NEEDS_PARTNER_ERROR = "Your partner profile has to be set up before you can publish.";
export const PUBLISH_BLOCKED_PARTNER_ERROR = "This listing can't be published.";
export const PARTNER_SLUG_BLOCKED_ERROR = "That partner can't be linked.";
export const PUBLISH_NEEDS_PARTNER_NOTE = "Publishing needs a Partners page entry. Panamerica sets that up.";
/**
 * The "Publish my listing" consent checkbox (Chris 2026-12-07 2:07 AM ET). Unchecked by default; the listing is
 * public only while it is checked. The server logs the exact text and version in car_sale_listing_events when it
 * is checked, and logs the uncheck too. Chris may tweak the wording: add a NEW version here (never edit a
 * published one) and move PUBLISH_ATTESTATION_VERSION. Old versions stay so past events remain readable.
 */
export const PUBLISH_ATTESTATIONS: Record<string, string> = {
  // Superseded before it shipped anywhere (Chris added the partner-name line at 2:08 AM ET). Kept for the record.
  "2026-12-07.1":
    "Publish my listing. I'm the titled owner of this vehicle and I'm advertising it for sale myself. Panamerica is only hosting my ad and isn't the seller or part of any sale.",
  "2026-12-07.2":
    "Publish my listing. I'm the titled owner of this vehicle and I'm advertising it for sale myself. My partner name will be shown on the listing. Panamerica is only hosting my ad and isn't the seller or part of any sale.",
};
export const PUBLISH_ATTESTATION_VERSION = "2026-12-07.2";
export const PUBLISH_ATTESTATION_TEXT = PUBLISH_ATTESTATIONS[PUBLISH_ATTESTATION_VERSION];
export const PUBLISH_ATTESTATION_ERROR = "The wording changed. Reload the page and review it before you publish.";
export const PUBLISH_NEEDS_PRICE_ERROR = "Enter an asking price first. Clearing the price unpublishes the listing.";

/**
 * Dollars typed by an owner ("17,900", "$17900") to cents, or null when it is not a whole-dollar amount in range.
 * Cents are refused, not rounded: the public price is whole dollars.
 */
export function askInputToCents(raw: string): number | null {
  const text = raw.trim().replace(/[$,\s]/g, "");
  if (!/^[1-9]\d{0,9}$/.test(text)) return null;
  const cents = Number(text) * 100;
  if (!Number.isSafeInteger(cents) || cents < SALE_ASK_MIN_CENTS || cents > SALE_ASK_MAX_CENTS) return null;
  return cents;
}

/** Whole dollars for the input box ("17900"). */
export function centsToAskInput(cents: number): string {
  return String(Math.trunc(cents / 100));
}
