/**
 * Single source of truth for what the team car connector (MCP) can and cannot do.
 * SERVER ONLY: served to admins by GET /api/portal/admin/connector-capabilities and rendered
 * by /admin/connector/. Never import this from a client component or page; the content must
 * stay out of the public static bundle (tests/build/connector-bundle.test.ts checks out/). tests/portal/connector-capabilities.test.ts fails if
 * this list drifts from tools/car-connector-mcp/panam_car_mcp.py or the API limits.
 * When a tool or rule changes, update this file and bump `updated`.
 * No token values, secrets, or endpoint credentials belong here.
 */

export type ConnectorTool = {
  /** MCP tool name, exactly as registered in panam_car_mcp.py. */
  name: string;
  access: "read" | "write";
  summary: string;
};

export const CONNECTOR_DOC = {
  title: "Team connector (MCP)",
  updated: "2027-01-02",
  version: "FE-4 + manager lookup + read-only token + approved expense batches + owner payout token + renter charges + trip imports + review items + business financials read + maintenance + expense receipts + business expense read and edit + team maintenance files and approval reads + manager ledger reads + manager split reads + team maintenance file upload + manager setup",
} as const;

/** Per-entry ceiling for expenses and income, in cents. Must equal MAX_ENTRY_CENTS in team-store.ts. */
export const CONNECTOR_MAX_ENTRY_CENTS = 5_000_000;

/** Expense categories the connector accepts. Commission is booked by the statement, never here. */
export const CONNECTOR_EXPENSE_CATEGORIES = [
  "maintenance",
  "cleaning",
  "tolls",
  "insurance",
  "fuel",
  "registration",
  "parking",
  "supplies",
  "other",
] as const;

