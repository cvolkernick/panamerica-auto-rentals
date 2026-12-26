-- FE-190 quote, invoice and statement files on maintenance items. Additive only: one new table and two indexes.
-- No existing table, column or row changes, and no money table is touched.
--
-- Managers often have a quote, invoice or statement as an image or PDF rather than a web link. This table links a
-- maintenance item to a file already stored the same way expense receipts are: metadata in expense_files (0018), bytes
-- in the private RECEIPTS bucket, the same type sniff (PDF, JPEG, PNG, HEIC) and 10 MB cap, and the same auth-gated
-- GET /api/portal/files/:id route. Files are reference only: never read, scanned or OCR'd.
--
-- file_id has no REFERENCES clause on purpose, matching 0040_expense_receipts.sql: the code keeps the link honest.
-- Files are written only through storeReceipt. Removing an attachment is a soft remove (removed_at, removed_by), and
-- every "does anything still point at this file" check (file route, cleanup, nightly orphan sweep and archive) reads
-- the same receiptParentTables list, which counts only active rows (removed_at IS NULL).
--
-- Apply once, by hand, after a full D1 export and a D1 Time Travel bookmark. Do not apply it from a deploy step.
-- Order: (1) deploy the receipts-archive Worker from this commit or later (its orphan sweep must know
-- maintenance_item_files holds files; the code is safe before this migration), (2) apply this file, (3) deploy Pages.
-- Before it is applied every maintenance page and route keeps working: item detail returns files: [] and
-- filesAvailable: false, and an upload answers 503 receipts_unavailable migration_pending and saves nothing.
--
-- Rollback:
--   DROP INDEX IF EXISTS idx_maintenance_item_files_item;
--   DROP INDEX IF EXISTS idx_maintenance_item_files_file_active;
--   DROP TABLE IF EXISTS maintenance_item_files;
-- Files that were attached only to maintenance items then have no parent: nobody can open them and the nightly orphan
-- sweep deletes them after 24 hours. To keep them, restore the pre-migration Time Travel bookmark instead.

CREATE TABLE maintenance_item_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES maintenance_items (id) ON DELETE RESTRICT,
  car_id INTEGER NOT NULL REFERENCES cars (id) ON DELETE RESTRICT,
  file_id INTEGER NOT NULL,
  document_kind TEXT NOT NULL DEFAULT 'quote' CHECK (document_kind IN ('quote', 'invoice', 'statement', 'photo', 'other')),
  uploaded_by INTEGER NOT NULL REFERENCES owners (id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  removed_at TEXT,
  removed_by INTEGER REFERENCES owners (id) ON DELETE RESTRICT,
  CHECK ((removed_at IS NULL) = (removed_by IS NULL))
);

CREATE INDEX idx_maintenance_item_files_file_active ON maintenance_item_files (file_id) WHERE removed_at IS NULL;

CREATE INDEX idx_maintenance_item_files_item ON maintenance_item_files (item_id, removed_at);
