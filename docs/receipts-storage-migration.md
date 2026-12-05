# Receipt storage: moving from R2 to Google Drive (FE-46)

Receipt files (docs/receipts.md) live in a private R2 bucket, `panamerica-receipts`. R2's free tier
is **10 GB-month**. The plan is to move the files to Google Drive (the Panamerica account) **before**
R2 would ever charge for overage. This change makes that move a config flip plus a copy script, with
**no schema change**. Nothing here moves any file by itself.

Since FE-48 there is also a **nightly 90-day archive** (section "90-day archive" below): receipts
uploaded more than 90 days ago move to Drive automatically, so R2 only ever holds about the last 90
days. The 7/8 GB banner and the full cutover below stay as the backstop.

## Triggers

Cloudflare counts decimal gigabytes (1 GB = 1,000,000,000 bytes). A daily check (below) sums the
bucket and records one of three levels:

| Bucket size | Level | What happens |
| --- | --- | --- |
| under 7 GB | ok | Nothing. |
| 7 GB up to 8 GB | warn | Admin banner on `/admin/` ("plan the move"). Grok is notified once. Prepare: make sure the Drive adapter and folder are ready. |
| 8 GB and up | migrate | Admin banner ("start moving now"). Grok is notified once more. **Start the cutover below.** |

Why 8 GB and not 10: the copy takes days of calendar time (soak included), uploads keep arriving, and
the free limit is measured as GB-month, so there must be headroom. Do not wait for 10 GB.

Rough scale: a phone photo receipt is 1 to 4 MB (the cap is 10 MB), so 8 GB is on the order of
2,000 to 8,000 files. The daily check will tell us the real number; at today's volume this is far off.

## What was built

- **Storage adapter** (`lib/portal/receipts.ts`). Every read and write goes through three methods,
  `put`, `get`, `delete`. The R2 binding is the R2 adapter as is. `RECEIPTS_BACKEND` picks:
  - unset, blank or `r2`: R2 only. **This is today's behavior, unchanged** (the adapter handed to the
    routes is the `RECEIPTS` binding itself).
  - `dual`: every write goes to R2 and Drive and succeeds only if both do (if Drive fails the R2 write
    is undone and the upload answers an error). Reads use `RECEIPTS_READ_FROM` (`r2` by default, or
    `drive`) first and fall back to the other copy.
  - `drive`: Google Drive only.
  - Anything else, or a backend that is not ready, answers `503 receipts_unavailable`. It never
    quietly falls back to R2.
  - **The Drive adapter is real since FE-48** (`lib/portal/drive.ts`, Drive REST over fetch, scope
    `drive.file`). `drive` and `dual` still fail closed (503) while the `GOOGLE_DRIVE_*` secrets are
    not set.
- **Backend-neutral keys.** `expense_files.r2_key` holds `receipts/<uuid>`. That value is not an R2
  path; it is the neutral object key, and the column name is just history. On Drive the key is stored
  in the file's `appProperties.objectKey` (the Drive name is the key too), so a key finds the same file
  on either backend. The 90-day archive adds location columns in migration 0019 (below); the key
  itself never changes.
- **Copy and verify script** (`scripts/receipts-copy-to-drive.ts`, logic in
  `lib/portal/receipts-migration.ts`). Dry run by default.
- **Usage check** (`workers/receipts-usage`, logic in `lib/portal/receipts-usage.ts`) and the admin-only
  banner.

## Cutover, step by step

Each step is safe to stop after. Rollback for each is in the next section.

1. **Prepare Drive (operator, once).** Same as "One-time Google setup" in the 90-day archive section:
   the app creates its own private folder (scope `drive.file`), so nothing is made by hand. For the copy
   script, set `GOOGLE_DRIVE_RECEIPTS_FOLDER_ID` to that folder's id (Drive shows it in the folder URL).
   Secrets are never committed. Names: `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`,
   `GOOGLE_DRIVE_REFRESH_TOKEN`, optional `GOOGLE_DRIVE_RECEIPTS_FOLDER_ID`.