export const CONNECTOR_TOOLS: readonly ConnectorTool[] = [
  { name: "panam_list_cars", access: "read", summary: "List fleet cars: year, make, model, color, plate, VIN, owner id, insurance status and type." },
  { name: "panam_get_car", access: "read", summary: "Read one car by id, including insurance status and type." },
  { name: "panam_get_car_telemetry", access: "read", summary: "Full token: read a connected car's last signal time, grant expiry, and diagnostic codes from the last 7 days. No location or raw telemetry." },
  {
    name: "panam_update_car",
    access: "write",
    summary:
      "Edit year, make, model, color, plate, VIN, insurance status (active, pending, inactive) or insurance type (liability_only, full_coverage); an empty string clears insurance. Cannot change the owner.",
  },
  { name: "panam_list_expenses", access: "read", summary: "List a car's expenses, optionally for one month." },
  {
    name: "panam_add_expense",
    access: "write",
    summary: "Add one expense from structured fields (date, category, amount, short note), optionally with a receipt file (PDF, JPG, PNG or HEIC, up to 10 MB).",
  },
  {
    name: "panam_update_expense",
    access: "write",
    summary: "Correct an expense's date, category, amount, or note. Commission rows are refused.",
  },
  {
    name: "panam_delete_expense",
    access: "write",
    summary: "Delete an expense the connector itself created. Admin-entered rows are refused.",
  },
  {
    name: "panam_attach_expense_receipt",
    access: "write",
    summary: "Attach a receipt file to an existing car expense (backfill). Full token attaches or replaces; the expense token attaches only when there is none.",
  },
  { name: "panam_remove_expense_receipt", access: "write", summary: "Full token: remove a car expense's receipt. The expense stays." },
  { name: "panam_download_expense_receipt", access: "read", summary: "Save a car expense's receipt to a new local file (full, read or expense token)." },
  {
    name: "panam_add_business_expense",
    access: "write",
    summary: "Full token: add one Panamerica business operating expense (name, category, amount, date, note), optionally with a receipt file.",
  },
  {
    name: "panam_get_business_expense",
    access: "read",
    summary: "Full or read token: read one business operating expense by id, including receipt metadata. Does not list every line.",
  },
  {
    name: "panam_update_business_expense",
    access: "write",
    summary: "Full token: correct a business expense's name, category, amount, date, or note. Send the updatedAt you read; a stale edit is refused. The row is updated in place and never deleted.",
  },
  { name: "panam_attach_business_expense_receipt", access: "write", summary: "Full token: attach or replace a business expense's receipt file." },
  { name: "panam_remove_business_expense_receipt", access: "write", summary: "Full token: remove a business expense's receipt. The expense stays." },
  { name: "panam_download_business_expense_receipt", access: "read", summary: "Save a business expense's receipt to a new local file (full or read token)." },
  { name: "panam_upload_car_photo", access: "write", summary: "Full token: upload or replace a car's photo (JPEG, PNG or WebP, up to 5 MB). Shown on the portal car cards and pages." },
  { name: "panam_remove_car_photo", access: "write", summary: "Full token: remove a car's uploaded photo. The car shows its static fleet-page photo again." },
  { name: "panam_download_car_photo", access: "read", summary: "Save a car's uploaded photo to a new local file (full, read or expense token)." },
  { name: "panam_list_car_blocks", access: "read", summary: "List a car's service and blocked date ranges (full, read or expense token)." },
  { name: "panam_create_car_block", access: "write", summary: "Full token: mark days on a car as service or blocked, optionally linked to a maintenance item. Shown on the utilization calendars." },
  { name: "panam_delete_car_block", access: "write", summary: "Full token: remove one service or blocked date range from a car." },
  { name: "panam_list_owners", access: "read", summary: "Full token: list owner profiles (id, name, email, created date, phone, SMS consent). No payout, bank, tax, W-9 or password data." },
  { name: "panam_get_owner", access: "read", summary: "Full token: read one owner's profile by id, including phone and SMS consent (read-only)." },
  { name: "panam_update_owner", access: "write", summary: "Full token: rename an owner. Only the name can change; email, roles and payout data cannot." },
  { name: "panam_create_owner", access: "write", summary: "Full token: create an owner (name, email, optional promoStartDate, optional legacy promoFirstMonth), same rules as Admin Add Owner. Never an admin; no password or invite." },
  { name: "panam_create_car", access: "write", summary: "Full token: create a car for an existing owner, same rules as Admin Add Car, optionally with insurance status and type. Returns the new car id for a follow-up photo upload." },
  {
    name: "panam_propose_expense_batch",
    access: "write",
    summary:
      "Propose 1 to 20 expenses for approval (car, date, category, amount, note). Saves a pending batch only; no expense is written.",
  },
  {
    name: "panam_get_expense_batch",
    access: "read",
    summary: "Read a proposed batch: pending, approved, rejected, committed or expired, with its exact entries, hash and each line's own decision (pending, approved or declined).",
  },
  {
    name: "panam_commit_expense_batch",
    access: "write",
    summary: "Write the lines an admin approved in the portal, once. Declined lines are never written; refused while any line is undecided.",
  },
  {
    name: "panam_list_income",
    access: "read",
    summary: "List a car's trip income (Turo and Wheelbase imports plus manual entries).",
  },
  {
    name: "panam_add_income",
    access: "write",
    summary: "Add one trip's income by hand: dates and the platform's net payout.",
  },
  {
    name: "panam_update_income",
    access: "write",
    summary: "Correct a manual income entry. Imported trips are read-only.",
  },
  {
    name: "panam_delete_income",
    access: "write",
    summary: "Delete a manual income entry the connector itself created.",
  },
  {
    name: "panam_get_statement",
    access: "read",
    summary: "Read a car's monthly statement: income, expenses, fee, balance, payout due.",
  },
  {
    name: "panam_get_car_manager",
    access: "read",
    summary: "Read who manages a car today: manager name, since date, contact reference, and company or client owned.",
  },
  {
    name: "panam_list_car_managers",
    access: "read",
    summary: "Read today's manager for every car, to route car questions to the right person.",
  },
  {
    name: "panam_list_managers",
    access: "read",
    summary: "List managers: id, name, active, contact reference, and their open car assignments. No balances.",
  },
  {
    name: "panam_list_manager_assignments",
    access: "read",
    summary: "Read one manager's car assignment history, open and closed.",
  },
  {
    name: "panam_list_car_manager_history",
    access: "read",
    summary: "Read one car's manager history and its open assignment.",
  },
  { name: "panam_get_manager", access: "read", summary: "Read one manager: id, name, active, current balance owed, and the linked account's phone and SMS consent (read-only). Full or read token only." },
  { name: "panam_get_manager_ledger", access: "read", summary: "Read a manager's ledger entries with running balance owed. Optional from, to, and limit. Full or read token only." },
  { name: "panam_get_manager_amount_due", access: "read", summary: "Read a manager's current amount due, partials paid, and last payout. Same figures as the portal. Full or read token only." },
  {
    name: "panam_assign_car_manager",
    access: "write",
    summary: "Full token: assign a manager to a car or move the car to another manager (same window rules as admin). Start date must be today (America/New_York) or later; backdating is admin-only.",
  },
  {
    name: "panam_unassign_car_manager",
    access: "write",
    summary: "Full token: unassign a car's manager by closing the open window today (America/New_York) or later. Backdating is admin-only. History is kept.",
  },
  {
    name: "panam_create_manager",
    access: "write",
    summary: "Full token: create a manager with a name and optional contact email or phone. No login, invite, email, or split.",
  },
  {
    name: "panam_assign_manager_car",
    access: "write",
    summary: "Full token: assign a car to a manager with a start date and optional end date. Same window rules as admin. The start date must be today (America/New_York) or later; backdating is admin-only.",
  },
  {
    name: "panam_end_manager_assignment",
    access: "write",
    summary: "Full token: end an open manager assignment on an exclusive end date, today (America/New_York) or later. Backdating is admin-only. History is kept.",
  },
  {
    name: "panam_list_manager_splits",
    access: "read",
    summary: "Full or read token: one manager's dated split history (rate in basis points, effective date, created at, actor, note).",
  },
  {
    name: "panam_get_business_financials",
    access: "read",
    summary:
      "Full or read token only: Panamerica's business financials as monthly rollups (summary plus management fees, manager pay, retained extras and renter reimbursements), for all time, year to date or one month. No expense or revenue line items, no names, notes, owners, cars or trips.",
  },
  {
    name: "panam_get_owner_balance",
    access: "read",
    summary: "Payout token (one allow-listed owner) or ops payout token (any owner): read what an owner account is owed (amount due, balance, payouts).",
  },
  {
    name: "panam_record_owner_payout",
    access: "write",
    summary:
      "Payout token (one allow-listed owner) or ops payout token (any owner): record one owner payout with its X Money transaction id as a unique reference. A repeated reference is refused; the amount cannot exceed what the owner is owed.",
  },
  {
    name: "panam_list_renter_charges",
    access: "read",
    summary: "Full token only: list renter charges with totals (paid versus open), by renter, car, booking, platform or status.",
  },
  { name: "panam_get_renter_charge", access: "read", summary: "Full token only: read one renter charge with its card attempts." },
  {
    name: "panam_create_renter_charge",
    access: "write",
    summary: "Full token only: log a charge billed to a renter (toll, fuel, fee, damage, other) with amount, tax and evidence.",
  },
  {
    name: "panam_update_renter_charge_status",
    access: "write",
    summary: "Full token only: waive a renter charge, or reopen a waived one. Paid and failed follow the attempts.",
  },
  {
    name: "panam_log_renter_charge_attempt",
    access: "write",
    summary: "Full token only: log one card attempt (brand and last 4 digits only, amount, result, error).",
  },
  {
    name: "panam_preview_trip_import",
    access: "write",
    summary:
      "Full token only: stage a trip import preview from one Turo CSV or the two Wheelbase CSVs. Shows matched, already imported, unmatched and invalid rows and unmapped items; writes no trips. No guest data.",
  },
  { name: "panam_get_trip_import", access: "read", summary: "Full token only: read a staged, committed or discarded trip import." },
  {
    name: "panam_resolve_import_row",
    access: "write",
    summary: "Full token only: match a preview row to a car, skip it, or discard an invalid row.",
  },
  {
    name: "panam_commit_trip_import",
    access: "write",
    summary:
      "Full token only: write a preview's matched rows as trips (inserted, updated, skipped counts). Re-imports update in place; refused while rows are unresolved; closed periods are skipped.",
  },
  { name: "panam_discard_trip_import", access: "write", summary: "Full token only: drop a staged trip import preview." },
  {
    name: "panam_list_review_items",
    access: "read",
    summary: "Full or read token: list import review items. status open (default), dismissed, resolved, or all. Optional import and car filters. Guest detail redacted.",
  },
  { name: "panam_get_review_item", access: "read", summary: "Full or read token: read one import review item. Guest detail redacted." },
  {
    name: "panam_dismiss_review_item",
    access: "write",
    summary: "Full token: dismiss one open review item on a committed import with a note. Changes only that review item. Does not change trips, payments, or payouts.",
  },
  {
    name: "panam_get_write_log",
    access: "read",
    summary: "Read recent connector writes with the agent name, action, before and after.",
  },
  {
    name: "panam_list_maintenance",
    access: "read",
    summary: "List maintenance items and the fleet summary. Full or read token. Filters: status, priority, car, manager, assignee, impact, overdue, needs record.",
  },
  { name: "panam_get_maintenance", access: "read", summary: "Read one maintenance item with its activity and linked records." },
  {
    name: "panam_add_maintenance",
    access: "write",
    summary: "Full token: add a maintenance item on a car, optionally with assignee, due date, vendor, and a $0 or higher estimate. Source is connector. No owner name or email.",
  },
  {
    name: "panam_update_maintenance",
    access: "write",
    summary: "Full token: edit a maintenance item or move its status. Send the version you read. Omitted fields stay; name a field in clear to remove it (unassign, no due date, no vendor). Cannot reopen.",
  },
  { name: "panam_add_maintenance_note", access: "write", summary: "Full token: append a note. Notes stay on the item." },
  {
    name: "panam_link_maintenance",
    access: "write",
    summary: "Full token: link an existing expense or request line. Does not create an expense and cannot link a reimbursement.",
  },
  { name: "panam_unlink_maintenance", access: "write", summary: "Full token: soft-unlink a maintenance record. The expense or request line stays." },
  { name: "panam_list_maintenance_files", access: "read", summary: "List files linked to a maintenance item (id, name, mime, size, uploaded_at). Full or read token." },
  { name: "panam_download_maintenance_file", access: "read", summary: "Save a file linked to a maintenance item to a new local file. 404 if that file is not linked to the item. Full or read token." },
  {
    name: "panam_upload_maintenance_file",
    access: "write",
    summary:
      "Full token: upload a quote, invoice, statement, photo or other file onto a maintenance item (PDF, JPG, PNG or HEIC, up to 10 MB). Same storage as the admin UI. Does not change status, approvals, estimates, or money.",
  },
  { name: "panam_get_maintenance_approval", access: "read", summary: "Read a maintenance item's current approval revision, amount, owner and admin steps, and revision history. Full or read token." },
  { name: "panam_list_expense_approvals", access: "read", summary: "Read the pending expense-approvals queue (item, car, owner id, amount, stage, submitted time). Full, read, or expense token." },
];

