/**
 * Receipt storage usage check (FE-46). Sums the bytes in the private R2 bucket and records a
 * warning at 7 GB and a "start migrating" at 8 GB, so receipts move to Google Drive before R2's
 * 10 GB-month free tier is passed. See docs/receipts-storage-migration.md.
 *
 * Runs in a small scheduled Worker (workers/receipts-usage), because Pages has no cron. The Worker
 * writes one small JSON object into the same bucket (USAGE_KEY); the portal reads it back for the
 * admin-only banner. That keeps the Worker off D1 and needs no migration.
 *
 * This file has no imports on purpose: the Worker bundles it on its own.
 */

/** Cloudflare counts decimal gigabytes (10^9 bytes). */
export const GB = 1_000_000_000;
export const RECEIPTS_FREE_TIER_BYTES = 10 * GB;
export const WARN_AT_BYTES = 7 * GB;
export const MIGRATE_AT_BYTES = 8 * GB;
/** Not under receipts/, so it is never mistaken for a receipt. Excluded from the byte sum. */
export const USAGE_KEY = "_meta/receipts-usage.json";
/** A record older than this is reported as stale (the daily check has stopped running). */
export const STALE_AFTER_MS = 72 * 60 * 60 * 1000;
/** Listing pages of 1000 objects. 40 pages = 40,000 objects, inside the Workers free plan's 50 subrequests. */
export const DEFAULT_MAX_PAGES = 40;

export type UsageLevel = "ok" | "warn" | "migrate";
const RANK: Record<UsageLevel, number> = { ok: 0, warn: 1, migrate: 2 };

/** 6.9 GB is ok, exactly 7 GB warns, exactly 8 GB says migrate. */
export function usageLevel(usedBytes: number): UsageLevel {
  if (usedBytes >= MIGRATE_AT_BYTES) return "migrate";
  if (usedBytes >= WARN_AT_BYTES) return "warn";
  return "ok";
}

export type UsageRecord = {
  version: 1;
  checkedAt: string;
  usedBytes: number;
  objectCount: number;
  level: UsageLevel;
  /** True when the listing stopped at the page cap, so usedBytes is a floor, not the total. */
  partial: boolean;
  /** The highest level Grok has been told about, so each level notifies once. */
  notifiedLevel: UsageLevel | null;
  notifiedAt: string | null;
};

/** The slice of R2Bucket the check uses. The Worker's binding and the portal's RECEIPTS both fit. */
export interface UsageBucket {
  list(options: { cursor?: string; limit?: number }): Promise<{
    objects: { key: string; size: number }[];
    truncated: boolean;
    cursor?: string;
  }>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: unknown): Promise<unknown>;
}

export async function sumBucketBytes(
  bucket: Pick<UsageBucket, "list">,
  maxPages = DEFAULT_MAX_PAGES
): Promise<{ usedBytes: number; objectCount: number; partial: boolean }> {
  let usedBytes = 0;
  let objectCount = 0;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await bucket.list({ cursor, limit: 1000 });
    for (const object of result.objects) {
      if (object.key === USAGE_KEY) continue;
      usedBytes += object.size;
      objectCount += 1;
    }
    if (!result.truncated) return { usedBytes, objectCount, partial: false };
    cursor = result.cursor;
  }
  return { usedBytes, objectCount, partial: true };
}

function isLevel(value: unknown): value is UsageLevel {
  return value === "ok" || value === "warn" || value === "migrate";
}

/** Reads the record back. Anything missing or malformed is null, never an error. */
export async function readUsageRecord(bucket: Pick<UsageBucket, "get">): Promise<UsageRecord | null> {
  try {
    const object = await bucket.get(USAGE_KEY);
    if (!object) return null;
    const raw = JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as Partial<UsageRecord> | null;
    if (!raw || raw.version !== 1) return null;
    if (typeof raw.checkedAt !== "string" || Number.isNaN(Date.parse(raw.checkedAt))) return null;
    if (typeof raw.usedBytes !== "number" || !Number.isFinite(raw.usedBytes) || raw.usedBytes < 0) return null;
    if (!isLevel(raw.level)) return null;
    return {
      version: 1,
      checkedAt: raw.checkedAt,
      usedBytes: raw.usedBytes,
      objectCount: typeof raw.objectCount === "number" ? raw.objectCount : 0,
      level: raw.level,
      partial: raw.partial === true,
      notifiedLevel: isLevel(raw.notifiedLevel) ? raw.notifiedLevel : null,
      notifiedAt: typeof raw.notifiedAt === "string" ? raw.notifiedAt : null,
    };
  } catch {
    return null;
  }
}

export function formatGB(bytes: number): string {
  return `${(Math.floor((bytes / GB) * 10) / 10).toFixed(1)} GB`;
}