2. **Ship the real Drive adapter** (done in FE-48). One live probe file in and out of the folder
   before relying on it.
3. **Dry run the copy** against production, read only (see "Running the copy script"). It must show
   counts matching D1 and R2 and no problems. Nothing is written.
4. **Dual-write on.** Set `RECEIPTS_BACKEND=dual` (leave `RECEIPTS_READ_FROM` unset, so reads are still
   R2 first) and redeploy. From now on every new upload lands in both. Do this **before** the bulk copy
   so there is no gap of files uploaded between the copy and the flip.
5. **Copy existing objects.** Run the script with `--execute` (needs `RECEIPTS_COPY_CONFIRM=yes`). It
   copies only keys not already in Drive, refuses any object whose bytes do not match its D1 sha256,
   and is safe to re-run.
6. **Verify counts and checksums.** Run the dry run again. Pass means: D1 rows = R2 objects = Drive
   files, no orphans, every R2 object's sha256 equals D1's, and every Drive file's `sha256Checksum`
   equals D1's. Also open three receipts through the portal as an admin.
7. **Flip reads.** Set `RECEIPTS_READ_FROM=drive`, redeploy. Reads now come from Drive first and fall
   back to R2. Writes are still on both.
8. **Soak** for 3 to 7 days. Watch for 503s or missing receipts. Re-run the dry run once at the end.
9. **Drive only.** Set `RECEIPTS_BACKEND=drive`, redeploy. R2 now receives nothing. It still holds a
   full, verified copy as the safety net.
10. **Retire R2.** After 30 days with no problems: take a final dry-run report, then in the Cloudflare
    dashboard empty and delete the bucket (an operator action, never the app's, since the app never
    deletes objects), remove the `RECEIPTS` binding, and delete the usage Worker.

## Rollback

| If you are at | Roll back by |
| --- | --- |
| 2 or 3 | Nothing changed in production. Revert the PR. |
| 4 (dual, reads R2) | `RECEIPTS_BACKEND` unset (or `r2`), redeploy. R2 is complete; Drive just holds extras. |
| 5 or 6 | Same. The copy only adds files to Drive; it never deletes from R2. |
| 7 or 8 (dual, reads Drive) | `RECEIPTS_READ_FROM` unset, redeploy. Reads go back to R2, which has every file because dual kept writing to it. |
| 9 (Drive only) | Files uploaded since step 9 exist only in Drive. Set `RECEIPTS_BACKEND=dual` with `RECEIPTS_READ_FROM=drive` to keep serving everything, then run a reverse copy of the missing keys before going back to R2. Avoid by not skipping the soak. |
| 10 | Not reversible. That is why it waits 30 days. |

A config change needs a redeploy for Pages Functions to pick it up. The routes themselves are
unchanged; a wrong or unready value gives 503 on receipt routes only, and expenses without a file
keep working.

## Running the copy script

Read only (the default):

```
npx wrangler d1 execute panamerica-portal --remote --json \
  --command "SELECT r2_key, size_bytes, sha256, content_type FROM expense_files" > inventory.json
R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
  npx tsx scripts/receipts-copy-to-drive.ts --inventory inventory.json
```

- It lists R2 (S3 API, read only), reads D1's inventory, lists Drive if Drive is configured (otherwise it
  assumes Drive is empty and says so), plans what to copy, and checks counts, sizes and every R2
  object's sha256 against D1. `--no-hash` skips the byte check for a quick count.
- Writing to Drive needs all of: `--execute`, `RECEIPTS_COPY_CONFIRM=yes`, and the
  `GOOGLE_DRIVE_*` variables. Without them it refuses (exit 2).
- The R2 credentials should be an R2 API token limited to read on this one bucket. Credentials come
  from the environment, are never printed, and nothing secret is in the repo.
- Exit codes: 0 clean, 1 problems found, 2 bad usage or missing config.
- `inventory.json` lists file names and sizes only, no file contents. Delete it when done.

## Usage check (daily cron)

Pages has no cron, so a tiny separate Worker runs it: `workers/receipts-usage`. It has one binding (the
receipts bucket), no D1 access, and no public URL.