/** Things the connector refuses or does not have. Keep each one true of the current code. */
export const CONNECTOR_NOT_SUPPORTED: readonly string[] = [
  "Receipt photo parsing. The calling agent reads the receipt and sends structured fields. An attached receipt file is stored for reference only: never read, scanned or OCR'd.",
  "Public or shareable receipt links. Receipt files download only through the token-gated receipt tools (or the signed-in portal).",
  "Receipt files other than PDF, JPG, PNG or HEIC, or over 10 MB.",
  "Commission expenses. The management fee is figured by the statement from trip income.",
  "Editing, recategorizing, or deleting commission rows (admin only).",
  "Owner names, emails, or any other owner PII. Cars carry the owner id only.",
  "Manager emails or phone numbers. The manager lookup gives a contact reference only.",
  "Renaming or deleting managers, and changing manager share rates (admin only). The full team token can create a manager without a login or split, and can assign or end a car assignment.",
  "Guest data of any kind, except the renter name on a renter charge (full or expense team token). Expense notes with an email or phone number are refused.",
  "Full card numbers anywhere. A card attempt stores the brand and last 4 digits only; 13 to 19 digits in a row are refused.",
  "Entries over $50,000 per expense or income entry.",
  "Editing or deleting imported Turo or Wheelbase trips. Fix those with a corrected re-import.",
  "Deleting expenses or income an admin entered.",
  "Creating or deleting cars, or moving a car to another owner.",
  "Owners, invites or logins.",
  "Guest names, emails, phone numbers or addresses from trip import CSVs. Import responses carry trip, car and money fields only.",
  "Business financials line items as a list: GET /business-financials stays monthly rollups only. The connector can add a business expense, read one by id, and edit one (full token; a single read also works with the read token). It never lists every business expense, never deletes one, and never reads or writes business revenue lines.",
  "Payouts by any token other than the payout token (one allow-listed owner) or the ops payout token (any owner), period close, or changing the fee tiers.",
  "Maintenance for the expense, payout, or ops payout token. Reopening a maintenance item, deleting one, linking a reimbursement, or removing a maintenance file.",
];

