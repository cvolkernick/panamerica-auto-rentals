/**
 * Scheduled Worker: nightly 90-day receipt archive from R2 to Google Drive (FE-48). NOT deployed by
 * this repo's CI or by Pages; an operator deploys it once (docs/receipts-storage-migration.md).
 *
 * Why a sibling Worker and not workers/receipts-usage: the usage check needs only the bucket and
 * stays that way (no D1, no Google secrets). This job needs D1 and the Drive secrets, so it gets its
 * own Worker with exactly three things: the RECEIPTS bucket, the portal DB, and the GOOGLE_DRIVE_*
 * secrets. D1 bindings cannot be narrowed to tables, so the code is the boundary: it reads and
 * updates only expense_files' location columns, writes only receipt_archive_runs, and (FE-49 orphan
 * sweep) deletes expense_files rows that nothing refers to any more, after deleting their objects.
 */
import type { PortalD1 } from "../../lib/portal/d1";
import { DriveClient, driveConfigFromEnv, type DriveEnv } from "../../lib/portal/drive";
import { runArchive, type ArchiveR2, DEFAULT_ARCHIVE_MAX_FILES } from "../../lib/portal/receipts-archive";

export interface Env extends DriveEnv {
  RECEIPTS: ArchiveR2;
  DB: PortalD1;
  /** "0" means real runs. Anything else (including unset) is a dry run that writes nothing. */
  ARCHIVE_DRY_RUN?: string;
  ARCHIVE_MAX_FILES?: string;
}

type ScheduledContext = { waitUntil(promise: Promise<unknown>): void };

export async function archiveFromEnv(env: Env, now = new Date()): Promise<unknown> {
  const config = driveConfigFromEnv(env);
  if (!config) {
    console.log(JSON.stringify({ receiptsArchive: true, event: "skipped", reason: "drive_not_configured" }));
    return null;
  }
  const max = Number(env.ARCHIVE_MAX_FILES ?? "");
  return runArchive({
    db: env.DB,
    r2: env.RECEIPTS,
    drive: new DriveClient(config),
    now,
    dryRun: (env.ARCHIVE_DRY_RUN ?? "1").trim() !== "0",
    maxFiles: Number.isFinite(max) && max > 0 ? max : DEFAULT_ARCHIVE_MAX_FILES,
  });
}

const worker = {
  async scheduled(_event: unknown, env: Env, ctx: ScheduledContext): Promise<void> {
    ctx.waitUntil(
      archiveFromEnv(env).catch((error) => {
        console.log(JSON.stringify({ receiptsArchive: true, event: "run_error", reason: String(error instanceof Error ? error.message : error).slice(0, 200) }));
      })
    );
  },
  async fetch(): Promise<Response> {
    return new Response("not found", { status: 404 });
  },
};

export default worker;