- Each day at 09:17 UTC it lists the bucket (up to 40 pages of 1,000 objects, inside the Workers free
  plan's limits; a bigger bucket is flagged "partial" and the number is a floor), sums the bytes, and
  writes `_meta/receipts-usage.json` into the same bucket.
- The portal's `GET /api/portal/admin/receipts-storage` (admin only) reads that object. The admin page
  shows the banner at 7 GB and above, and nothing below. If the check has not run for 72 hours the
  response carries `stale: true` (API only, no extra UI).
- **Notify.** At 7 GB and again at 8 GB it POSTs JSON to `GROK_ALERT_WEBHOOK` once per level, to Grok
  and not to Chris. It is **unset today**, so no notification is sent; the banner and the record still
  work, and the first run after it is set sends the pending alert. A failed POST is retried the next
  day. Only `https://` URLs are called. If usage drops and climbs again it alerts again.
- Payload: `{ source, level, text, usedBytes, objectCount, warnAtBytes, migrateAtBytes, freeTierBytes,
  partial, checkedAt }`. `text` is a one-line message. Optional `GROK_ALERT_TOKEN` is sent as
  `Authorization: Bearer`.

### Wiring it (operator, once; not done by this change)

1. The Worker, the bucket and the Pages project must be in the **same Cloudflare account** (R2
   bindings do not cross accounts). Check `bucket_name` in `workers/receipts-usage/wrangler.toml`.
2. Deploy: `npx wrangler deploy --config workers/receipts-usage/wrangler.toml`.
3. To notify Grok: Grok provides an https endpoint that accepts a JSON POST. Then
   `npx wrangler secret put GROK_ALERT_WEBHOOK --config workers/receipts-usage/wrangler.toml`
   (and `GROK_ALERT_TOKEN` if the endpoint wants a bearer token). Paste the value at the prompt; never
   put it in a file or chat.
4. Test it once without waiting a day: `npx wrangler dev --config workers/receipts-usage/wrangler.toml
   --test-scheduled`, then request `/__scheduled` locally (a local bucket, not production).
5. After the first scheduled run, `GET /api/portal/admin/receipts-storage` as an admin shows the level.

Alternative if a Worker is not wanted: a scheduled job anywhere that runs the same `runUsageCheck`
with R2 S3 credentials. The Worker is preferred because it needs no extra credentials.

## 90-day archive (FE-48)

Every night a scheduled Worker moves receipts **uploaded more than 90 days ago** from R2 to the
Panamerica Google Drive (panamerica.cars@gmail.com). There is no button. Owners, managers and admins
see no difference: `GET /api/portal/files/:id` keeps the same URL and the same who-may-open rule, and
the portal streams an archived file from Drive itself (never a Drive link, never a redirect, never a
shared file).

### What runs where

| Piece | Where | Notes |
| --- | --- | --- |
| Job logic | `lib/portal/receipts-archive.ts` | `runArchive()`; fully tested against fakes. |
| Drive client | `lib/portal/drive.ts` | Drive REST via fetch. Scope `drive.file` only. Token refresh, one retry on 401. |
| Worker | `workers/receipts-archive` | Cron `37 8 * * *` (3:37 AM Eastern Standard). Bindings: `RECEIPTS` (R2), `DB` (D1). Secrets: the three `GOOGLE_DRIVE_*`. `workers_dev = false`. **Not deployed by CI.** |
| Download | `lib/portal/receipts.ts` `receiptDownload` | Reads the row's location; R2 rows exactly as before, Drive rows streamed from Drive. |
| Schema | `migrations/0019_receipt_storage_location.sql` | **Migration flag.** Adds `storage_backend` (`r2`/`drive`, default `r2`), `drive_file_id`, `archived_at`, `r2_deleted_at` to `expense_files`, and the `receipt_archive_runs` table. |

Why a sibling Worker and not `workers/receipts-usage`: the usage check only needs the bucket and keeps
no D1 or Google access. The archive needs D1 and Drive secrets, so it gets its own Worker with only
those. It lives on the same Cloudflare account as the bucket (9b78...), because an R2 binding cannot
cross accounts. D1 bindings cannot be limited to tables, so the code is the boundary: it reads and
updates only the `expense_files` location columns and writes only `receipt_archive_runs`.

### Per file, in order

1. Read the bytes from R2.
2. Check size and sha256 against the `expense_files` row. A mismatch stops here.
3. Look for this key's Drive copy from an earlier interrupted run (`appProperties.objectKey`). A copy
   that matches is reused; a copy that does not is deleted and replaced.
4. Upload (multipart). The Drive name is the neutral key, never the person's file name.
5. Verify the Drive copy: size, and Drive's `sha256Checksum` (or download and hash it if Drive did not
   give one). A bad copy is deleted from Drive.
