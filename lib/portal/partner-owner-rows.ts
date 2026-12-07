/**
 * The one query behind GET /api/public/partners. It lives next to the portal code because it reads the owner record.
 * The owner's legal name is read here ONLY to derive the default public name ("Mike V."); it is dropped before a row
 * leaves this file. Nothing public may read owners.name any other way (tests/portal/partner-names.test.ts lints that).
 *
 * The mapping from a static Partners entry to a portal owner account is explicit and reviewed, below. Owner ids are
 * internal and never leave the server. Entries that are not owner accounts (SafeWheels, AtlasGO) are not in this map.
 */
import type { PortalD1 } from "./d1";
import { loadMarketplaceRows } from "./marketplace-rows";
import { effectiveDisplayName } from "./public-name";
import {
  PARTNER_OWNER_KEYS,
  type PartnerOwnerKey,
  type PartnerOwnerRow,
} from "../public/partner-owners";

/**
 * Static entry key -> portal owner account (production ids, checked 2026-12-07 against the owners table):
 *   mike-volkernick -> 5 (Mike Volkernick), vivek -> 3 (Vivek Vijayachandran).
 */
export const PARTNER_ACCOUNTS: Readonly<Record<PartnerOwnerKey, number>> = {
  "mike-volkernick": 5,
  vivek: 3,
};

type OwnerQueryRow = {
  account: number;
  public_slug: string | null;
  display_name: string | null;
  owner_name: string;
};

function missingSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such (table|column)/i.test(message);
}

export async function loadPartnerOwnerRows(
  db: PortalD1,
  options: {
    includeListings: boolean;
    accounts?: Readonly<Record<PartnerOwnerKey, number>>;
  },
): Promise<PartnerOwnerRow[]> {
  const accounts = options.accounts ?? PARTNER_ACCOUNTS;
  const keys = PARTNER_OWNER_KEYS.filter((key) =>
    Number.isInteger(accounts[key]),
  );
  const out: PartnerOwnerRow[] = [];
  try {
    if (keys.length > 0) {
      const marks = keys.map(() => "?").join(", ");
      const rows = (
        await db
          .prepare(
            `SELECT id AS account, public_slug AS public_slug, public_display_name AS display_name, name AS owner_name
               FROM owners WHERE id IN (${marks}) AND public_slug IS NOT NULL`,
          )
          .bind(...keys.map((key) => accounts[key]))
          .all<OwnerQueryRow>()
      ).results;
      for (const key of keys) {
        const row = rows.find(
          (candidate) => Number(candidate.account) === accounts[key],
        );
        if (!row || !row.public_slug) continue;
        const effective = effectiveDisplayName(
          row.owner_name,
          row.display_name,
        );
        if (!effective.name) continue;
        out.push({
          public_slug: row.public_slug,
          listed_by_name: effective.name,
          partner_key: key,
        });
      }
    }
    if (options.includeListings) {
      for (const row of await loadMarketplaceRows(db)) {
        out.push({
          public_slug: row.public_slug,
          listed_by_name: row.listed_by_name,
          partner_key: null,
        });
      }
    }
  } catch (error) {
    if (missingSchema(error)) return [];
    throw error;
  }
  return out;
}
