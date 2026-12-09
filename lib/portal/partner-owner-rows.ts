/**
 * The one query behind GET /api/public/partners: every CURRENT OWNER account that has set a public display name.
 *
 *   current owner  an `owners` login account that holds the owner role today: it has at least one active car
 *                  (cars.owner_id = the account, cars.status = 'active'), or an admin granted the role
 *                  (owners.owner_role = 1, migration 0010). The accounts table has no active/disabled/deleted flag,
 *                  so this is the system's own "owns a car now, or granted" rule from lib/portal/roles.ts, without
 *                  its catch-all "or is not a manager" clause (that would list every empty or admin-only login).
 *   display name   owners.public_display_name, the name the owner chose on their portal Account page (migration 0026).
 *                  Owners with no saved name (NULL, empty, whitespace, or a stored value that fails the public-name
 *                  rules) are skipped. There is NO fallback: not the legal name, not an initial-based default, not the
 *                  email. The legal name column is never selected here.
 *
 * Rows leave this file as { public_slug, listed_by_name, partner_key }. Owner ids are used only to match the two static
 * Partners cards that are owner accounts and never leave the server.
 */
import type { PortalD1 } from "./d1";
import { validateDisplayName } from "./public-name";
import {
  PARTNER_OWNER_KEYS,
  type PartnerOwnerKey,
  type PartnerOwnerRow,
} from "../public/partner-owners";

/**
 * Static entry key -> portal owner account (production ids). Those two cards carry their own cars and notes; every other
 * owner gets a plain card.
 */
export const PARTNER_ACCOUNTS: Readonly<Record<PartnerOwnerKey, number>> = {
  "mike-volkernick": 5,
  vivek: 3,
};

type OwnerQueryRow = {
  account: number;
  public_slug: string | null;
  display_name: string | null;
};

const SELECT_HEAD = `SELECT o.id AS account, o.public_slug AS public_slug, o.public_display_name AS display_name
  FROM owners o
 WHERE o.public_slug IS NOT NULL
   AND o.public_display_name IS NOT NULL
   AND TRIM(o.public_display_name) <> ''`;

function buildQuery(useRole: boolean, useStatus: boolean): string {
  const owns = useStatus
    ? "EXISTS (SELECT 1 FROM cars c WHERE c.owner_id = o.id AND c.status = 'active')"
    : "EXISTS (SELECT 1 FROM cars c WHERE c.owner_id = o.id)";
  const current = useRole ? `(o.owner_role = 1 OR ${owns})` : owns;
  return `${SELECT_HEAD} AND ${current} LIMIT 200`;
}

function missingColumn(error: unknown, column: string): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return new RegExp(`no such column:?\\s*(\\w+\\.)?${column}`, "i").test(message);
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
  options: { accounts?: Readonly<Record<PartnerOwnerKey, number>> } = {},
): Promise<PartnerOwnerRow[]> {
  const accounts = options.accounts ?? PARTNER_ACCOUNTS;
  try {
    const rows = await queryOwners(db);
    const out: PartnerOwnerRow[] = [];
    for (const row of rows) {
      if (!row.public_slug) continue;
      // Strict: the saved name or nothing. validateDisplayName also rejects emails, phone numbers and web addresses.
      const name = validateDisplayName(row.display_name);
      if (!name.ok) continue;
      const key = PARTNER_OWNER_KEYS.find(
        (candidate) =>
          Number.isInteger(accounts[candidate]) &&
          accounts[candidate] === Number(row.account),
      );
      out.push({
        public_slug: row.public_slug,
        listed_by_name: name.value,
        partner_key: key ?? null,
      });
    }
    return out.sort(
      (a, b) =>
        a.listed_by_name.localeCompare(b.listed_by_name, "en", { sensitivity: "base" }) ||
        a.public_slug.localeCompare(b.public_slug),
    );
  } catch (error) {
    // Before migration 0026 there is no name column and so no names to show.
    if (missingSchema(error)) return [];
    throw error;
  }
}
