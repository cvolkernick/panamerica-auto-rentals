/**
 * Car photos (FE-155): upload or replace one photo per car from the admin car page or the team connector, and serve it
 * to any signed-in portal account. Stored in the same private storage as receipts (receiptBucket: R2, or Drive when
 * RECEIPTS_BACKEND says so) under car-photos/<uuid>; metadata in car_photos (migration 0043), never in expense_files,
 * so the receipt archive / orphan sweep never touches a car photo.
 *
 * Backward compatible: a car with no uploaded photo has photo = null and the portal keeps showing the static
 * fleet-page photo matched by year + make + model (lib/portal/fleet-photo.ts), exactly as before. Before 0043 is
 * applied every read behaves as "no uploaded photo" and only an upload answers 503 migration_pending.
 *
 *   GET    /api/portal/car-photos/:carId              any signed-in account: the image bytes
 *   PUT    /api/portal/admin/cars/:carId/photo        admin (session + CSRF): multipart "file", upload or replace
 *   DELETE /api/portal/admin/cars/:carId/photo        admin: remove the uploaded photo (back to the static photo)
 *   GET    /api/portal/team/cars/:carId/photo         full, read or expense token: the image bytes
 *   PUT    /api/portal/team/cars/:carId/photo         full token: multipart "file", upload or replace
 *   DELETE /api/portal/team/cars/:carId/photo         full token: remove
 *
 * JPEG, PNG or WebP only, sniffed from the first bytes; at most 5 MB. Served with the sniffed Content-Type,
 * X-Content-Type-Options: nosniff, ETag = sha256 and Cache-Control: private, no-cache, so a replaced photo is never
 * shown stale; the URL also carries ?v=<version>, which changes on every replace.
 */
import type { PortalD1 } from "./d1";
import { getCarById } from "./db";
import type { PortalEnv } from "./env";
import { json, validationError } from "./http";
import { isMissingSchema, receiptBucket, type ReceiptBucket } from "./receipts";
import { runLogged, teamActorId, writeLogStatement } from "./team-store";

export const MAX_CAR_PHOTO_BYTES = 5 * 1024 * 1024;
const MAX_CAR_PHOTO_REQUEST_BYTES = MAX_CAR_PHOTO_BYTES + 64 * 1024;

export type CarPhotoType = "image/jpeg" | "image/png" | "image/webp";

export type CarPhotoRow = {
  car_id: number;
  object_key: string;
  name: string;
  content_type: CarPhotoType;
  size_bytes: number;
  sha256: string;
  version: number;
  uploaded_by: number;
  updated_at: string;
};

export type CarPhotoJson = {
  url: string;
  type: CarPhotoType;
  sizeBytes: number;
  sha256: string;
  version: number;
  updatedAt: string;
};

export type CarPhotoUpload = { bytes: Uint8Array; type: CarPhotoType; name: string; sha256: string };

export const CAR_PHOTO_SERVE_PATH = /^\/api\/portal\/car-photos\/([1-9]\d*)$/;
export const ADMIN_CAR_PHOTO_PATH = /^\/api\/portal\/admin\/cars\/([1-9]\d*)\/photo$/;
export const TEAM_CAR_PHOTO_REST = /^\/cars\/([1-9]\d*)\/photo$/;

/** The portal URL that serves this car's uploaded photo. Same path for every signed-in role. */
export function carPhotoUrl(carId: number, version: number): string {
  return `/api/portal/car-photos/${carId}?v=${version}`;
}

