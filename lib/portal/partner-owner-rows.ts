/**
 * The one query behind GET /api/public/partners: every CURRENT OWNER account, Mike and Vivek included (Chris 2026-12-09
 * 3:59 AM ET: no fixed owner cards, every current owner shows dynamically).
 *
 *   current owner  an owners account with at least one active car (cars.owner_id = the account, cars.status = 'active'),
 *                  or an admin-granted owner role (owners.owner_role = 1). The accounts table has no active/deleted flag.
 *                  Admin-only and manager-only logins (no active car, no granted owner role) are not current owners.
 *   name           publicOwnerName(): the saved public display name when set and valid, else the account's own name
 *                  (owners.name) when valid. Never an email or phone. Skipped when neither is usable.
 *
 * Rows leave as { public_slug, listed_by_name, partner_key }. partner_key marks the two portal accounts that used to have
 * static Partners entries (by owner id), so the page can keep their vehicles and notes on their dynamic card. Owner ids
 * never leave the server. An owner without a public slug is omitted because the card needs its anchor.
 */
import type { PortalD1 } from "./d1";
import { publicOwnerName } from "./public-name";
import {
  PARTNER_OWNER_KEYS,
  type PartnerOwnerKey,
  type PartnerOwnerRow,
} from "../public/partner-owners";

/**
 * Static entry key -> portal owner account (production ids, checked 2026-12-07 against the owners table):
 *   mike-volkernick -> 5, vivek -> 3.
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

const SELECT_HEAD = `SELECT o.id AS account, o.public_slug AS public_slug, o.public_display_name AS display_name, o.name AS owner_name
  FROM owners o
 WHERE o.public_slug IS NOT NULL`;

function buildQuery(useRole: boolean, useStatus: boolean): string {
  const owns = useStatus
    ? "EXISTS (SELECT 1 FROM cars c WHERE c.owner_id = o.id AND c.status = 'active')"
    : "EXISTS (SELECT 1 FROM cars c WHERE c.owner_id = o.id)";
  const current = useRole ? `(o.owner_role = 1 OR ${owns})` : owns;
  return `${SELECT_HEAD} AND ${current} LIMIT 200`;
}

function missingColumn(error: unknown, column: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return new RegExp(`no such column:?\s*(\w+\.)?${column}`, "i").test(message);
}

function missingSchema(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such (table|column)/i.test(message);
}

/** Older databases lack owners.owner_role (before 0010) or cars.status (before 0022): retry without that column. */
async function queryOwners(db: PortalD1): Promise<OwnerQueryRow[]> {
  let useRole = true;
  let useStatus = true;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return (await db.prepare(buildQuery(useRole, useStatus)).all<OwnerQueryRow>()).results;
    } catch (error) {
      if (useRole && missingColumn(error, "owner_role")) useRole = false;
      else if (useStatus && missingColumn(error, "status")) useStatus = false;
      else throw error;
    }
  }
  return [];
}

export async function loadPartnerOwnerRows(
  db: PortalD1,
  options: {
    includeListings?: boolean;
    accounts?: Readonly<Record<PartnerOwnerKey, number>>;
  } = {},
): Promise<PartnerOwnerRow[]> {
  const accounts = options.accounts ?? PARTNER_ACCOUNTS;
  try {
    const out: PartnerOwnerRow[] = [];
    for (const row of await queryOwners(db)) {
      if (!row.public_slug) continue;
      const picked = publicOwnerName(row.owner_name, row.display_name);
      if (!picked) continue;
      const key = PARTNER_OWNER_KEYS.find(
        (candidate) => Number.isInteger(accounts[candidate]) && accounts[candidate] === Number(row.account),
      );
      out.push({
        public_slug: row.public_slug,
        listed_by_name: picked.name,
        partner_key: key ?? null,
        // Server-side only: lets the endpoint attach this owner's public fleet cars. Never copied into the response.
        account: Number(row.account),
      });
    }
    return out.sort(
      (a, b) =>
        a.listed_by_name.localeCompare(b.listed_by_name, "en", { sensitivity: "base" }) ||
        a.public_slug.localeCompare(b.public_slug),
    );
  } catch (error) {
    if (missingSchema(error)) return [];
    throw error;
  }
}
