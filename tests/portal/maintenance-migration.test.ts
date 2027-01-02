import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { handlePortal } from "../../lib/portal/handler";
import {
  maintenanceConflictCode,
  maintenanceMigrationPending,
  maintenanceSchemaReady,
} from "../../lib/portal/maintenance";
import { createMemoryD1, type MemoryD1 } from "./memory-d1";
import { call, devEnv, PANAMERICA } from "./support";

const MIGRATION = "0036_maintenance.sql";

/**
 * Migrations added after 0038 that are pinned by their own tests (for example expense-receipts.test.ts pins 0040).
 * Listed here, not in the inventory line below, so parallel PRs that each add one migration do not edit the same line.
 */
const PINNED_ELSEWHERE = new Set(["0040_expense_receipts.sql", "0041_trip_extra_mileage.sql", "0042_owner_maintenance_approval.sql", "0043_car_photos.sql", "0044_car_blocks.sql", "0045_owner_promo_first_month.sql", "0046_owner_promo_start_date.sql", "0047_car_insurance_status.sql", "0048_maintenance_item_files.sql", "0049_owner_level_payouts.sql", "0050_car_maintenance_schedule.sql",
  "0051_car_integrations.sql", "0052_maintenance_approval_chain.sql", "0053_business_expense_write_log.sql",
  "0054_team_review_item_dismiss.sql", "0055_team_maintenance_file_upload.sql", "0056_account_phone_sms.sql",
  "0057_w9_payout_overrides.sql"]);

PINNED_ELSEWHERE.add("0058_team_manager_setup_write_log.sql");
PINNED_ELSEWHERE.add("0059_manager_contact.sql");

