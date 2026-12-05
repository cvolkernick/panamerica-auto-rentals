# Expense receipts and invoices (FE-25, phase 1)

An admin can attach one receipt or invoice file to a ledger expense. The car's owner sees it as a
**Receipt** link on that expense. This phase adds files only: no manager submit flow, no approvals
queue changes. (Those are later FE-25 PRs and reuse the same file table and file route.)

## What it does

- Admin expense form (car page): optional file field. One file, PDF, JPG, PNG or HEIC, up to 10 MB.
  Reference only. Nothing is read, scanned or OCR'd.
- Ledger rows (admin and owner): a **Receipt** link that opens in its own tab. Never inline.
- Edit an expense: shows the current file with **Remove receipt**; choosing a file replaces it.
- Files open only through `GET /api/portal/files/:id` (signed-in session, no public URL).

## Routes

| Route | Who | Notes |
| --- | --- | --- |
| `POST /api/portal/admin/cars/:id/expenses` | admin | JSON as before, or `multipart/form-data` with `data` (the same JSON) and an optional `file`. |
| `PUT /api/portal/admin/cars/:id/expenses/:eid/file` | admin | multipart `file`. Adds or replaces the receipt. |
| `DELETE /api/portal/admin/cars/:id/expenses/:eid/file` | admin | Unlinks the receipt. The stored object and its row stay on record. |
| `GET /api/portal/files/:id` | signed in | 404 for anyone not allowed. `inline` for PDF/JPG/PNG, `attachment` for HEIC. `Cache-Control: private, no-store`, `nosniff`. |

All writes need the CSRF token like every other portal write. The team connector tokens cannot reach
any of these routes, and connector expense output carries no receipt data.

## Who can open a file

- Admin: every file.
- A car's owner: a file only when it is on one of that car's ledger expenses (`expenses.file_id`).
  Later FE-25 PRs set that only for expenses billed to the owner, so an internal-expense file is
  never reachable by an owner.
- The manager who submitted a request: the files on their own request entries (used by a later PR).
- Everyone else: 404.

## Storage and failure behavior

- Bytes live in a private R2 bucket bound as `RECEIPTS` (Pages project, Functions binding). Keys are
  random (`receipts/<uuid>`), never the file name. Metadata is in D1 `expense_files` (migration 0018).
- The type is found from the file's first bytes. The extension and browser type are ignored.
- R2 is written first, then the D1 row, then the expense. If a later step fails the earlier ones are
  removed again.
- **No `RECEIPTS` binding:** a request that carries a file answers `503 {"error":"receipts_unavailable","reason":"not_configured"}`
  and saves nothing. Expenses without a file work as before. The admin form shows "Receipt upload is
  not switched on yet" instead of the file field. Existing Receipt links answer 503 until it is bound.
- **Migration 0018 not applied:** the same 503 with `reason: "migration_pending"`. Reads fall back to
  "no receipts", so deploying before the migration is safe.
- The app never deletes objects (audit trail). Unlinking or replacing leaves the old object in the bucket.

## 90-day archive to Google Drive (FE-48)

Receipts uploaded more than 90 days ago are moved nightly from R2 to the Panamerica Google Drive and
streamed from there through the same `GET /api/portal/files/:id` (same auth, no Drive links). See
docs/receipts-storage-migration.md, "90-day archive". Migration 0019 records where each file lives.

## Moving to Google Drive later (FE-46)

Reads and writes go through a storage adapter chosen by `RECEIPTS_BACKEND` (unset = `r2`, exactly the
behavior above). The plan to move to Google Drive before R2's 10 GB-month free tier is passed, the 7 GB
and 8 GB triggers, the cutover and rollback, the copy script and the daily usage check are in
[receipts-storage-migration.md](./receipts-storage-migration.md). `expense_files.r2_key` holds the
backend-neutral key (`receipts/<uuid>`), so the move needs no schema change.

## One-time setup (operator, not part of this change)

See the PR description. In short: create a private R2 bucket (no public access, no r2.dev domain),
bind it as `RECEIPTS` on the Pages production project, apply `migrations/0018_expense_files.sql`
with `wrangler d1 execute --remote`, then redeploy so Functions see the binding.
