/**
 * The one query behind the public Marketplace. It lives next to the portal code because it joins the listing to the
 * owner and the car, but it selects only the seven columns lib/public/marketplace.ts allowlists. A listing is shown
 * only when ALL of these hold: the owner ticked "Publish my listing" (published_at and attested_at set), the row is
 * not hidden, the car is active and still belongs to the listing's owner (a transfer or retire deletes the row in the
 * same batch, this is the second lock), the owner has a Partners-page entry, and the row is the named kind
 * (show_owner_name = 1). Ordered newest published first. The cap is applied after the Partners-slug check in code.
 */
import type { PortalD1 } from "./d1";
import type { MarketplaceRow } from "../public/marketplace";
import { isBlockedPartner } from "../partners-blocklist";

type MarketplaceQueryRow = MarketplaceRow & { owner_name: string };

const MARKETPLACE_SQL = `SELECT l.public_ref AS public_ref, l.ask_cents AS ask_cents, l.state AS state,
       c.year AS year, c.make AS make, c.model AS model, o.partner_slug AS partner_slug,
       o.name AS owner_name
  FROM car_sale_listings l
  JOIN cars c ON c.id = l.car_id AND c.owner_id = l.owner_id
  JOIN owners o ON o.id = l.owner_id
 WHERE l.published_at IS NOT NULL
   AND l.attested_at IS NOT NULL
   AND l.state IN ('ok', 'pending')
   AND l.show_owner_name = 1
   AND c.status = 'active'
   AND o.partner_slug IS NOT NULL
 ORDER BY l.published_at DESC, l.public_ref
 LIMIT 200`;

/** Rows for the public page. Empty before migrations 0025 and 0026 are applied (a missing table or column is not an error). */
export async function loadMarketplaceRows(db: PortalD1): Promise<MarketplaceRow[]> {
  try {
    const rows = (await db.prepare(MARKETPLACE_SQL).all<MarketplaceQueryRow>()).results;
    return rows
      .filter((row) => !isBlockedPartner(row.partner_slug, row.owner_name))
      .map(({ owner_name: _ownerName, ...row }) => row);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no such (table|column)/i.test(message)) return [];
    throw error;
  }
}