/** sha256 of every migration that already existed when 0036 was added. 0020 and 0024 stay unused. */
const PRIOR_MIGRATION_SHA256: Record<string, string> = {
  "0001_init.sql": "1a204dc81926a2eaf4028321a8fc80833777925f8c994959d57b132ca6ccd401",
  "0002_auth.sql": "2b8376b2abddc64c3d4a6ad144def1170d3c18f778fe6eb4ea76f7ae5dc6a13d",
  "0003_owner_invites.sql": "9891d2023daa3b5e18d73a4d51b5672bcf81c24b21986eccf2c9f7d0e3711c3a",
  "0004_car_ledger.sql": "32f531f99a71ce65e83bd81111b4085e7543d3f2af476040f4991f44548669e0",
  "0005_trips_expenses.sql": "ac5be0155bfca788c97cb18d048125f42f3c1bbe62c818615b93e51b5c7f6a4f",
  "0006_payouts.sql": "9a7914a533e7139cde6295450d783948f3007c976ebb0764f2cd229787924a96",
  "0007_team_write_log.sql": "b5b88504dd6da83ba568455f9acf8ef6c3fc1e98e597d1d5ea5d20f96ad8861c",
  "0008_managers.sql": "ead2b7594687b2d0dbfb73ed8fc265a0a9863782de42793e722684da113dd88c",
  "0009_manager_accounts.sql": "9c473f4536e5f2cfe540234ff0c114f704e29383e008cdc13fb598023bbef4ba",
  "0010_owner_role.sql": "8422dd2a0a924fbc02cc6586ffd4761659d773bccf8193f143cc13bdfc560dcf",
  "0011_car_ledger_start.sql": "4e273c2cc25de4cb2fea891285aae548a0c2021f2b274dc718cd30d0b0eecdb9",
  "0012_manager_ledger.sql": "9e9a57f5db1f39cfe316b01b9491ad73db01220c43e6ef0ad51857ee6f4dde9f",
  "0013_car_purchase_price.sql": "4995427423d9d690ccf047a1ed4521202512958eb1611bc34e63bd7039c4a73e",
  "0014_trip_delivery.sql": "78bd9d5329f172712d4577d9ed236a717332666e62d7ea74c04a442908d341ae",
  "0015_w9_forms.sql": "19bde8b4f92df2df20043fcd41efc8f7d614cebb4082b16f83eec58fc2c40dff",
  "0016_expense_requests.sql": "d0cd2fa140e6d0cb11f71ca2cf1bb1e711acdc06b7a2e74ed4aa32940a96bc87",
  "0017_expense_entry_decisions.sql": "f5091c76b929654e9c7844dc89f54fdb0699754cb125c3b5d0b08c374e0212ae",
  "0018_expense_files.sql": "9cc2accc5b68f9657ca0b23f082548f0fb8e67f9244388a2bd0e3c9daac541ba",
  "0019_receipt_storage_location.sql": "9e1a1591ba9442dafd407e36029fac956db820949c3802cd24fa71dd6c0467bd",
  "0021_car_owner_since.sql": "69c2ec9bb1538b179fac7ae74a7a72044a21aaf9ebdad4b20fd66c1cd563c1f9",
  "0022_car_history.sql": "d2099eed1ebddf0b90a3d24291d0774ae76e90da075330d89dee28883281ea42",
  "0023_car_history_backfill.sql": "f510dab661cd598136ede3400a5ec60a322a57b710a83fa5487ffd6701d86929",
  "0025_car_sale_listing.sql": "6fa51cd9a49147014489f7dcce56cec6e34647c849639252aec4d2a773b9230b",
  "0026_owner_public_name.sql": "69b20f920f7eb111f71468a55616c13322c10cffadbc845d8e35ae6f80f2de5d",
  "0027_wheelbase_payments.sql": "a3d901f1639072f89e6e556815876a894f88c6b2675f9c2f384af7e572b74a49",
  "0028_statement_month_locks.sql": "69723a48a581d44d3b905e41479559d75d6af8fde8b2e5beb8815045e083b25e",
  "0029_owner_private_costs.sql": "0241ad5838639e20fdfecb5b737c378612ad836596bcc248251d306839c64be4",
  "0030_owner_payout_reference.sql": "2fe55867e3a5ac326413bee270b3358f419995411d890decd4e4b8850949b6df",
  "0031_renter_charges.sql": "91120e057b5b06a328ba8bd21cbde4720339e21ba15e95db5685c429c0a77955",
  "0032_team_trip_imports.sql": "2d24f21d92792ec43bac33a097892c3bcb3aafe7ff26f4159cdd47ce53313b0f",
  "0033_admin_business_financials.sql": "d23e108a64fbcbb036e1f9a0ed1df8b1a07dc20e161d3248aeff3582e01aaeb4",
  "0034_trip_reimbursements.sql": "c3b1de18fb57b5a46c02ff6744d8f9f94bcbf025d07307e1f7ba55e20a250cb3",
  "0035_trip_extras.sql": "14c8e2a92465770161e6cdac067c1139094f5dcdb0d96c4fba6accc7e53548a6",
};

function migrationsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "../../migrations");
}

async function names(db: MemoryD1, sql: string): Promise<string[]> {
  const result = await db.prepare(sql).all<{ name: string }>();
  return result.results.map((row) => row.name).sort();
}

