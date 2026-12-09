import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { call, devEnv, PANAMERICA, requireDb } from "./support";

// Synthetic data only. Booking ids and amounts are made up.
type Item = { id: number; typeRaw: string | null; detail: Record<string, string> };
type Payload = { reviewItems: Item[]; resolvedReviewItems: Item[]; resolvedCount: number };

async function seed() {
  const env = devEnv(PANAMERICA);
  const db = requireDb(env);
  await db
    .prepare(
      "INSERT INTO trip_imports (id, platform, original_filename, row_count, status, created_by, committed_at) VALUES (20, 'wheelbase', 'sample.csv', 2, 'committed', 1, NULL)"
    )
    .bind()
    .run();
  const item = (id: number, kind: string, type: string, detail: Record<string, string>) =>
    db
      .prepare(
        "INSERT INTO import_review_items (id, import_id, row_number, kind, external_trip_id, type_raw, detail) VALUES (?, 20, ?, ?, ?, ?, ?)"
      )
      .bind(id, id, kind, "9300000" + id, type, JSON.stringify(detail))
      .run();
  const base = { Date: "2026-12-01", Type: "x", Amount: "$10.00", Credit: "$0.00", Debit: "$0.00" };
  // One unresolved row, and two rows the re-apply stamped resolved.
  await item(1, "unknown_type", "Mystery Type", { ...base });
  await item(2, "unknown_type", "Remainder Charge", { ...base, resolved_at: "2026-12-09T02:22:39.000Z", resolved_as: "payout" });
  await item(3, "unparsed", "Refund", { ...base, resolved_at: "2026-12-09T02:22:39.000Z", resolved_as: "renter_side_only" });
  return env;
}

describe("import review payload separates resolved rows", () => {
  test("reviewItems holds only unresolved rows; resolved rows move to resolvedReviewItems", async () => {
    const env = await seed();
    const result = await call(env, "GET", "/api/portal/admin/imports/20");
    assert.equal(result.status, 200, result.text);
    const payload = result.data as unknown as Payload;
    assert.deepEqual(payload.reviewItems.map((item) => item.id), [1]);
    assert.deepEqual(payload.resolvedReviewItems.map((item) => item.id), [2, 3]);
    assert.equal(payload.resolvedCount, 2);
    // The unresolved item keeps its existing shape.
    assert.deepEqual(Object.keys(payload.reviewItems[0]).sort(), ["detail", "externalTripId", "id", "kind", "rowNumber", "typeRaw"]);
    assert.equal(payload.reviewItems[0].typeRaw, "Mystery Type");
    assert.equal(payload.resolvedReviewItems[1].detail.resolved_as, "renter_side_only");
  });

  test("an import with no review rows reports empty lists and a zero count", async () => {
    const env = devEnv(PANAMERICA);
    const db = requireDb(env);
    await db
      .prepare(
        "INSERT INTO trip_imports (id, platform, original_filename, row_count, status, created_by, committed_at) VALUES (21, 'turo', 'sample.csv', 0, 'committed', 1, NULL)"
      )
      .bind()
      .run();
    const result = await call(env, "GET", "/api/portal/admin/imports/21");
    const payload = result.data as unknown as Payload;
    assert.deepEqual(payload.reviewItems, []);
    assert.deepEqual(payload.resolvedReviewItems, []);
    assert.equal(payload.resolvedCount, 0);
  });

  test("the page shows only unresolved rows under Needs a mapping and puts resolved rows in a collapsed section", () => {
    const source = readFileSync(new URL("../../app/admin/imports/imports-admin.tsx", import.meta.url), "utf8");
    const needs = source.indexOf("Needs a mapping");
    const resolved = source.indexOf("Resolved ({review.resolvedReviewItems");
    assert.ok(needs > 0 && resolved > needs);
    assert.match(source, /<details className="mt-10/);
    assert.doesNotMatch(source, /<details[^>]*\sopen/);
    assert.match(source, /timeZone: "America\/New_York"/);
    assert.match(source, /<ReviewItemList items=\{review\.reviewItems\} \/>/);
  });
});
