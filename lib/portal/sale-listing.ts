/**
 * Marketplace, slice 1: an owner's "Make Me Sell" asking price (migration 0025).
 *
 * Framing (Chris 2026-12-07): Marketplace is owner ad space plus introductions, and the owner who publishes is the
 * one advertising. The price is the amount the owner would accept if someone offered to buy the car. It is an
 * asking price, not a binding offer. Saving it is PRIVATE. The owner publishes by ticking a consent checkbox
 * ("Publish my listing. I'm the titled owner ... Panamerica is only hosting my ad", a versioned constant): that
 * sets published_at, attested_at and attestation_version on the row and logs the exact text and version in a
 * 'publish' event. Unticking logs 'unpublish'. Clearing the price deletes the row, which unpublishes it. The
 * public Marketplace page does not exist yet, so a published row is not shown anywhere in this slice.
 * Panamerica is not the seller or a dealer, takes no fee, and only introduces the parties.
 *
 *   GET    /api/portal/cars/:id/listing   the owner's listing for the car, a preview, and whether the tables exist
 *   PUT    /api/portal/cars/:id/listing   { askCents, published?, attestationVersion? } set the price; tick or untick publish (whole dollars, $1,000-$2,000,000)
 *   DELETE /api/portal/cars/:id/listing   remove the price; unpublishes and clears all three opt-ins with it
 *
 * Owner-only and scoped to the owner's own car (404 for anyone else's), writes need the owner's open window on an
 * active car (409 read_only otherwise), and every write adds an append-only event row in the same batch.
 * Code reads the tables defensively: before migration 0025 GET answers available:false and a write 409
 * migration_pending. Nothing here is public: the three opt-in flags (show_gross_income, show_net_to_owner,
 * show_utilization) are stored as 0 and are not settable until the opt-in slice, and no public endpoint exists yet.
 */
import { runBatch } from "./car-history";
import type { D1Prepared, PortalD1 } from "./d1";
import { getOwnedCar } from "./db";
import { json, readJson, validationError } from "./http";
import { formatUsdFromCents } from "./ledger";
import { ownerCarWindow } from "./owner-car-windows";
import { ensureOwnerPublicSlug, ownerPublishBlock, readOwnerPublicName, type OwnerPublishBlock } from "./owner-public-name";
import { PARTNERS_PATH, type ListedBy } from "./public-name";
import {
  PUBLISH_ATTESTATION_ERROR,
  PUBLISH_ATTESTATION_TEXT,
  PUBLISH_ATTESTATION_VERSION,
  PUBLISH_BLOCKED_ERROR,
  PUBLISH_NEEDS_NAME_ERROR,
  PUBLISH_UNAVAILABLE_ERROR,
  SALE_ASK_ERROR, SALE_ASK_MAX_CENTS, SALE_ASK_MIN_CENTS,
} from "./sale-listing-ui";
import { getOwnerVisibleCar } from "./owner-visible-cars";

export { SALE_ASK_ERROR, SALE_ASK_MAX_CENTS, SALE_ASK_MIN_CENTS };

/** Public reference alphabet: digits and capitals without I and O. */
const REF_ALPHABET = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const REF_PATTERN = /^MK-[0-9A-HJ-NP-Z]{6}$/;

export type SaleListingState = "ok" | "pending" | "hidden";

export type SaleListingJson = {
  carId: number;
  askCents: number;
  askLabel: string;
  /** The owner's three independent opt-ins. All false in slice 1; they cannot be set yet. */
  showGrossIncome: boolean;
  showNetToOwner: boolean;
  showUtilization: boolean;
  /** Public card shows "Listed by <partner name>". Default true (named); the anonymous opt-out is gated and not settable. */
  showOwnerName: boolean;
  publicRef: string;
  state: SaleListingState;
  stateNote: string | null;
  /** True while the owner's "Publish my listing" box is ticked. */
  published: boolean;
  publishedAt: string | null;
  attestedAt: string | null;
  attestationVersion: string | null;
  listedAt: string;
  updatedAt: string;
};

/** What a later public Marketplace card will show for this car. Slice 1 is a stub: price only, no figures. */
export type SaleListingPreview = {
  publicRef: string;
  year: number;
  make: string;
  model: string;
  askCents: number;
  askLabel: string;
  state: SaleListingState;
};