/** Rules every write follows. */
export const CONNECTOR_RULES: readonly string[] = [
  "Every write is saved together with a log row naming the agent. If the log row fails, the write does not happen.",
  "Expenses come out of the car's proceeds. A shortfall carries forward. Payouts happen only on a net surplus.",
  "The fee is taken per trip on the platform's net payout: 20% under 7 days, 15% for 7 to 21 days, 10% over 21 days.",
  "Each car is self-contained. Nothing moves between cars.",
  "Access needs the team service token. Requests are rate limited.",
  "A read-only team token can use the read tools only. Write tools answer with a read-only error and nothing is saved or logged.",
  "The payout token can do two things only: read the fleet statement of an allow-listed owner and record that owner's payout. It cannot reach any other owner, car, expense or income route, and a repeated reference is refused.",
  "The ops payout token does the same two things for any owner in the portal and nothing else (no car, expense, income, renter charge or admin route). It has the same cap (never more than the owner is owed) and the same duplicate-reference refusal.",
  "Business financials are read-only and need the full or read team token. The expense, payout and ops payout tokens are refused (403), and any write method answers 405.",
  "Renter charges: the full team token reaches every route; the expense token can create charges, log card attempts and read, but cannot waive or reopen. Paid and failed are set by the logged card attempts; only waived (or reopening a waived charge) is set directly.",
  "Trip imports need the full team token. A preview writes no trips; commit is refused while any row is unmatched or ambiguous, skips closed periods and retired cars, and updates a trip already imported instead of adding it.",
  "Review items: the full and read tokens can list and read them. Dismiss needs the full token, stamps only the review item, and does not change trips, Wheelbase payments, or payouts. The expense, payout, and ops payout tokens are refused.",
  "The create-only expense token cannot add, edit or delete an expense directly. It proposes a batch; an admin approves that exact batch in the portal; only then can it write those stored entries, once.",
  "Receipts: the full team token attaches, replaces and removes receipt files on car and business expenses; the expense token can attach a receipt to a car expense that has none (never replace or remove) and download car expense receipts; the read token downloads only; payout tokens are refused. A replaced or removed file is deleted for good. Car expense receipt changes are write-log rows (expense.update). A team PATCH of a business expense is a write-log row (business_expense.update, no car). Business expense create and receipt changes stay a structured server log line.",
  "Maintenance writes are audit events on the item, not team write-log rows, except a file upload which writes one team_write_log row (maintenance.file_upload). The expense, payout, and ops payout tokens are refused before any read. A read token can list and get items only. Linking does not create or change an expense. A file upload does not change item status, approvals, estimates, or any money.",
];

/** JSON body for GET /api/portal/admin/connector-capabilities (admin session only). */
export function connectorCapabilitiesJson() {
  return {
    title: CONNECTOR_DOC.title,
    updated: CONNECTOR_DOC.updated,
    version: CONNECTOR_DOC.version,
    maxEntryCents: CONNECTOR_MAX_ENTRY_CENTS,
    expenseCategories: [...CONNECTOR_EXPENSE_CATEGORIES],
    tools: CONNECTOR_TOOLS.map((tool) => ({ ...tool })),
    notSupported: [...CONNECTOR_NOT_SUPPORTED],
    rules: [...CONNECTOR_RULES],
  };
}

export type ConnectorCapabilitiesJson = ReturnType<typeof connectorCapabilitiesJson>;