export function usageMessage(level: UsageLevel, usedBytes: number): string {
  const used = formatGB(usedBytes);
  if (level === "migrate") {
    return `Receipt storage is at ${used} of the 10 GB free limit. Start moving receipts to Google Drive now.`;
  }
  if (level === "warn") {
    return `Receipt storage is at ${used} of the 10 GB free limit. Plan the move to Google Drive; it starts at 8 GB.`;
  }
  return `Receipt storage is at ${used} of the 10 GB free limit.`;
}

export type NotifyEnv = {
  /** https URL. Unset means no notification is sent (the banner still shows). */
  GROK_ALERT_WEBHOOK?: string;
  /** Optional. Sent as a Bearer token if the webhook wants one. */
  GROK_ALERT_TOKEN?: string;
};

export type NotifyResult = "sent" | "failed" | "skipped_unset" | "not_needed";

export type UsageCheckResult = { record: UsageRecord; notify: NotifyResult };

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

async function sendAlert(env: NotifyEnv, record: UsageRecord, fetchFn: FetchLike): Promise<boolean> {
  const url = (env.GROK_ALERT_WEBHOOK ?? "").trim();
  if (!/^https:\/\//i.test(url)) return false;
  const message = usageMessage(record.level, record.usedBytes);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (env.GROK_ALERT_TOKEN) headers.authorization = `Bearer ${env.GROK_ALERT_TOKEN}`;
  try {
    const response = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        source: "panamerica-receipts-usage",
        level: record.level,
        text: message,
        usedBytes: record.usedBytes,
        objectCount: record.objectCount,
        warnAtBytes: WARN_AT_BYTES,
        migrateAtBytes: MIGRATE_AT_BYTES,
        freeTierBytes: RECEIPTS_FREE_TIER_BYTES,
        partial: record.partial,
        checkedAt: record.checkedAt,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * One daily run: sum the bucket, record the level, and tell Grok once per level climbed.
 * - Each level notifies once. If the webhook is unset or fails, nothing is marked as sent, so the
 *   next day's run tries again.
 * - If usage falls (files removed or moved), the sent-level steps down so a later climb notifies again.
 * - If listing fails, this throws and the old record stays (the banner then reports stale).
 */
export async function runUsageCheck(
  bucket: UsageBucket,
  env: NotifyEnv,
  options: { now?: Date; fetchFn?: FetchLike; maxPages?: number } = {}
): Promise<UsageCheckResult> {
  const now = options.now ?? new Date();
  const fetchFn = options.fetchFn ?? ((url, init) => fetch(url, init));
  const previous = await readUsageRecord(bucket);
  const sum = await sumBucketBytes(bucket, options.maxPages);
  const level = usageLevel(sum.usedBytes);

  let notifiedLevel = previous?.notifiedLevel ?? null;
  const notifiedAt = previous?.notifiedAt ?? null;
  if (RANK[notifiedLevel ?? "ok"] > RANK[level]) notifiedLevel = level === "ok" ? null : level;

  const record: UsageRecord = {
    version: 1,
    checkedAt: now.toISOString(),
    usedBytes: sum.usedBytes,
    objectCount: sum.objectCount,
    level,
    partial: sum.partial,
    notifiedLevel,
    notifiedAt,
  };

  let notify: NotifyResult = "not_needed";
  if (level !== "ok" && RANK[level] > RANK[notifiedLevel ?? "ok"]) {
    if (!(env.GROK_ALERT_WEBHOOK ?? "").trim()) {
      notify = "skipped_unset";
    } else if (await sendAlert(env, record, fetchFn)) {
      notify = "sent";
      record.notifiedLevel = level;
      record.notifiedAt = now.toISOString();
    } else {
      notify = "failed";
    }
  }

  await bucket.put(USAGE_KEY, JSON.stringify(record), { httpMetadata: { contentType: "application/json" } });
  return { record, notify };
}

/** What the admin API returns and the banner reads. */
export type StorageStatusJson = {
  level: UsageLevel;
  usedBytes: number;
  warnAtBytes: number;
  migrateAtBytes: number;
  freeTierBytes: number;
  checkedAt: string;
  partial: boolean;
  /** The daily check has not run for 72 hours. Reported to admins in the API only. */
  stale: boolean;
};

export function storageStatusJson(record: UsageRecord | null, now: Date = new Date()): StorageStatusJson | null {
  if (!record) return null;
  return {
    level: record.level,
    usedBytes: record.usedBytes,
    warnAtBytes: WARN_AT_BYTES,
    migrateAtBytes: MIGRATE_AT_BYTES,
    freeTierBytes: RECEIPTS_FREE_TIER_BYTES,
    checkedAt: record.checkedAt,
    partial: record.partial,
    stale: now.getTime() - Date.parse(record.checkedAt) > STALE_AFTER_MS,
  };
}

/** The banner text, or null when there is nothing to show (below 7 GB, or no record yet). */
export function storageBannerText(status: StorageStatusJson | null): string | null {
  if (!status || status.level === "ok") return null;
  return usageMessage(status.level, status.usedBytes);
}