type ListingRow = {
  car_id: number;
  owner_id: number;
  ask_cents: number | bigint;
  show_gross_income: number;
  show_net_to_owner: number;
  show_utilization: number;
  show_owner_name: number;
  public_ref: string;
  state: SaleListingState;
  state_note: string | null;
  published_at: string | null;
  attested_at: string | null;
  attestation_version: string | null;
  listed_at: string;
  updated_at: string;
};

const LISTING_COLUMNS =
  "car_id, owner_id, ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, public_ref, state, state_note, published_at, attested_at, attestation_version, listed_at, updated_at";

export function isMissingSaleListingTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:?\s*(main\.)?car_sale_listing/i.test(message);
}

/** Whole dollars only, in range. Returns cents, or null when the value is not acceptable. */
export function parseAskCents(value: unknown): number | null {
  let amount: number;
  if (typeof value === "number") amount = value;
  else if (typeof value === "string" && /^[1-9]\d*$/.test(value.trim())) amount = Number(value.trim());
  else return null;
  if (!Number.isSafeInteger(amount) || amount % 100 !== 0) return null;
  if (amount < SALE_ASK_MIN_CENTS || amount > SALE_ASK_MAX_CENTS) return null;
  return amount;
}

/** `published` undefined leaves the checkbox as it is; true ticks it (needs the current attestation version). */
export type SaleListingInput = { askCents: number; published?: boolean };

export function parseSaleListing(body: unknown): { ok: true; value: SaleListingInput } | { ok: false; fields: Record<string, string> } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, fields: { body: "Expected an object." } };
  const record = body as Record<string, unknown>;
  const fields: Record<string, string> = {};
  const askCents = parseAskCents(record.askCents);
  if (askCents === null) fields.askCents = SALE_ASK_ERROR;
  // The opt-ins arrive in a later release. Anything but off is refused so no figure can be switched on early.
  for (const key of ["showGrossIncome", "showNetToOwner", "showUtilization"] as const) {
    if (key in record && record[key] !== false) fields[key] = "Choosing which numbers to show is not available yet.";
  }
  // Anonymous listings (showOwnerName false) are gated until the legal read and Chris's OK. Only the default is accepted.
  if ("showOwnerName" in record && record.showOwnerName !== true) fields.showOwnerName = "Anonymous listings are not available yet.";
  let published: boolean | undefined;
  if ("published" in record) {
    if (typeof record.published !== "boolean") fields.published = "Expected true or false.";
    else published = record.published;
  }
  // Ticking needs the version of the wording the owner saw, so a stale page cannot attest to new words.
  if (published === true && record.attestationVersion !== PUBLISH_ATTESTATION_VERSION) fields.published = PUBLISH_ATTESTATION_ERROR;
  if (Object.keys(fields).length > 0) return { ok: false, fields };
  return { ok: true, value: { askCents: askCents as number, ...(published === undefined ? {} : { published }) } };
}

/** Six random characters from the reference alphabet (rejection sampling keeps them uniform). */
export function makePublicRef(): string {
  const limit = 256 - (256 % REF_ALPHABET.length);
  let out = "";
  while (out.length < 6) {
    const bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte < limit && out.length < 6) out += REF_ALPHABET[byte % REF_ALPHABET.length];
    }
  }
  return `MK-${out}`;
}

export function isPublicRef(value: unknown): value is string {
  return typeof value === "string" && REF_PATTERN.test(value);
}

function listingJson(row: ListingRow): SaleListingJson {
  const askCents = Number(row.ask_cents);
  return {
    carId: Number(row.car_id),
    askCents,
    askLabel: formatUsdFromCents(askCents).replace(/\.00$/, ""),
    showGrossIncome: Number(row.show_gross_income) === 1,
    showNetToOwner: Number(row.show_net_to_owner) === 1,
    showUtilization: Number(row.show_utilization) === 1,
    showOwnerName: Number(row.show_owner_name) === 1,
    publicRef: row.public_ref,
    state: row.state,
    stateNote: row.state_note,
    published: row.published_at !== null && row.published_at !== undefined,
    publishedAt: row.published_at,
    attestedAt: row.attested_at,
    attestationVersion: row.attestation_version,
    listedAt: row.listed_at,
    updatedAt: row.updated_at,
  };
}

export function listingPreview(listing: SaleListingJson, car: { year: number | string; make: string; model: string }): SaleListingPreview {
  return {
    publicRef: listing.publicRef,
    year: Number(car.year),
    make: car.make,
    model: car.model,
    askCents: listing.askCents,
    askLabel: listing.askLabel,
    state: listing.state,
  };
}