6. Record: `storage_backend='drive'`, `drive_file_id`, `archived_at`, only if the row still says `r2`.
7. Delete from R2, then set `r2_deleted_at`.

A failure at any step leaves the file on R2 and readable as before, logs one JSON line
(`{"receiptsArchive":true,"event":"file_failed","fileId":..,"step":..,"reason":..,"leftOn":"r2"}`; no
names, no keys, no secrets) and adds one to `failed` in that night's `receipt_archive_runs` row. If
only step 7 failed, the row already points at the verified Drive copy and the next night's cleanup pass
re-checks the Drive copy and then deletes the R2 one.

- **Cutoff.** Strictly older than 90 days at run time (`created_at < now - 90 days`, UTC). 89 days and
  exactly 90 days stay; 91 days moves.
- **Re-runs.** Safe any time. Only rows still on `r2` are picked; a verified Drive copy is reused, not
  duplicated; a second run the same night does nothing.
- **Per-run cap.** `ARCHIVE_MAX_FILES` (default 8) keeps one run inside the Workers subrequest limit.
  Any backlog moves over the following nights.
- **Dry run.** `ARCHIVE_DRY_RUN` is `"1"` in `wrangler.toml`, so the first deploy only reads and logs
  `would_archive` / `would_clean` lines. It writes nothing anywhere: no Drive folder or file, no D1
  change, no run row, no R2 delete. Set it to `"0"` and redeploy after a clean dry run.
- **Before 0019.** The portal treats every file as R2 (as today) and the job logs
  `migration_0019_pending` and does nothing.
- **No Drive secrets.** The job logs `drive_not_configured` and does nothing. A Drive-backed file then
  answers `503 receipts_unavailable` (`not_configured`) to people allowed to open it, still 404 to
  everyone else. A Drive outage answers 503 `drive_error`; a file Drive no longer has answers 404.

### Deleted expenses and orphans (FE-49)

- A file counts as a candidate only while it has a parent (an expense, or a request entry). A file
  whose expense was deleted is never copied to Drive.
- **Orphan sweep**, first in every run: files with no parent that are more than 24 hours old (an upload
  and its expense land together, so a fresh upload is never caught) get their object(s) and row
  removed, up to `ARCHIVE_MAX_FILES`. For an `r2` row any stray Drive copy from an interrupted run is
  removed by its key. This also retries a portal delete whose storage call failed (the portal keeps
  the row for exactly this). Dry run lists `would_remove_orphan` and changes nothing. The Worker
  therefore now also deletes `expense_files` rows (only parentless ones, after their objects).
- **Expense deleted mid-archive:** if the row is gone when the job reaches `record` (or the R2 object
  is already gone at `r2_get`), the job deletes any Drive copy it made or reused, logs
  `file_deleted_mid_archive`, counts the file as `skipped_deleted` (not a failure) and moves on.

### One-time Google setup

**Prerequisites (whoever administers the Panamerica Google account, in Google Cloud Console signed in
as panamerica.cars@gmail.com; about 10 minutes):**

1. Pick or create a Google Cloud project owned by panamerica.cars@gmail.com and enable the
   **Google Drive API**.
