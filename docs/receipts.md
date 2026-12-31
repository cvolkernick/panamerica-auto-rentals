# Expense receipts and invoices (FE-25, phase 1)

An admin can attach one receipt or invoice file to a ledger expense. The car's owner sees it as a
**Receipt** link on that expense. Manager submit and the approvals queue (FE-25) reuse this
file table and the same file route. A manager upload is optional: if `RECEIPTS` is not
bound, the request is still saved and the page says uploads are not switched on.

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
| `DELETE /api/portal/admin/cars/:id/expenses/:eid/file` | admin | Removes the receipt: unlinks it, then deletes the file row and the stored object (R2 or Drive), unless a request entry still points at it. |
| `GET /api/portal/files/:id` | signed in | 404 for anyone not allowed. `inline` for PDF/JPG/PNG, `attachment` for HEIC. `Cache-Control: private, no-store`, `nosniff`. |

| `POST /api/portal/admin/business-financials/expenses` | admin | JSON as before, or multipart with `data` and an optional `file` (migration 0040). |
| `PUT /api/portal/admin/business-financials/expenses/:id/file` | admin | multipart `file`. Adds or replaces a business expense receipt. |
| `DELETE /api/portal/admin/business-financials/expenses/:id/file` | admin | Removes it for good. The expense stays. Deleting the expense removes it too. |

All writes need the CSRF token like every other portal write. The team connector tokens cannot reach
any of these session routes; they have their own token-gated receipt routes (below).

## Business expense receipts (FE-134, migration 0040)

`business_expenses.file_id` points at the same `expense_files` table, so business receipts share the bucket,
the type sniff, the 10 MB cap, cleanup and the 90-day archive. Only admins can open them: `GET /api/portal/files/:id`
answers 404 to every owner and manager for a business expense file. Every "does anything still point at this file"
check (file route, cleanup, nightly orphan sweep and archive) reads one list, `receiptParentTables()`, which adds
`business_expenses` once 0040 is applied. **Deploy the receipts-archive Worker from this commit before applying 0040**
(or at least before the first business receipt is uploaded), or its orphan sweep would delete business receipts after
24 hours. Before 0040: the page and every route without a file work as before (`receiptsEnabled: false`); a request
that carries a business receipt answers `503 receipts_unavailable` / `migration_pending` and saves nothing.

Rollback: `DROP INDEX IF EXISTS idx_business_expenses_file; ALTER TABLE business_expenses DROP COLUMN file_id;`
(files attached only to business expenses then become orphans and are swept after 24 hours; restore the Time Travel
bookmark instead to keep them).

## Team connector receipts (FE-134)

| Route | Full | Read | Expense | Payout / ops payout |
| --- | --- | --- | --- | --- |
| `POST /api/portal/team/cars/:id/expenses` (multipart `data` + `file`) | yes | 403 | 403 approval_required | 403 |
| `GET /api/portal/team/cars/:id/expenses/:eid/receipt` | yes | yes | yes | 403 |
| `PUT /api/portal/team/cars/:id/expenses/:eid/receipt` | attach or replace | 403 | attach only when none (409 `receipt_exists`) | 403 |
| `DELETE /api/portal/team/cars/:id/expenses/:eid/receipt` | yes | 403 | 403 | 403 |
| `POST /api/portal/team/business-expenses` (JSON, or multipart `data` + `file`) | yes | 403 | 403 | 403 |
| `GET /api/portal/team/business-expenses/:id` | yes | yes | 403 | 403 |
| `PATCH /api/portal/team/business-expenses/:id` | yes | 403 | 403 | 403 |
| `GET /api/portal/team/business-expenses/:id/receipt` | yes | yes | 403 | 403 |
| `PUT` / `DELETE /api/portal/team/business-expenses/:id/receipt` | yes | 403 | 403 | 403 |

Team expense JSON now carries `receipt: { id, name, type, sizeBytes } | null` (never a URL or storage key). Car expense
receipt changes are `team_write_log` rows (`expense.update`, before/after = receipt metadata; a create with a file
puts the receipt in `after_json`). Business expenses have no car, so their team writes are one structured log line
(`{"teamWrite": "business_expense.create" | ...}`). MCP tools: `panam_add_expense(receipt_path=...)`,
`panam_attach_expense_receipt`, `panam_remove_expense_receipt`, `panam_download_expense_receipt`,
`panam_add_business_expense`, `panam_get_business_expense`, `panam_update_business_expense`,
`panam_attach_business_expense_receipt`, `panam_remove_business_expense_receipt`,
`panam_download_business_expense_receipt`.

## Who can open a file

- Admin: every file that still has a parent (an expense or a request entry). A file with no parent
  is an orphan and answers 404 to everyone, admin included.
- A car's owner: a file only when it is on one of that car's ledger expenses (`expenses.file_id`).
  Later FE-25 PRs set that only for expenses billed to the owner, so an internal-expense file is
  never reachable by an owner.
- The manager who submitted a request: the files on their own request entries, any status. Another manager's file is 404.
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
- See "Deleting" below: deleting an expense, or removing or replacing its file, removes the stored
  object too.

## Deleting (FE-49)

Every path that deletes an expense (admin `DELETE .../expenses/:eid`, the team connector's own
`DELETE`) or removes or replaces its file (`DELETE`/`PUT .../file`) deletes the linked file for good:
the stored object first, on whichever backend holds it, then the `expense_files` row.

- **Where the object is:** an `r2` row is deleted through the configured adapter (R2, Drive, or both
  when dual). A `drive` row (archived) is deleted from Drive by `drive_file_id`, and from R2 as well
  when `r2_deleted_at` is still empty (the archive's R2 delete had failed).
- **Shared files:** a file also pointed at by a request entry (approved owner-billed entries share it
  with the ledger expense) stays until nothing refers to it.
- **A storage failure never fails the delete and is never silent:** one `console.error` line
  (`[receipts] STORAGE DELETE FAILED for file N (receipts/<uuid>) on r2|drive|storage ...`) and one
  structured line (`{"receiptsCleanup":"storage_delete_failed","fileId","objectKey","backend","driveFileId","where","step","reason","context"}`).
  The row is **kept** (it is the only pointer to the object). That is safe: the file route requires a
  parent, so a parentless row is never served. The nightly archive job's orphan sweep retries it.
- **The row delete is a compare-and-delete** on `storage_backend`, so a file the archive job moved to
  Drive between the read and the delete is noticed, looked at again, and removed from Drive too.
- **The file route** answers 404 when the parent expense (or request entry) no longer exists, for
  everyone. The who-may-open check runs before any storage call.
- No migration. No visible UI change.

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