/** The car's listing row, null when none, or "missing_table" before migration 0025. */
async function readListing(db: PortalD1, carId: number): Promise<ListingRow | null | "missing_table"> {
  try {
    return await db.prepare(`SELECT ${LISTING_COLUMNS} FROM car_sale_listings WHERE car_id = ?`).bind(carId).first<ListingRow>();
  } catch (error) {
    if (isMissingSaleListingTable(error)) return "missing_table";
    throw error;
  }
}

export type OwnerListingView = {
  available: boolean;
  readOnly: boolean;
  listing: SaleListingJson | null;
  preview: SaleListingPreview | null;
  /** True once the public Marketplace page is live. Always false until that page ships. */
  publicLive: boolean;
  /** The owner's public display name as a card shows it ("Listed by Sam R.", linked), or null when there is none to show. */
  listedBy: ListedBy | null;
  /** True when the box may be ticked: a writable window and a usable public name. Unticking is always allowed. */
  publishable: boolean;
  /** Why the box cannot be ticked, for the note under it (null when it can, or when the window is read-only). */
  publishBlock: OwnerPublishBlock;
};

type CarIdentity = { id: number; year: number | string; make: string; model: string };

const PUBLISH_COPY_COLUMNS = "show_owner_name, state, published_at, attested_at, attestation_version";

function eventInsert(db: PortalD1, args: {
  carId: number;
  ownerId: number;
  actorId: number;
  action: "list" | "update" | "unlist";
  askCents: number | null;
}): D1Prepared {
  return db
    .prepare(
      `INSERT INTO car_sale_listing_events (car_id, owner_id, actor_id, actor_role, action, ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, state)
       VALUES (?, ?, ?, 'owner', ?, ?, 0, 0, 0, 1, 'ok')`
    )
    .bind(args.carId, args.ownerId, args.actorId, args.action, args.askCents);
}

/** Logs a tick: the exact words and version the owner agreed to, and when. */
function publishEventInsert(db: PortalD1, carId: number, ownerId: number, askCents: number, now: string): D1Prepared {
  return db
    .prepare(
      `INSERT INTO car_sale_listing_events (car_id, owner_id, actor_id, actor_role, action, ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, state, published_at, attested_at, attestation_version, attestation_text)
       VALUES (?, ?, ?, 'owner', 'publish', ?, 0, 0, 0, 1, 'ok', ?, ?, ?, ?)`
    )
    .bind(carId, ownerId, ownerId, askCents, now, now, PUBLISH_ATTESTATION_VERSION, PUBLISH_ATTESTATION_TEXT);
}

/** Logs an untick (or a clear) of a published listing, copying what was published. No-op row set when private. */
function unpublishEventInsert(db: PortalD1, carId: number, ownerId: number): D1Prepared {
  return db
    .prepare(
      `INSERT INTO car_sale_listing_events (car_id, owner_id, actor_id, actor_role, action, ask_cents, show_gross_income, show_net_to_owner, show_utilization, ${PUBLISH_COPY_COLUMNS})
       SELECT car_id, owner_id, ?, 'owner', 'unpublish', ask_cents, show_gross_income, show_net_to_owner, show_utilization, ${PUBLISH_COPY_COLUMNS}
         FROM car_sale_listings WHERE car_id = ? AND owner_id = ? AND published_at IS NOT NULL`
    )
    .bind(ownerId, carId, ownerId);
}

/** An owner's view of one car's listing. A past owner never sees the current owner's listing. */
export async function ownerListingView(db: PortalD1, car: CarIdentity, ownerId: number, readOnly: boolean): Promise<OwnerListingView> {
  const row = await readListing(db, car.id);
  if (row === "missing_table") {
    return { available: false, readOnly, listing: null, preview: null, publicLive: false, listedBy: null, publishable: false, publishBlock: null };
  }
  const mine = row && Number(row.owner_id) === ownerId ? listingJson(row) : null;
  const name = await readOwnerPublicName(db, ownerId);
  const publishBlock: OwnerPublishBlock = !name.available ? "unavailable" : name.blocked ? "blocked" : name.effectiveName ? null : "no_name";
  const listedBy: ListedBy | null = name.effectiveName ? { name: name.effectiveName, href: name.href ?? PARTNERS_PATH } : null;
  return {
    available: true,
    readOnly,
    listing: mine,
    preview: mine ? listingPreview(mine, car) : null,
    publicLive: false,
    listedBy,
    publishable: publishBlock === null && !readOnly,
    publishBlock,
  };
}

