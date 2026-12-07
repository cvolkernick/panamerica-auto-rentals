/**
 * The one query behind the public Marketplace. It lives next to the portal code because it joins the listing to the
 * owner and the car. A listing is shown only when ALL of these hold: the owner ticked "Publish my listing"
 * (published_at and attested_at set), the row is not hidden, the car is active and still belongs to the listing's owner
 * (a transfer or retire deletes the row in the same batch, this is the second lock), the owner has a stable public slug
 * (migration 0026), the owner has an effective public display name that is valid and not on the blocklist, and the row
 * is the named kind (show_owner_name = 1). Ordered newest published first; the cap is applied after the name check.
 *
 * The owner's legal name is read here ONLY to derive the default ("Mike V.") and to apply the blocklist to the owner
 * record. It is dropped before the row leaves this file, so nothing downstream can publish it.
 */
import type { PortalD1 } from "./d1";
import type { MarketplaceRow } from "../public/marketplace";
import { effectiveDisplayName } from "./public-name";

type MarketplaceQueryRow = Omit<MarketplaceRow, "listed_by_name"> & {
  owner_name: string;
  display_name: string | null;
};

const MARKETPLACE_SQL = `SELECT l.public_ref AS public_ref, l.ask_cents AS ask_cents, l.state AS state,
       c.year AS year, c.make AS make, c.model AS model, o.public_slug AS public_slug,
       o.public_display_name AS display_name, o.name AS owner_name
  FROM car_sale_listings l
  JOIN cars c ON c.id = l.car_id AND c.owner_id = l.owner_id
  JOIN owners o ON o.id = l.owner_id
 WHERE l.published_at IS NOT NULL
   AND l.attested_at IS NOT NULL
   AND l.state IN ('ok', 'pending')
   AND l.show_owner_name = 1
   AND c.status = 'active'
   AND o.public_slug IS NOT NULL
 ORDER BY l.published_at DESC, l.public_ref
 LIMIT 200`;

/** Rows for the public page. Empty before migrations 0025 and 0026 are applied (a missing table or column is not an error). */
export async function loadMarketplaceRows(db: PortalD1): Promise<MarketplaceRow[]> {
  try {
    const rows = (await db.prepare(MARKETPLACE_SQL).all<MarketplaceQueryRow>()).results;
    const out: MarketplaceRow[] = [];
    for (const { owner_name, display_name, ...row } of rows) {
      const effective = effectiveDisplayName(owner_name, display_name);
      if (effective.blocked || !effective.name) continue;
      out.push({ ...row, listed_by_name: effective.name });
    }
    return out;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(message)) return [];
    throw error;
  }
}
