/**
 * ownerCarWindows(db, ownerId): the single owner-scoping function (which cars, from what date).
 * v1 builds windows from cars.owner_id + owner_since; the transfer-history work adds past windows
 * (end + readOnly). Synthetic fixture data only.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { buildEarnings, buildOwnerContext, buildOverview, buildUtilization, buildVehicleDetail } from "../../lib/portal/owner-analytics";
import { earningsJson, overviewJson, utilizationJson, vehicleDetailJson } from "../../lib/portal/owner-analytics-json";
import { loadOwnerData } from "../../lib/portal/owner-analytics-store";
import { inWindow, monthInWindow, ownerCarWindow, ownerCarWindows } from "../../lib/portal/owner-car-windows";
import { carLedgerStart, ownerViewDb } from "../../lib/portal/ledger-start";
import { seed, moveCarOwner } from "./owner-analytics-fixture";

describe("ownerCarWindows", () => {
  test("current owner: one open, writable window per car starting at the ledger start", async () => {
    const fx = await seed();
    assert.deepEqual(await ownerCarWindows(fx.db, fx.ids.a), [
      { carId: fx.ids.carA1, start: "2026-11-01", end: null, readOnly: false },
      { carId: fx.ids.carA2, start: "2026-11-01", end: null, readOnly: false },
    ]);
    assert.deepEqual(await ownerCarWindows(fx.db, fx.ids.c), []);
    assert.equal(await ownerCarWindow(fx.db, fx.ids.a, fx.ids.carB1), null);
  });

  test("owner change: the old owner keeps a read-only window up to the change (car history, 0022); the new owner starts at the change", async () => {
    const fx = await seed();
    await moveCarOwner(fx.db, fx.ids.carA2, fx.ids.b, "2026-12-01");
    assert.deepEqual(await ownerCarWindow(fx.db, fx.ids.a, fx.ids.carA2), { carId: fx.ids.carA2, start: "2026-11-01", end: "2026-12-01", readOnly: true });
    assert.deepEqual(await ownerCarWindow(fx.db, fx.ids.b, fx.ids.carA2), { carId: fx.ids.carA2, start: "2026-12-01", end: null, readOnly: false });
  });

  test("the owner-view ledger start used by the classic owner routes comes from the window", async () => {
    const fx = await seed();
    await moveCarOwner(fx.db, fx.ids.carA2, fx.ids.b, "2026-12-01");
    assert.equal(await carLedgerStart(ownerViewDb(fx.db, fx.ids.b), fx.ids.carA2), "2026-12-01");
    assert.equal(await carLedgerStart(fx.db, fx.ids.carA2), "2026-11-01", "admin/manager reads keep the ledger start");
  });

  test("window bounds: start inclusive, end exclusive; payout months overlap-checked", () => {
    const w = { start: "2026-11-10", end: "2026-12-05" };
    assert.ok(!inWindow(w, "2026-11-09"));
    assert.ok(inWindow(w, "2026-11-10"));
    assert.ok(inWindow(w, "2026-12-04"));
    assert.ok(!inWindow(w, "2026-12-05"));
    assert.ok(inWindow({ start: "2026-11-01", end: null }, "2030-01-01"));
    assert.ok(!monthInWindow(w, "2026-10"));
    assert.ok(monthInWindow(w, "2026-11"));
    assert.ok(monthInWindow(w, "2026-12"));
    assert.ok(!monthInWindow(w, "2027-01"));
  });

  test("the pages tolerate an ended, read-only window and never expose the window flags", async () => {
    const fx = await seed();
    const input = await loadOwnerData(fx.db, fx.ids.a);
    const ended = { ...input, cars: input.cars.map((c) => (c.id === fx.ids.carA2 ? { ...c, windowEnd: "2026-12-01", readOnly: true } : c)) };
    const ctx = buildOwnerContext(ended, "2026-11", "2026-12-06");
    const bodies = [
      JSON.stringify(overviewJson(buildOverview(ctx))),
      JSON.stringify(earningsJson(buildEarnings(ctx))),
      JSON.stringify(utilizationJson(buildUtilization(ctx))),
      JSON.stringify(vehicleDetailJson(buildVehicleDetail(ctx, fx.ids.carA2)!)),
    ];
    for (const body of bodies) assert.ok(!/windowEnd|readOnly/.test(body), "window flags are internal in v1");
  });

  test("no owner-facing file reads owner_since directly: scoping goes through ownerCarWindows", () => {
    const root = join(__dirname, "../..");
    const allowed = new Set([
      "lib/portal/owner-car-windows.ts", // the one reader
      "lib/portal/ledger-start.ts", // pure helpers (ownerStartDate, ownerSinceOnChange) + missing-column check
      "lib/portal/db.ts", // admin write on owner change
      "lib/portal/handler.ts", // admin write on owner change
      "lib/portal/car-transfers.ts", // admin write on owner change (car history A2 transfer-owner)
    ]);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(join(root, dir))) {
        const rel = join(dir, name);
        if (statSync(join(root, rel)).isDirectory()) walk(rel);
        else if (/\.(tsx?)$/.test(name) && /owner_since|ownerSince/.test(readFileSync(join(root, rel), "utf8"))) hits.push(rel);
      }
    };
    for (const dir of ["app", "components", "lib"]) walk(dir);
    assert.deepEqual(hits.filter((rel) => !allowed.has(rel)), []);
  });
});
