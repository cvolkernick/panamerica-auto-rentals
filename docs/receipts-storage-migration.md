# Receipt storage: moving from R2 to Google Drive (FE-46)

Receipt files (docs/receipts.md) live in a private R2 bucket, `panamerica-receipts`. R2's free tier
is **10 GB-month**. The plan is to move the files to Google Drive (the Panamerica account) **before**
R2 would ever charge for overage. This change makes that move a config flip plus a copy script, with
**no schema change**. Nothing here moves any file by itself.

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
  - **The Drive adapter is a stub today.** `drive` and `dual` fail closed (503) until a real one
    replaces `DriveReceiptStorage` and `createDriveStorage` in `lib/portal/receipts.ts`. That is step 1
    of the cutover, and it goes through the normal PR gate.
- **Backend-neutral keys.** `expense_files.r2_key` holds `receipts/<uuid>`. That value is not an R2
  path; it is the neutral object key, and the column name is just history. The Drive adapter names
  each Drive file exactly that key inside one folder, so a key finds the same file on either backend.
  No new column, no migration.
- **Copy and verify script** (`scripts/receipts-copy-to-drive.ts`, logic in
  `lib/portal/receipts-migration.ts`). Dry run by default.
- **Usage check** (`workers/receipts-usage`, logic in `lib/portal/receipts-usage.ts`) and the admin-only
  banner.

## Cutover, step by step

Each step is safe to stop after. Rollback for each is in the next section.

1. **Prepare Drive (operator, once).** In the Panamerica Google account: create a folder
   `Panamerica receipts` (private, not shared by link). Create an OAuth client and mint a refresh token
   for that account. Use the `drive` scope if the folder is created by hand in Drive's own UI. The narrower
   `drive.file` scope only works if the same OAuth client creates the folder. Keep the client ID, secret, refresh token and the
   folder ID in the operator's secret store. They are never committed. Cloudflare Pages secrets:
   `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN`,
   `GOOGLE_DRIVE_RECEIPTS_FOLDER_ID` (the adapter and the script use the same names).
2. **Ship the real Drive adapter** (PR, gated). Replace the stub. Tests with a fake Drive; one live
   probe file in and out of the folder before merge.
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
