-- Receipt and invoice files for expenses (FE-25 PR 1). Additive only: one new table and two
-- nullable columns. Nothing is backfilled and no existing row changes.
-- The file bytes live in a private R2 bucket (binding RECEIPTS). This table holds only metadata.
-- Files are reference only: never read, scanned or OCR'd. They are served only through the
-- auth-gated GET /api/portal/files/:id, never by a public URL.
-- Apply once with wrangler d1 execute --file BEFORE the deploy that reads it. The code also
-- falls back to "no receipts" if this has not been applied yet. Do not apply this from a deploy
-- step or against production as part of the implementation PR.

PRAGMA foreign_keys = ON;

CREATE TABLE expense_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  -- Random object key inside the bucket (receipts/<uuid>). Never derived from the file name.
  r2_key TEXT NOT NULL UNIQUE CHECK (length(r2_key) BETWEEN 10 AND 120),
  -- Cleaned display name only. Never used in a path.
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  -- The type found by looking at the file's first bytes, not the type the browser claimed.
  content_type TEXT NOT NULL CHECK (
    content_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/heic')
  ),
  size_bytes INTEGER NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  uploaded_by INTEGER NOT NULL,
  FOREIGN KEY (uploaded_by) REFERENCES owners (id) ON DELETE RESTRICT
);

-- The ledger expense's receipt. Set only for admin-form uploads and (later) owner-billed approvals,
-- which is what makes a file visible to the car's owner. Internal-expense files never go here.
ALTER TABLE expenses ADD COLUMN file_id INTEGER REFERENCES expense_files (id) ON DELETE RESTRICT;

-- The file on a stored expense request entry (later PRs). Visible to the submitter and admin.
ALTER TABLE expense_request_entries ADD COLUMN file_id INTEGER REFERENCES expense_files (id) ON DELETE RESTRICT;

CREATE INDEX idx_expenses_file ON expenses (file_id) WHERE file_id IS NOT NULL;
CREATE INDEX idx_expense_request_entries_file ON expense_request_entries (file_id) WHERE file_id IS NOT NULL;
