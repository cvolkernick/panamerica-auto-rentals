-- Where each receipt's bytes live (FE-48: nightly 90-day archive from R2 to Google Drive).
-- Additive only: four columns on expense_files with safe defaults, plus one run-log table.
-- Every existing row reads as storage_backend = 'r2', which is exactly where it is today.
-- The object key in r2_key stays backend-neutral (receipts/<uuid>) and never changes.
-- Apply once with wrangler d1 execute --file BEFORE deploying the archive Worker. The portal also
-- works without it (every file is treated as R2 and the archive job does nothing).
-- Do not apply this from a deploy step or against production as part of the implementation PR.

-- 'r2' until the archive job has copied, verified and recorded a Drive copy; then 'drive'.
ALTER TABLE expense_files ADD COLUMN storage_backend TEXT NOT NULL DEFAULT 'r2'
  CHECK (storage_backend IN ('r2', 'drive'));
-- Google Drive file id of the verified copy. Set together with storage_backend = 'drive'.
ALTER TABLE expense_files ADD COLUMN drive_file_id TEXT
  CHECK (drive_file_id IS NULL OR length(drive_file_id) BETWEEN 10 AND 200);
-- When the Drive copy was recorded (ISO UTC).
ALTER TABLE expense_files ADD COLUMN archived_at TEXT;
-- When the R2 copy was deleted after the Drive copy was recorded. NULL with storage_backend =
-- 'drive' means the R2 delete is still owed; the next run retries it.
ALTER TABLE expense_files ADD COLUMN r2_deleted_at TEXT;

CREATE INDEX expense_files_archive_idx ON expense_files (storage_backend, created_at);

-- One row per real (non-dry) archive run. Counts only: no keys, names or ids of people.
CREATE TABLE receipt_archive_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  cutoff TEXT NOT NULL,
  candidates INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  r2_cleaned INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ok', 'partial', 'error')),
  error TEXT
);