async function seedCar(db: MemoryD1, plate: string, vin: string): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO cars (owner_id, year, make, model, color, license_plate, vin)
       VALUES (1, 2024, 'Tesla', 'Model 3', 'White', ?, ?)`
    )
    .bind(plate, vin)
    .run();
  return Number(result.meta.last_row_id);
}

async function seedItem(db: MemoryD1, carId: number, title = "Tires"): Promise<number> {
  const result = await db
    .prepare(
      `INSERT INTO maintenance_items (car_id, title, category, source, created_by, updated_by)
       VALUES (?, ?, 'tires', 'admin', 1, 1)`
    )
    .bind(carId, title)
    .run();
  return Number(result.meta.last_row_id);
}

async function rejects(run: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(run, pattern);
}

describe("maintenance migration 0036", () => {
  test("0036 creates tables, checks, indexes", async () => {
    const db = createMemoryD1();
    assert.deepEqual(await names(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'maintenance%'`), [
      "maintenance_approval_rounds",
      "maintenance_item_events",
      "maintenance_item_files",
      "maintenance_items",
      "maintenance_links",
    ]);
    const itemCols = await names(db, `SELECT name FROM pragma_table_info('maintenance_items')`);
    for (const column of [
      "id",
      "car_id",
      "title",
      "description",
      "category",
      "priority",
      "rental_impact",
      "status",
      "assigned_manager_id",
      "blocked_reason",
      "due_date",
      "scheduled_date",
      "vendor",
      "estimate_cents",
      "actual_cents",
      "odometer_mi",
      "completed_date",
      "resolution_note",
      "source",
      "agent_name",
      "version",
      "created_at",
      "updated_at",
      "created_by",
      "updated_by",
    ]) {
      assert.ok(itemCols.includes(column), column);
    }
    assert.deepEqual(
      await names(db, `SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_maintenance%'`),
      [
        "idx_maintenance_events_car",
        "idx_maintenance_events_item",
        "idx_maintenance_item_files_file_active",
        "idx_maintenance_item_files_item",
        "idx_maintenance_items_assignee_status",
        "idx_maintenance_items_car_status",
        "idx_maintenance_items_status_priority_due",
        "idx_maintenance_links_active",
        "idx_maintenance_links_item",
        "idx_maintenance_links_target",
      ]
    );
    assert.deepEqual(
      await names(db, `SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_maintenance%'`),
      [
        "trg_maintenance_events_delete",
        "trg_maintenance_events_update",
        "trg_maintenance_items_car",
        "trg_maintenance_items_delete",
        "trg_maintenance_links_car",
        "trg_maintenance_links_delete",
        "trg_maintenance_links_update",
      ]
    );

    const parents = await db
      .prepare(`SELECT "table" AS parent FROM pragma_foreign_key_list('maintenance_links')`)
      .all<{ parent: string }>();
    const parentNames = new Set(parents.results.map((row) => row.parent));
    assert.deepEqual([...parentNames].sort(), ["cars", "maintenance_items", "owners"]);
    assert.equal(parentNames.has("expenses"), false);
    assert.equal(parentNames.has("expense_request_entries"), false);
    assert.equal(parentNames.has("manager_reimbursements"), false);

    const carId = await seedCar(db, "M3TEST", "5YJ3E1EA7MF000001");
    const manager = await db
      .prepare(`INSERT INTO managers (name, created_by) VALUES ('Alex', 1)`)
      .run();
    const managerId = Number(manager.meta.last_row_id);
    await seedItem(db, carId, "Reported");
    await db
      .prepare(
        `INSERT INTO maintenance_items (
           car_id, title, category, status, assigned_manager_id, source, created_by, updated_by
         ) VALUES (?, 'Assigned', 'brakes', 'assigned', ?, 'manager', 1, 1)`
      )
      .bind(carId, managerId)
      .run();
    await db
      .prepare(
        `INSERT INTO maintenance_items (
           car_id, title, category, status, estimate_cents, source, created_by, updated_by
         ) VALUES (?, 'Quoted', 'tires', 'quoted', 54741, 'admin', 1, 1)`
      )
      .bind(carId)
      .run();
    await db
      .prepare(
        `INSERT INTO maintenance_items (
           car_id, title, category, status, blocked_reason, source, created_by, updated_by
         ) VALUES (?, 'Blocked', 'battery', 'blocked', 'parts', 'admin', 1, 1)`
      )
      .bind(carId)
      .run();
    await db
      .prepare(
        `INSERT INTO maintenance_items (
           car_id, title, category, status, completed_date, source, created_by, updated_by
         ) VALUES (?, 'Done', 'other', 'completed', '2026-12-01', 'admin', 1, 1)`
      )
      .bind(carId)
      .run();
    await db
      .prepare(
        `INSERT INTO maintenance_items (
           car_id, title, category, status, resolution_note, source, created_by, updated_by
         ) VALUES (?, 'Canceled', 'other', 'canceled', 'not needed', 'admin', 1, 1)`
      )
      .bind(carId)
      .run();

    const bad: Array<[string, unknown[]]> = [
      [`INSERT INTO maintenance_items (car_id, title, category, priority, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'backlog', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'scheduled', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'assigned', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'quoted', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'blocked', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'completed', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, status, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'canceled', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, source, created_by, updated_by) VALUES (?, ?, 'tires', 'admin', 1, 1)`, [carId, ""]],
      [`INSERT INTO maintenance_items (car_id, title, category, source, created_by, updated_by) VALUES (?, ?, 'tires', 'admin', 1, 1)`, [carId, "x".repeat(121)]],
      [`INSERT INTO maintenance_items (car_id, title, category, estimate_cents, source, created_by, updated_by) VALUES (?, 'T', 'tires', -1, 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, estimate_cents, source, created_by, updated_by) VALUES (?, 'T', 'tires', 5000001, 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, odometer_mi, source, created_by, updated_by) VALUES (?, 'T', 'tires', 2000001, 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, due_date, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'not-a-date', 'admin', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, source, created_by, updated_by) VALUES (?, 'T', 'tires', 'connector', 1, 1)`, [carId]],
      [`INSERT INTO maintenance_items (car_id, title, category, blocked_reason, source, created_by, updated_by) VALUES (?, 'T', 'tires', ?, 'admin', 1, 1)`, [carId, "y".repeat(201)]],
    ];
    for (const [sql, binds] of bad) {
      await assert.rejects(db.prepare(sql).bind(...binds).run(), /CHECK constraint failed/, sql);
    }

    const itemId = await seedItem(db, carId, "Audit");
    await db
      .prepare(
        `INSERT INTO maintenance_item_events (item_id, car_id, at, actor_type, actor_user_id, action, to_status)
         VALUES (?, ?, '2026-12-14T15:00:00.000Z', 'admin', 1, 'create', 'reported')`
      )
      .bind(itemId, carId)
      .run();
    await rejects(
      db
        .prepare(
          `INSERT INTO maintenance_item_events (item_id, car_id, at, actor_type, actor_user_id, action, to_status)
           VALUES (?, ?, '2026-12-14T15:00:00.000Z', 'connector', 1, 'create', 'reported')`
        )
        .bind(itemId, carId)
        .run(),
      /CHECK constraint failed/
    );
    await rejects(
      db
        .prepare(
          `INSERT INTO maintenance_item_events (item_id, car_id, at, actor_type, actor_user_id, action)
           VALUES (?, ?, '2026-12-14T15:00:00.000Z', 'admin', 1, 'note')`
        )
        .bind(itemId, carId)
        .run(),
      /CHECK constraint failed/
    );
  });

  test("0036 triggers: delete refused on all three tables, event update refused, link update only sets unlinked_*", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "M3TEST", "5YJ3E1EA7MF000001");
    const otherCarId = await seedCar(db, "OTHCAR", "5YJ3E1EA7MF000002");
    const itemId = await seedItem(db, carId);
    const event = await db
      .prepare(
        `INSERT INTO maintenance_item_events (item_id, car_id, at, actor_type, actor_user_id, action, to_status)
         VALUES (?, ?, '2026-12-14T15:00:00.000Z', 'admin', 1, 'create', 'reported')`
      )
      .bind(itemId, carId)
      .run();
    const eventId = Number(event.meta.last_row_id);
    const link = await db
      .prepare(
        `INSERT INTO maintenance_links (
           item_id, car_id, link_type, target_id, document_kind, snapshot_cents, snapshot_date, created_by
         ) VALUES (?, ?, 'expense', 41, 'invoice', 54741, '2026-12-01', 1)`
      )
      .bind(itemId, carId)
      .run();
    const linkId = Number(link.meta.last_row_id);

    await rejects(db.prepare(`DELETE FROM maintenance_items WHERE id = ?`).bind(itemId).run(), /history_is_permanent/);
    await rejects(db.prepare(`DELETE FROM maintenance_item_events WHERE id = ?`).bind(eventId).run(), /history_is_permanent/);
    await rejects(db.prepare(`DELETE FROM maintenance_links WHERE id = ?`).bind(linkId).run(), /history_is_permanent/);
    await rejects(
      db.prepare(`UPDATE maintenance_item_events SET note_text = 'no' WHERE id = ?`).bind(eventId).run(),
      /history_is_permanent/
    );
    await rejects(
      db.prepare(`UPDATE maintenance_items SET car_id = ? WHERE id = ?`).bind(otherCarId, itemId).run(),
      /history_is_permanent/
    );
    await rejects(
      db.prepare(`UPDATE maintenance_links SET document_kind = 'quote' WHERE id = ?`).bind(linkId).run(),
      /history_is_permanent/
    );
    await rejects(
      db
        .prepare(`UPDATE maintenance_links SET unlinked_at = '2026-12-14T16:00:00.000Z' WHERE id = ?`)
        .bind(linkId)
        .run(),
      /history_is_permanent/
    );

    const unlinked = await db
      .prepare(
        `UPDATE maintenance_links SET unlinked_at = '2026-12-14T16:00:00.000Z', unlinked_by = 1 WHERE id = ?`
      )
      .bind(linkId)
      .run();
    assert.equal(Number(unlinked.meta.changes), 1);
    await rejects(
      db
        .prepare(
          `UPDATE maintenance_links SET unlinked_at = '2026-12-15T16:00:00.000Z', unlinked_by = 1 WHERE id = ?`
        )
        .bind(linkId)
        .run(),
      /history_is_permanent/
    );
    await rejects(db.prepare(`DELETE FROM maintenance_links WHERE id = ?`).bind(linkId).run(), /history_is_permanent/);

    await rejects(
      db
        .prepare(
          `INSERT INTO maintenance_links (
             item_id, car_id, link_type, target_id, snapshot_cents, snapshot_date, created_by
           ) VALUES (?, ?, 'expense', 41, 54741, '2026-12-01', 1)`
        )
        .bind(itemId, otherCarId)
        .run(),
      /link_car_mismatch/
    );

    const again = await db
      .prepare(
        `INSERT INTO maintenance_links (
           item_id, car_id, link_type, target_id, snapshot_cents, snapshot_date, created_by
         ) VALUES (?, ?, 'expense', 41, 54741, '2026-12-01', 1)`
      )
      .bind(itemId, carId)
      .run();
    assert.ok(Number(again.meta.last_row_id) > 0);
    await rejects(
      db
        .prepare(
          `INSERT INTO maintenance_links (
             item_id, car_id, link_type, target_id, snapshot_cents, snapshot_date, created_by
           ) VALUES (?, ?, 'expense', 41, 100, '2026-12-02', 1)`
        )
        .bind(itemId, carId)
        .run(),
      /UNIQUE constraint failed/
    );

    const title = await db.prepare(`UPDATE maintenance_items SET title = 'Rotated' WHERE id = ?`).bind(itemId).run();
    assert.equal(Number(title.meta.changes), 1);

    try {
      await db.prepare(`DELETE FROM maintenance_items WHERE id = ?`).bind(itemId).run();
      assert.fail("delete should throw");
    } catch (error) {
      assert.equal(maintenanceConflictCode(error), "history_is_permanent");
    }
    try {
      await db
        .prepare(
          `INSERT INTO maintenance_links (
             item_id, car_id, link_type, target_id, snapshot_cents, snapshot_date, created_by
           ) VALUES (?, ?, 'expense', 9, 1, '2026-12-01', 1)`
        )
        .bind(itemId, otherCarId)
        .run();
      assert.fail("mismatch should throw");
    } catch (error) {
      assert.equal(maintenanceConflictCode(error), "link_car_mismatch");
    }

    await rejects(db.prepare(`DELETE FROM cars WHERE id = ?`).bind(carId).run(), /FOREIGN KEY constraint failed/);
    const still = await db.prepare(`SELECT COUNT(*) AS n FROM maintenance_items WHERE car_id = ?`).bind(carId).first<{ n: number }>();
    assert.ok(Number(still?.n) >= 1);
  });

  test("a failed batch leaves no item and no event", async () => {
    const db = createMemoryD1();
    const carId = await seedCar(db, "M3TEST", "5YJ3E1EA7MF000001");
    const batch = db.batch;
    if (!batch) throw new Error("batch missing");
    await assert.rejects(() =>
      batch([
        db
          .prepare(
            `INSERT INTO maintenance_items (car_id, title, category, source, created_by, updated_by)
             VALUES (?, 'Tires', 'tires', 'admin', 1, 1)`
          )
          .bind(carId),
        db
          .prepare(
            `INSERT INTO maintenance_item_events (item_id, car_id, at, actor_type, actor_user_id, action, to_status)
             VALUES (999999, ?, '2026-12-14T15:00:00.000Z', 'admin', 1, 'create', 'reported')`
          )
          .bind(carId),
      ])
    );
    const items = await db.prepare(`SELECT COUNT(*) AS n FROM maintenance_items`).first<{ n: number }>();
    const events = await db.prepare(`SELECT COUNT(*) AS n FROM maintenance_item_events`).first<{ n: number }>();
    assert.equal(Number(items?.n), 0);
    assert.equal(Number(events?.n), 0);
  });

  test("0036 is additive (other tables' schema unchanged)", async () => {
    async function fingerprint(db: MemoryD1): Promise<string> {
      const result = await db
        .prepare(
          `SELECT type, name, IFNULL(tbl_name, '') AS tbl_name, IFNULL(sql, '') AS sql
           FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`
        )
        .all<{ type: string; name: string; tbl_name: string; sql: string }>();
      return JSON.stringify(
        result.results.filter((row) => !row.name.includes("maintenance") && !row.tbl_name.includes("maintenance"))
      );
    }
    const before = await fingerprint(createMemoryD1({ skip: [MIGRATION] }));
    const after = await fingerprint(createMemoryD1());
    assert.equal(after, before);
    const file = readFileSync(join(migrationsDir(), MIGRATION), "utf8");
    assert.equal(file.includes("ALTER TABLE"), false);
    assert.match(file, /Time Travel/);
    assert.match(file, /never from a deploy step/i);
    assert.match(file, /DROP TRIGGER trg_maintenance_items_delete/);
    assert.match(file, /money tables are not touched/i);
  });

  test("routes answer migration_pending when skipped via createMemoryD1({skip})", async () => {
    const db = createMemoryD1({ skip: [MIGRATION] });
    assert.equal(await maintenanceSchemaReady(db), false);
    assert.equal(await maintenanceSchemaReady(createMemoryD1()), true);
    const pending = maintenanceMigrationPending();
    assert.equal(pending.status, 409);
    assert.deepEqual(await pending.json(), { error: "conflict", reason: "migration_pending" });

    const env = devEnv(PANAMERICA, { DB: db });
    const cars = await call(env, "GET", "/api/portal/admin/cars");
    assert.equal(cars.status, 200);
    const session = await handlePortal(
      new Request("http://127.0.0.1/api/portal/session", { headers: { origin: "http://127.0.0.1" } }),
      env
    );
    assert.equal(session.status, 200);
  });

  test("no existing migration file changed", () => {
    const files = readdirSync(migrationsDir())
      .filter((name) => name.endsWith(".sql") && !PINNED_ELSEWHERE.has(name))
      .sort();
    assert.deepEqual(
      files,
      [...Object.keys(PRIOR_MIGRATION_SHA256), MIGRATION, "0037_expense_idempotency.sql", "0038_manager_expense_requests.sql", "0039_fleet_availability_bookings.sql"].sort()
    );
    const idempotency = createHash("sha256")
      .update(readFileSync(join(migrationsDir(), "0037_expense_idempotency.sql")))
      .digest("hex");
    assert.equal(idempotency, "a63e8b8d96e7cca8c2911fc57fd1443c2a4e8f3bc32904ed39c8fd99460881e6");
    const managerRequests = createHash("sha256")
      .update(readFileSync(join(migrationsDir(), "0038_manager_expense_requests.sql")))
      .digest("hex");
    assert.equal(managerRequests, "9170973d3e486b30b305f157afcebe6274d2d957c0e302ee537d4d11ab27bdbc");
    assert.equal(files.includes("0020_anything.sql"), false);
    assert.equal(files.includes("0024_anything.sql"), false);
    for (const [name, expected] of Object.entries(PRIOR_MIGRATION_SHA256)) {
      const hash = createHash("sha256").update(readFileSync(join(migrationsDir(), name))).digest("hex");
      assert.equal(hash, expected, name);
    }
  });
});