2. OAuth consent screen (Google Auth Platform): user type **External**, app name "Panamerica portal",
   add the scope `https://www.googleapis.com/auth/drive.file`, then **Publish app** (status "In
   production"). `drive.file` is a non-sensitive scope, so no Google review is needed. Do not leave it
   in "Testing": refresh tokens of Testing apps expire after 7 days and the archive would stop.
3. Clients, **Create client**, type **TVs and Limited Input devices**, name "Panamerica receipts
   archive". Download the JSON to the operator machine (it holds the client secret; never commit it;
   `client_secret*.json` and `/.secrets/` are git-ignored).

**Capture the refresh token (operator runs, account owner clicks once):**

```bash
npx tsx scripts/drive-oauth-device.ts --client-file /path/to/client_secret.json
```

It prints a short URL (`https://www.google.com/device`) and a code. **The one step for the account
owner:** open that URL signed in as panamerica.cars@gmail.com, type the code, click **Allow**. The
script then writes the refresh token to `.secrets/drive-refresh-token` (mode 600). It never prints it.

**Load the secrets (operator), without the token touching the terminal:**

```bash
# Pages (to stream archived files)
npx wrangler pages secret put GOOGLE_DRIVE_CLIENT_ID     --project-name panamerica-site
npx wrangler pages secret put GOOGLE_DRIVE_CLIENT_SECRET --project-name panamerica-site
npx wrangler pages secret put GOOGLE_DRIVE_REFRESH_TOKEN --project-name panamerica-site < .secrets/drive-refresh-token
# Archive Worker
npx wrangler secret put GOOGLE_DRIVE_CLIENT_ID     --config workers/receipts-archive/wrangler.toml
npx wrangler secret put GOOGLE_DRIVE_CLIENT_SECRET --config workers/receipts-archive/wrangler.toml
npx wrangler secret put GOOGLE_DRIVE_REFRESH_TOKEN --config workers/receipts-archive/wrangler.toml < .secrets/drive-refresh-token
```

### Go-live order (each step gated by Grok)

1. Apply `migrations/0019_receipt_storage_location.sql` to `panamerica-portal`.
2. Deploy the Pages build that reads the location columns (this PR). Nothing changes yet: every row is `r2`.
3. One-time Google setup above; Pages and Worker secrets.
4. Put the D1 id in `workers/receipts-archive/wrangler.toml` (kept out of git) and deploy the Worker,
   still `ARCHIVE_DRY_RUN = "1"`. Check the next night's log lines (`npx wrangler tail`).
5. Set `ARCHIVE_DRY_RUN = "0"`, redeploy. Check `receipt_archive_runs` the next morning, and open one
   archived receipt as admin and as its car's owner.

### Rollback

- Stop: set `ARCHIVE_DRY_RUN = "1"` (or delete the Worker). Nothing else moves.
- Archived files keep working from Drive as long as the Pages Drive secrets stay set. To bring a file
  back to R2, copy its Drive bytes to the same key in R2 and set `storage_backend='r2'`,
  `drive_file_id=NULL` on its row. The key never changed, so nothing else needs editing.
- 0019 is additive; the columns can stay even if the archive is never turned on.

## Time estimate

Estimates, not measurements. They assume about 5 MB/s sustained to Drive from a laptop and about half a
second of API overhead per file.

| Step | Effort |
| --- | --- |
| 1. Google account setup | about 1 hour, once |
| 2. Real Drive adapter, tests, PR and gate | about half a day of engineering plus the gate |
| 3, 4. Dry run, dual-write on | under 30 minutes |
| 5. Bulk copy of 8 GB | 3 MB average (about 2,700 files): about 50 minutes. 1 MB average (about 8,000 files): about 1.5 hours. Re-runnable. |
| 6. Verify (hash pass) | about 10 to 20 minutes |
| 7, 8. Flip reads and soak | minutes to flip, 3 to 7 days of watching |
| 9, 10. Drive only, retire R2 | minutes each, 30 days apart |

Hands-on time is roughly one working day. Elapsed time is about a week to Drive-only and about five
weeks to a deleted bucket. Because 8 GB leaves 2 GB of headroom and the copy itself takes hours, the
cutover finishes well before R2 would charge.