export type SetListingResult =
  | { ok: true; changed: boolean; publishedChanged: boolean }
  | { ok: false; reason: "migration_pending" | "conflict" };

export async function setSaleListing(
  db: PortalD1,
  carId: number,
  ownerId: number,
  input: SaleListingInput,
  now: string = new Date().toISOString()
): Promise<SetListingResult> {
  const existing = await readListing(db, carId);
  if (existing === "missing_table") return { ok: false, reason: "migration_pending" };
  if (existing && Number(existing.owner_id) !== ownerId) return { ok: false, reason: "conflict" };
  if (existing) {
    const priceChanged = Number(existing.ask_cents) !== input.askCents;
    const wasPublished = existing.published_at !== null && existing.published_at !== undefined;
    const publishedChanged = input.published !== undefined && input.published !== wasPublished;
    if (!priceChanged && !publishedChanged) return { ok: true, changed: false, publishedChanged: false };
    const statements: D1Prepared[] = [];
    if (priceChanged) {
      statements.push(
        db
          .prepare(`UPDATE car_sale_listings SET ask_cents = ?, updated_at = ? WHERE car_id = ? AND owner_id = ?`)
          .bind(input.askCents, now, carId, ownerId),
        eventInsert(db, { carId, ownerId, actorId: ownerId, action: "update", askCents: input.askCents })
      );
    }
    if (publishedChanged && input.published) {
      statements.push(
        db
          .prepare(
            `UPDATE car_sale_listings SET published_at = ?, attested_at = ?, attestation_version = ?, updated_at = ? WHERE car_id = ? AND owner_id = ?`
          )
          .bind(now, now, PUBLISH_ATTESTATION_VERSION, now, carId, ownerId),
        publishEventInsert(db, carId, ownerId, input.askCents, now)
      );
    } else if (publishedChanged) {
      statements.push(
        unpublishEventInsert(db, carId, ownerId),
        db
          .prepare(
            `UPDATE car_sale_listings SET published_at = NULL, attested_at = NULL, attestation_version = NULL, updated_at = ? WHERE car_id = ? AND owner_id = ?`
          )
          .bind(now, carId, ownerId)
      );
    }
    await runBatch(db, statements);
    return { ok: true, changed: true, publishedChanged };
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await runBatch(db, [
        db
          .prepare(
            `INSERT INTO car_sale_listings (car_id, owner_id, ask_cents, public_ref, published_at, attested_at, attestation_version, listed_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            carId,
            ownerId,
            input.askCents,
            makePublicRef(),
            input.published ? now : null,
            input.published ? now : null,
            input.published ? PUBLISH_ATTESTATION_VERSION : null,
            now,
            now
          ),
        eventInsert(db, { carId, ownerId, actorId: ownerId, action: "list", askCents: input.askCents }),
        ...(input.published ? [publishEventInsert(db, carId, ownerId, input.askCents, now)] : []),
      ]);
      return { ok: true, changed: true, publishedChanged: Boolean(input.published) };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // A reference collision retries with a fresh one. A concurrent listing for the same car is a conflict.
      if (/UNIQUE constraint failed:?\s*car_sale_listings\.public_ref/i.test(message)) continue;
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(message)) return { ok: false, reason: "conflict" };
      if (isMissingSaleListingTable(error)) return { ok: false, reason: "migration_pending" };
      throw error;
    }
  }
  return { ok: false, reason: "conflict" };
}

export async function clearSaleListing(
  db: PortalD1,
  carId: number,
  ownerId: number
): Promise<{ ok: true; cleared: boolean } | { ok: false; reason: "migration_pending" }> {
  const existing = await readListing(db, carId);
  if (existing === "missing_table") return { ok: false, reason: "migration_pending" };
  if (!existing || Number(existing.owner_id) !== ownerId) return { ok: true, cleared: false };
  // The event copies the row's values (including any publish attestation) before the row goes, in one batch.
  // Deleting the row unpublishes it and drops all three opt-ins, so consent never lingers into a later listing.
  await runBatch(db, [
    unpublishEventInsert(db, carId, ownerId),
    db
      .prepare(
        `INSERT INTO car_sale_listing_events (car_id, owner_id, actor_id, actor_role, action, ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, state, published_at, attested_at, attestation_version)
         SELECT car_id, owner_id, ?, 'owner', 'unlist', ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, state, published_at, attested_at, attestation_version
           FROM car_sale_listings WHERE car_id = ? AND owner_id = ?`
      )
      .bind(ownerId, carId, ownerId),
    db.prepare(`DELETE FROM car_sale_listings WHERE car_id = ? AND owner_id = ?`).bind(carId, ownerId),
  ]);
  return { ok: true, cleared: true };
}

async function hasSaleListingTable(db: PortalD1): Promise<boolean> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'car_sale_listings'`)
    .first<{ n: number }>();
  return Number(row?.n ?? 0) > 0;
}

/**
 * Statements for the owner-transfer and retire batches: record an event copying the listing, then delete it,
 * so the new owner never inherits the seller's ad and a retired car is never advertised. Empty when migration
 * 0025 is not applied or the car has no listing to clear (the statements are harmless either way).
 */
export async function saleListingClearStatements(
  db: PortalD1,
  carId: number,
  action: "transfer-owner" | "retire",
  actorId: number
): Promise<D1Prepared[]> {
  if (!(await hasSaleListingTable(db))) return [];
  return [
    db
      .prepare(
        `INSERT INTO car_sale_listing_events (car_id, owner_id, actor_id, actor_role, action, ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, state, published_at, attested_at, attestation_version)
         SELECT car_id, owner_id, ?, 'admin', ?, ask_cents, show_gross_income, show_net_to_owner, show_utilization, show_owner_name, state, published_at, attested_at, attestation_version
           FROM car_sale_listings WHERE car_id = ?`
      )
      .bind(actorId, action === "retire" ? "auto_clear_retire" : "auto_clear_transfer", carId),
    db.prepare(`DELETE FROM car_sale_listings WHERE car_id = ?`).bind(carId),
  ];
}

function methodNotAllowed(): Response {
  return json({ error: "method_not_allowed" }, 405, { allow: "GET, PUT, DELETE" });
}

/**
 * Owner routes for /api/portal/cars/:id/listing. Returns null for any other path. `db` is the plain binding
 * (auth is the session owner's id, and every read and write names that owner).
 */
export async function routeOwnerListing(
  request: Request,
  db: PortalD1,
  path: string,
  method: string,
  ownerId: number
): Promise<Response | null> {
  const match = path.match(/^\/api\/portal\/cars\/([1-9]\d*)\/listing$/);
  if (!match) return null;
  if (method !== "GET" && method !== "PUT" && method !== "DELETE") return methodNotAllowed();
  const carId = Number(match[1]);
  if (!Number.isSafeInteger(carId)) return json({ error: "not_found" }, 404);

  const visible = await getOwnerVisibleCar(db, carId, ownerId);
  if (!visible) return json({ error: "not_found" }, 404);
  const owned = await getOwnedCar(db, carId, ownerId);
  const window = owned ? await ownerCarWindow(db, ownerId, carId) : null;
  const writable = Boolean(owned && window && !window.readOnly);

  if (method === "GET") {
    return json(await ownerListingView(db, { id: carId, year: visible.year, make: visible.make, model: visible.model }, ownerId, !writable));
  }
  // A past owner (or a retired car's last owner) keeps read access; writes are refused, never hidden as 404.
  if (!writable) return json({ error: "conflict", reason: "read_only" }, 409);

  if (method === "DELETE") {
    const cleared = await clearSaleListing(db, carId, ownerId);
    if (!cleared.ok) return json({ error: "conflict", reason: cleared.reason }, 409);
    return json({ cleared: cleared.cleared });
  }

  const body = await readJson(request);
  if (!body.ok) return body.response;
  const parsed = parseSaleListing(body.value);
  if (!parsed.ok) return validationError(parsed.fields);
  // Ticking the box needs a usable public name (the owner's own, or the first-name-and-initial default) that is not on
  // the blocklist, and migration 0026. Unticking, setting a price and clearing never need one, so an owner can always
  // take an ad down. A blocked owner record or name is refused whatever the display name says.
  if (parsed.value.published === true) {
    const block = await ownerPublishBlock(db, ownerId);
    if (block === "blocked") return validationError({ published: PUBLISH_BLOCKED_ERROR });
    if (block === "no_name") return validationError({ published: PUBLISH_NEEDS_NAME_ERROR });
    if (block === "unavailable") return validationError({ published: PUBLISH_UNAVAILABLE_ERROR });
    await ensureOwnerPublicSlug(db, ownerId);
  }
  const saved = await setSaleListing(db, carId, ownerId, parsed.value);
  if (!saved.ok) {
    return json({ error: "conflict", reason: saved.reason }, 409);
  }
  return json(await ownerListingView(db, { id: carId, year: visible.year, make: visible.make, model: visible.model }, ownerId, false));
}