export function carPhotoJson(row: CarPhotoRow): CarPhotoJson {
  return {
    url: carPhotoUrl(Number(row.car_id), Number(row.version)),
    type: row.content_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

/** The type found from the file's first bytes. Extension and browser type are never trusted. */
export function sniffCarPhotoType(bytes: Uint8Array): CarPhotoType | null {
  const startsWith = (sig: number[], at = 0) => sig.every((value, i) => bytes[at + i] === value);
  if (bytes.length >= 3 && startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (bytes.length >= 8 && startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (bytes.length >= 12 && startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }
  return null;
}

function cleanName(raw: string | undefined, type: CarPhotoType): string {
  const fallback = { "image/jpeg": "car.jpg", "image/png": "car.png", "image/webp": "car.webp" }[type];
  let name = (raw ?? "").split(/[\\/]/).pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f"<>:*?|;]/g, "").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  if (!name) return fallback;
  return name.length > 120 ? name.slice(0, 120) : name;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function unavailable(reason: "not_configured" | "migration_pending"): Response {
  return json({ error: "car_photos_unavailable", reason }, 503);
}

function notFound(): Response {
  return json({ error: "not_found" }, 404);
}

function methodNotAllowed(allow: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow });
}

export async function getCarPhoto(db: PortalD1, carId: number): Promise<CarPhotoRow | null> {
  try {
    return await db
      .prepare(
        `SELECT car_id, object_key, name, content_type, size_bytes, sha256, version, uploaded_by, updated_at
         FROM car_photos WHERE car_id = ?`
      )
      .bind(carId)
      .first<CarPhotoRow>();
  } catch (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
}

/** Photo metadata for a set of cars. Empty map before 0043 is applied. */
export async function carPhotoMap(db: PortalD1, carIds?: number[]): Promise<Map<number, CarPhotoJson>> {
  const map = new Map<number, CarPhotoJson>();
  if (carIds && carIds.length === 0) return map;
  try {
    const rows = (
      await db
        .prepare(
          `SELECT car_id, object_key, name, content_type, size_bytes, sha256, version, uploaded_by, updated_at FROM car_photos`
        )
        .all<CarPhotoRow>()
    ).results;
    for (const row of rows) map.set(Number(row.car_id), carPhotoJson(row));
  } catch (error) {
    if (!isMissingSchema(error)) throw error;
  }
  return map;
}

/** Adds `photo` (metadata or null) to each car JSON. Never removes or changes an existing field. */
export async function withCarPhotos<T extends { id: number }>(
  db: PortalD1,
  cars: T[]
): Promise<(T & { photo: CarPhotoJson | null })[]> {
  const map = await carPhotoMap(db);
  return cars.map((car) => ({ ...car, photo: map.get(Number(car.id)) ?? null }));
}

export async function withCarPhoto<T extends { id: number }>(db: PortalD1, car: T): Promise<T & { photo: CarPhotoJson | null }> {
  return (await withCarPhotos(db, [car]))[0];
}

/** A multipart request with one "file" part. A Response means reject. */
export async function readCarPhotoUpload(request: Request): Promise<CarPhotoUpload | Response> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_CAR_PHOTO_REQUEST_BYTES) return json({ error: "file_too_large" }, 413);
  if (!(request.headers.get("content-type") ?? "").toLowerCase().includes("multipart/form-data")) {
    return validationError({ file: "Send the photo as multipart form data." });
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return validationError({ file: "Could not read that upload." });
  }
  const value = form.get("file");
  if (value === null || typeof value === "string") return validationError({ file: "Choose a photo to upload." });
  if (value.size === 0) return validationError({ file: "That file is empty." });
  if (value.size > MAX_CAR_PHOTO_BYTES) return json({ error: "file_too_large" }, 413);
  const bytes = new Uint8Array(await value.arrayBuffer());
  if (bytes.byteLength > MAX_CAR_PHOTO_BYTES) return json({ error: "file_too_large" }, 413);
  const type = sniffCarPhotoType(bytes);
  if (!type) return validationError({ file: "Use a JPEG, PNG or WebP photo." });
  return { bytes, type, name: cleanName(value.name, type), sha256: await sha256Hex(bytes) };
}

type Stored = { bucket: ReceiptBucket; objectKey: string; previous: CarPhotoRow | null; row: CarPhotoRow | null };

/**
 * Stores the bytes, then points the car at them (insert, or replace with version + 1). The previous object is
 * deleted only after the row points at the new one. A Response means the photo cannot be stored (503).
 */
async function storeCarPhoto(db: PortalD1, env: PortalEnv, carId: number, upload: CarPhotoUpload, actorId: number): Promise<Stored | Response> {
  const bucket = receiptBucket(env);
  if (!bucket) return unavailable("not_configured");
  let previous: CarPhotoRow | null;
  try {
    previous = await db.prepare(`SELECT car_id, object_key, name, content_type, size_bytes, sha256, version, uploaded_by, updated_at FROM car_photos WHERE car_id = ?`).bind(carId).first<CarPhotoRow>();
  } catch (error) {
    if (isMissingSchema(error)) return unavailable("migration_pending");
    throw error;
  }
  const objectKey = `car-photos/${crypto.randomUUID()}`;
  await bucket.put(objectKey, upload.bytes, { httpMetadata: { contentType: upload.type } });
  try {
    await db
      .prepare(
        `INSERT INTO car_photos (car_id, object_key, name, content_type, size_bytes, sha256, version, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT (car_id) DO UPDATE SET
           object_key = excluded.object_key, name = excluded.name, content_type = excluded.content_type,
           size_bytes = excluded.size_bytes, sha256 = excluded.sha256, version = car_photos.version + 1,
           uploaded_by = excluded.uploaded_by, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
      )
      .bind(carId, objectKey, upload.name, upload.type, upload.bytes.byteLength, upload.sha256, actorId)
      .run();
  } catch (error) {
    await bucket.delete(objectKey).catch(() => undefined);
    if (isMissingSchema(error)) return unavailable("migration_pending");
    throw error;
  }
  if (previous && previous.object_key !== objectKey) await bucket.delete(previous.object_key).catch(() => undefined);
  const row = await getCarPhoto(db, carId);
  return { bucket, objectKey, previous, row };
}

function photoLogMeta(row: CarPhotoRow | null) {
  return row ? { type: row.content_type, sizeBytes: Number(row.size_bytes), sha256: row.sha256, version: Number(row.version) } : null;
}

export type PhotoActor = { kind: "admin"; actorId: number } | { kind: "team"; agent: string };

/** PUT: upload or replace. Caller has already checked admin / full team token. */
export async function putCarPhoto(request: Request, env: PortalEnv, db: PortalD1, carId: number, actor: PhotoActor): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const upload = await readCarPhotoUpload(request);
  if (upload instanceof Response) return upload;
  const actorId = actor.kind === "admin" ? actor.actorId : await teamActorId(db);
  if (actorId === null) return json({ error: "server_error", reason: "no_admin_owner" }, 500);
  const stored = await storeCarPhoto(db, env, carId, upload, actorId);
  if (stored instanceof Response) return stored;
  if (!stored.row) return json({ error: "server_error" }, 500);
  const photo = carPhotoJson(stored.row);
  let writeLogId: number | null = null;
  if (actor.kind === "team") {
    try {
      const [, logId] = await runLogged(
        db,
        db.prepare(`UPDATE car_photos SET version = version WHERE car_id = ?`).bind(carId),
        writeLogStatement(db, {
          agentName: actor.agent,
          action: "car.update",
          carId,
          entityId: carId,
          before: { photo: photoLogMeta(stored.previous) },
          after: { photo: photoLogMeta(stored.row) },
        })
      );
      writeLogId = logId;
    } catch {
      writeLogId = null;
    }
  }
  return json({ carId, photo, replaced: stored.previous !== null, writeLogId });
}

/** DELETE: remove the uploaded photo so the car shows its static fleet-page photo again (or none). */
export async function deleteCarPhoto(env: PortalEnv, db: PortalD1, carId: number, actor: PhotoActor): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return json({ error: "car_not_found" }, 404);
  const previous = await getCarPhoto(db, carId);
  if (!previous) return json({ carId, photo: null, writeLogId: null });
  await db.prepare(`DELETE FROM car_photos WHERE car_id = ?`).bind(carId).run();
  const bucket = receiptBucket(env);
  if (bucket) await bucket.delete(previous.object_key).catch(() => undefined);
  let writeLogId: number | null = null;
  if (actor.kind === "team") {
    try {
      const [, logId] = await runLogged(
        db,
        db.prepare(`UPDATE car_photos SET version = version WHERE car_id = ?`).bind(carId),
        writeLogStatement(db, {
          agentName: actor.agent,
          action: "car.update",
          carId,
          entityId: carId,
          before: { photo: photoLogMeta(previous) },
          after: { photo: null },
        })
      );
      writeLogId = logId;
    } catch {
      writeLogId = null;
    }
  }
  return json({ carId, photo: null, writeLogId });
}

/** GET: the image bytes for a car that exists. 404 when the car has no uploaded photo. */
export async function serveCarPhoto(request: Request, env: PortalEnv, db: PortalD1, carId: number): Promise<Response> {
  const car = await getCarById(db, carId);
  if (!car) return notFound();
  const row = await getCarPhoto(db, carId);
  if (!row) return json({ error: "not_found", reason: "no_photo" }, 404);
  const etag = `"${row.sha256}"`;
  const headers: Record<string, string> = {
    "content-type": row.content_type,
    "cache-control": "private, no-cache",
    etag,
    "x-content-type-options": "nosniff",
    "content-disposition": "inline",
    "x-robots-tag": "noindex",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; sandbox",
  };
  const inm = request.headers.get("if-none-match");
  if (inm && inm.split(",").map((v) => v.trim().replace(/^W\//, "")).includes(etag)) {
    return new Response(null, { status: 304, headers });
  }
  const bucket = receiptBucket(env);
  if (!bucket) return unavailable("not_configured");
  const object = await bucket.get(row.object_key);
  if (!object) return notFound();
  const bytes = await object.arrayBuffer();
  if (request.method.toUpperCase() === "HEAD") {
    return new Response(null, { status: 200, headers: { ...headers, "content-length": String(bytes.byteLength) } });
  }
  return new Response(bytes, { status: 200, headers: { ...headers, "content-length": String(bytes.byteLength) } });
}

/** /api/portal/admin/cars/:id/photo (admin already enforced by the handler). */
export async function routeAdminCarPhoto(request: Request, env: PortalEnv, db: PortalD1, carId: number, method: string, actorId: number): Promise<Response> {
  if (method === "GET" || method === "HEAD") return serveCarPhoto(request, env, db, carId);
  if (method === "PUT" || method === "POST") {
    return putCarPhoto(request, env, db, carId, { kind: "admin", actorId });
  }
  if (method === "DELETE") return deleteCarPhoto(env, db, carId, { kind: "admin", actorId });
  return methodNotAllowed("GET, PUT, DELETE");
}

/** /api/portal/team/cars/:id/photo. */
export async function routeTeamCarPhoto(
  request: Request,
  env: PortalEnv,
  db: PortalD1,
  carId: number,
  method: string,
  scope: string,
  agent: string
): Promise<Response> {
  if (method === "GET" || method === "HEAD") return serveCarPhoto(request, env, db, carId);
  if (method !== "PUT" && method !== "POST" && method !== "DELETE") return methodNotAllowed("GET, PUT, DELETE");
  if (scope === "read") return json({ error: "read_only_token" }, 403);
  if (scope !== "full") {
    return json(
      { error: "forbidden", reason: "car_photo_scope", detail: "Changing a car photo needs the full team token. Nothing was changed." },
      403
    );
  }
  if (method === "DELETE") return deleteCarPhoto(env, db, carId, { kind: "team", agent });
  return putCarPhoto(request, env, db, carId, { kind: "team", agent });
}
