/**
 * FE-81 "My costs": owner-entered private car costs. Synthetic data only (made-up names and amounts).
 *
 * Privacy: only the owner who entered a cost ever reads it. Another owner, an admin and a manager get 404
 * on the owner's car, and no admin, manager, statement or reconcile response changes when costs exist.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  dayBefore,
  hasOverlappingInsurance,
  looksLikeInsurance,
  looksLikeLoanPayment,
  monthCostRange,
  netAfterCostsCents,
  occurrenceDates,
  occurrencesInRange,
  parseCostWrite,
  type OwnerCostEntry,
} from "../../lib/portal/owner-costs";
import { call, putW9OnFile } from "./support";
import { ADMIN, as, DUAL, moveCarOwner, MGR_ONLY, OWNER_A, OWNER_B, OWNER_C, seed } from "./owner-analytics-fixture";

const SECRET = "SENTINEL-COST-GPS-TRACKER";

function entry(partial: Partial<OwnerCostEntry> & Pick<OwnerCostEntry, "startDate" | "frequency">): OwnerCostEntry {
  return { id: 1, carId: 1, name: "Cost", category: null, amountCents: 1000, endDate: null, replacesId: null, ...partial };
}

describe("cost math", () => {
  test("one-time counts once on its start date", () => {
    assert.deepEqual(occurrenceDates(entry({ startDate: "2026-11-10", frequency: "once" }), "2026-11-01", "2026-11-30"), ["2026-11-10"]);
    assert.deepEqual(occurrenceDates(entry({ startDate: "2026-10-10", frequency: "once" }), "2026-11-01", "2026-11-30"), []);
  });

  test("monthly counts every month through the end date (inclusive), clamped to short months", () => {
    const e = entry({ startDate: "2026-01-31", frequency: "monthly", endDate: "2026-04-30" });
    assert.deepEqual(occurrenceDates(e, "2026-01-01", "2026-12-31"), ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    const open = entry({ startDate: "2026-11-05", frequency: "monthly" });
    assert.deepEqual(occurrenceDates(open, "2026-11-01", "2027-01-04"), ["2026-11-05", "2026-12-05"]);
  });

  test("yearly counts on the anniversary", () => {
    const e = entry({ startDate: "2024-02-29", frequency: "yearly" });
    assert.deepEqual(occurrenceDates(e, "2024-01-01", "2026-12-31"), ["2024-02-29", "2025-02-28", "2026-02-28"]);
  });

  test("month range stays inside the month, the owner window and today", () => {
    assert.deepEqual(monthCostRange("2026-11", "2026-12-09", { start: "2026-11-01", end: null }), { from: "2026-11-01", to: "2026-11-30" });
    assert.deepEqual(monthCostRange("2026-12", "2026-12-09", { start: "2026-11-01", end: null }), { from: "2026-12-01", to: "2026-12-09" });
    assert.equal(monthCostRange("2026-12", "2026-12-20", { start: "2026-11-01", end: "2026-12-01" }), null);
    assert.equal(monthCostRange("2027-01", "2026-12-09", { start: "2026-11-01", end: null }), null);
    assert.equal(dayBefore("2026-03-01"), "2026-02-28");
  });

  test("net after costs subtracts the owner's costs and nothing else", () => {
    assert.equal(netAfterCostsCents(50000, 12000), 38000);
    const total = occurrencesInRange(
      [entry({ id: 1, startDate: "2026-11-05", frequency: "monthly", amountCents: 2000 }), entry({ id: 2, startDate: "2026-11-20", frequency: "once", amountCents: 500 })],
      "2026-11-01",
      "2026-11-30"
    ).reduce((t, r) => t + r.amountCents, 0);
    assert.equal(total, 2500);
  });

  test("validation: positive integer cents, real dates, end not before start, one-time has no end", () => {
    assert.equal(parseCostWrite({ name: "GPS", amountCents: 0, startDate: "2026-11-01", frequency: "monthly" }).ok, false);
    assert.equal(parseCostWrite({ name: "GPS", amountCents: 12.5, startDate: "2026-11-01", frequency: "monthly" }).ok, false);
    assert.equal(parseCostWrite({ name: "GPS", amountCents: 100, startDate: "2026-02-30", frequency: "monthly" }).ok, false);
    assert.equal(parseCostWrite({ name: "GPS", amountCents: 100, startDate: "2026-11-01", frequency: "monthly", endDate: "2026-10-01" }).ok, false);
    assert.equal(parseCostWrite({ name: " ", amountCents: 100, startDate: "2026-11-01", frequency: "monthly" }).ok, false);
    const once = parseCostWrite({ name: "Tint", amountCents: 100, startDate: "2026-11-01", frequency: "once", endDate: "2026-12-01" });
    assert.ok(once.ok && once.value.endDate === null);
  });
});

describe("insurance double-coverage heads-up", () => {
  const ins = (id: number, startDate: string, endDate: string | null, name = "Car insurance") =>
    entry({ id, name, startDate, endDate, frequency: "monthly" });

  test("two insurance entries active over overlapping periods: shown", () => {
    assert.equal(hasOverlappingInsurance([ins(1, "2026-11-01", null), ins(2, "2026-12-01", null, "Gap policy")]), true);
    // category alone also counts, whatever the name
    assert.equal(hasOverlappingInsurance([ins(1, "2026-11-01", null), entry({ id: 3, name: "Monthly plan", category: "insurance", startDate: "2026-11-15", frequency: "monthly" })]), true);
  });

  test("non-overlapping insurance entries (one ended before the other started, e.g. an amount change): hidden", () => {
    assert.equal(hasOverlappingInsurance([ins(1, "2026-01-01", "2026-11-30"), ins(2, "2026-12-01", null)]), false);
  });

  test("a single insurance entry: hidden", () => {
    assert.equal(hasOverlappingInsurance([ins(1, "2026-11-01", null), entry({ id: 2, name: "GPS tracker", startDate: "2026-11-01", frequency: "monthly" })]), false);
  });

  test("name match is case-insensitive on insurance, insure, policy and coverage", () => {
    for (const name of ["INSURANCE", "Insured driver add-on", "umbrella Policy", "Extra coverage"]) {
      assert.equal(looksLikeInsurance({ name, category: null }), true, name);
    }
    assert.equal(looksLikeInsurance({ name: "GPS tracker", category: null }), false);
  });

  test("loan-looking entries get the principal note", () => {
    assert.equal(looksLikeLoanPayment({ name: "Car payment", category: null }), true);
    assert.equal(looksLikeLoanPayment({ name: "Auto loan", category: null }), true);
    assert.equal(looksLikeLoanPayment({ name: "Anything", category: "loan" }), true);
    assert.equal(looksLikeLoanPayment({ name: "GPS tracker", category: null }), false);
  });
});

type Summary = {
  entries: { id: number; name: string; amountCents: number; startDate: string; endDate: string | null; replacesId: number | null; correctable?: boolean }[];
  readOnly: boolean;
  notes: { insuranceOverlap: string | null; loan: string | null };
  monthCosts: { totalCents: number; lines: { date: string; amountCents: number }[] };
  lifetime: { costCents: number; statementNetCents: number; netAfterCostsCents: number };
};

async function addCost(env: ReturnType<typeof as>, carId: number, body: Record<string, unknown>) {
  const res = await call(env, "POST", "/api/portal/cars/" + carId + "/my-costs", body);
  assert.equal(res.status, 201, res.text);
  return (res.data as { entry: { id: number } }).entry.id;
}

describe("My costs API", () => {
  test("the owner adds, lists, corrects and removes their own entries", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const id = await addCost(a, fx.ids.carA1, { name: SECRET, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    await addCost(a, fx.ids.carA1, { name: "Window tint", amountCents: 15000, startDate: "2026-11-20", frequency: "once" });
    const got = await call(a, "GET", "/api/portal/cars/" + fx.ids.carA1 + "/my-costs?month=2026-11");
    assert.equal(got.status, 200, got.text);
    const s = got.data as unknown as Summary;
    assert.equal(s.entries.length, 2);
    assert.equal(s.monthCosts.totalCents, 17000);
    assert.equal(s.lifetime.netAfterCostsCents, s.lifetime.statementNetCents - s.lifetime.costCents);

    const fixed = await call(a, "PATCH", "/api/portal/cars/" + fx.ids.carA1 + "/my-costs/" + id, { amountCents: 2100 });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal((fixed.data as { entry: { amountCents: number } }).entry.amountCents, 2100);

    const bad = await call(a, "POST", "/api/portal/cars/" + fx.ids.carA1 + "/my-costs", { name: "x", amountCents: -5, startDate: "2026-11-05", frequency: "monthly" });
    assert.equal(bad.status, 400);

    assert.equal((await call(a, "DELETE", "/api/portal/cars/" + fx.ids.carA1 + "/my-costs/" + id)).status, 200);
    const after = (await call(a, "GET", "/api/portal/cars/" + fx.ids.carA1 + "/my-costs?month=2026-11")).data as unknown as Summary;
    assert.deepEqual(after.entries.map((e) => e.name), ["Window tint"]);
  });

  test("changing a recurring amount ends the old entry and starts a new one; past months keep the old amount", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const base = "/api/portal/cars/" + fx.ids.carA1 + "/my-costs";
    const id = await addCost(a, fx.ids.carA1, { name: "GPS tracker", amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    assert.equal((await call(a, "POST", base + "/" + id + "/change-amount", { amountCents: 2500, effectiveDate: "2026-11-05" })).status, 400);
    const changed = await call(a, "POST", base + "/" + id + "/change-amount", { amountCents: 2500, effectiveDate: "2026-12-01" });
    assert.equal(changed.status, 201, changed.text);
    const s = (await call(a, "GET", base + "?month=2026-11")).data as unknown as Summary;
    const old = s.entries.find((e) => e.id === id);
    const next = s.entries.find((e) => e.replacesId === id);
    assert.equal(old?.endDate, "2026-11-30");
    assert.equal(old?.amountCents, 2000);
    assert.deepEqual({ start: next?.startDate, amount: next?.amountCents, end: next?.endDate }, { start: "2026-12-01", amount: 2500, end: null });
    assert.equal(s.monthCosts.totalCents, 2000);
    assert.equal(s.notes.insuranceOverlap, null);

    const once = await addCost(a, fx.ids.carA1, { name: "Tint", amountCents: 100, startDate: "2026-11-02", frequency: "once" });
    assert.equal((await call(a, "POST", base + "/" + once + "/change-amount", { amountCents: 200, effectiveDate: "2026-12-01" })).status, 400);
  });

  test("insurance heads-up through the API: overlapping shows, single hidden, never changes numbers", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const base = "/api/portal/cars/" + fx.ids.carA1 + "/my-costs?month=2026-11";
    await addCost(a, fx.ids.carA1, { name: "Car insurance", amountCents: 9000, startDate: "2026-11-01", frequency: "monthly" });
    const single = (await call(a, "GET", base)).data as unknown as Summary;
    assert.equal(single.notes.insuranceOverlap, null);
    await addCost(a, fx.ids.carA1, { name: "Second policy", amountCents: 8000, startDate: "2026-11-10", frequency: "monthly" });
    const both = (await call(a, "GET", base)).data as unknown as Summary;
    assert.match(both.notes.insuranceOverlap ?? "", /double covered/);
    assert.equal(both.monthCosts.totalCents, 17000);
  });

  test("another owner, an admin, a manager and a dual-role account get 404 and never see the data", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const id = await addCost(a, fx.ids.carA1, { name: SECRET, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    const base = "/api/portal/cars/" + fx.ids.carA1 + "/my-costs";
    for (const email of [OWNER_B, OWNER_C, ADMIN, MGR_ONLY, DUAL]) {
      const env = as(fx, email);
      const reads = [
        await call(env, "GET", base + "?month=2026-11"),
        await call(env, "POST", base, { name: "x", amountCents: 1, startDate: "2026-11-05", frequency: "once" }),
        await call(env, "PATCH", base + "/" + id, { amountCents: 1 }),
        await call(env, "DELETE", base + "/" + id),
        await call(env, "POST", base + "/" + id + "/change-amount", { amountCents: 1, effectiveDate: "2026-12-01" }),
      ];
      for (const res of reads) {
        assert.ok(res.status === 404 || res.status === 403, email + " got " + res.status);
        assert.ok(!res.text.includes(SECRET), email + " saw the entry");
      }
    }
    // A cannot reach the entry through someone else's car id either.
    assert.equal((await call(a, "PATCH", "/api/portal/cars/" + fx.ids.carB1 + "/my-costs/" + id, { amountCents: 1 })).status, 404);
    // The admin's own car lists only the admin's own entries (none).
    const adminOwn = (await call(as(fx, ADMIN), "GET", "/api/portal/cars/" + fx.ids.carAdmin + "/my-costs?month=2026-11")).data as unknown as Summary;
    assert.deepEqual(adminOwn.entries, []);
    // Still intact for A.
    const mine = (await call(a, "GET", base + "?month=2026-11")).data as unknown as Summary;
    assert.equal(mine.entries[0].amountCents, 2000);
  });

  test("admin, manager, reconcile and the Standard owner statement are byte-identical with and without costs", async () => {
    const fx = await seed();
    const admin = as(fx, ADMIN);
    const mgr = as(fx, MGR_ONLY);
    const a = as(fx, OWNER_A);
    const car = fx.ids.carA1;
    const reads: [ReturnType<typeof as>, string][] = [
      [admin, "/api/portal/admin/cars/" + car + "/statement?month=2026-11"],
      [admin, "/api/portal/admin/cars/" + car + "/report?month=2026-11"],
      [admin, "/api/portal/admin/owners/" + fx.ids.a + "/fleet-statement?month=2026-11"],
      [admin, "/api/portal/admin/owners/" + fx.ids.a + "/payouts"],
      [admin, "/api/portal/admin/owners"],
      [admin, "/api/portal/admin/cars"],
      [admin, "/api/portal/admin/cars/" + car],
      [admin, "/api/portal/admin/cars/" + car + "/expenses?month=2026-11"],
      [admin, "/api/portal/admin/cars/" + car + "/reconcile?action=transfer-owner&date=2026-12-01&ownerId=" + fx.ids.c],
      [admin, "/api/portal/admin/wheelbase-reconciliation"],
      [admin, "/api/portal/admin/utilization?month=2026-11"],
      [mgr, "/api/portal/manager"],
      [mgr, "/api/portal/manager/cars"],
      [mgr, "/api/portal/manager/cars/" + car + "/statement?month=2026-11"],
      [mgr, "/api/portal/manager/cars/" + car + "/ledger?month=2026-11"],
      [a, "/api/portal/cars/" + car + "/statement?month=2026-11"],
      [a, "/api/portal/cars/" + car + "/report?month=2026-11"],
      [a, "/api/portal/fleet/statement?month=2026-11"],
      [a, "/api/portal/cars/" + car + "/detail?month=2026-11"],
      [a, "/api/portal/fleet/overview?month=2026-11"],
    ];
    const before = [];
    for (const [env, path] of reads) before.push(await call(env, "GET", path));
    await addCost(a, car, { name: SECRET, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    await addCost(a, car, { name: "Car insurance", amountCents: 9000, startDate: "2026-11-01", frequency: "monthly" });
    for (let i = 0; i < reads.length; i += 1) {
      const after = await call(reads[i][0], "GET", reads[i][1]);
      assert.equal(after.status, before[i].status, reads[i][1]);
      assert.equal(after.text, before[i].text, "changed: " + reads[i][1]);
      assert.ok(!after.text.includes(SECRET), "leaked into " + reads[i][1]);
    }
    assert.ok(before.filter((r) => r.status === 200).length >= 15, "most reads should succeed");
  });

  test("car transfer: entries stay with the owner who entered them", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const c = as(fx, OWNER_C);
    const car = fx.ids.carA1;
    const base = "/api/portal/cars/" + car + "/my-costs";
    await addCost(a, car, { name: SECRET, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    await moveCarOwner(fx.db, car, fx.ids.c, "2026-12-01");

    // New owner: the car is theirs, the list is empty, and nothing of A's shows anywhere.
    const fresh = await call(c, "GET", base + "?month=2026-11");
    assert.equal(fresh.status, 200, fresh.text);
    assert.deepEqual((fresh.data as unknown as Summary).entries, []);
    assert.ok(!fresh.text.includes(SECRET));
    const freshDec = await call(c, "GET", base + "?month=2026-12");
    assert.ok(!freshDec.text.includes(SECRET));

    // Old owner: still sees their entries, read-only, counted only inside their window (November).
    const old = await call(a, "GET", base + "?month=2026-11");
    assert.equal(old.status, 200, old.text);
    const s = old.data as unknown as Summary;
    assert.equal(s.readOnly, true);
    assert.equal(s.entries[0].name, SECRET);
    assert.equal(s.monthCosts.totalCents, 2000);
    const id = s.entries[0].id;
    // ...but the old owner can still correct it and change its amount (Chris 2026-12-09 6:07 AM ET).
    assert.equal(s.entries[0].correctable, true);
    const fixed = await call(a, "PATCH", base + "/" + id, { amountCents: 2200 });
    assert.equal(fixed.status, 200, fixed.text);
    assert.equal((fixed.data as { entry: { amountCents: number } }).entry.amountCents, 2200);
    // Changing the amount keeps history: the old entry ends the day before, and the new one stops at the end of
    // the old owner's period (transfer 2026-12-01), so it never runs into the new owner's time.
    const changed = await call(a, "POST", base + "/" + id + "/change-amount", { amountCents: 2500, effectiveDate: "2026-11-20" });
    assert.equal(changed.status, 201, changed.text);
    const c2 = changed.data as unknown as { ended: { endDate: string }; entry: { startDate: string; endDate: string | null } };
    assert.equal(c2.ended.endDate, "2026-11-19");
    assert.deepEqual({ start: c2.entry.startDate, end: c2.entry.endDate }, { start: "2026-11-20", end: "2026-11-30" });
    // An amount change dated after the transfer is outside the old owner's period. (Use the new segment, which
    // still runs to the end of the old owner's period.)
    const segId = (changed.data as unknown as { entry: { id: number } }).entry.id;
    const late = await call(a, "POST", base + "/" + segId + "/change-amount", { amountCents: 2600, effectiveDate: "2026-12-05" });
    assert.equal(late.status, 409, late.text);
    assert.equal((late.data as { reason: string }).reason, "outside_ownership");
    // Correcting the start date to after the transfer is rejected too.
    const moved = await call(a, "PATCH", base + "/" + segId, { startDate: "2026-12-03" });
    assert.equal(moved.status, 409, moved.text);
    assert.equal((moved.data as { reason: string }).reason, "outside_ownership");
    // Add and Remove stay closed for a past owner.
    assert.equal((await call(a, "DELETE", base + "/" + id)).status, 409);

    const dec = (await call(a, "GET", base + "?month=2026-12")).data as unknown as Summary;
    assert.equal(dec.monthCosts.totalCents, 0);
    // Lifetime inside the old owner's period: Nov 5 at the corrected 2200, plus Nov 20 at the new 2500.
    assert.equal(dec.lifetime.costCents, 4700);
    assert.equal((await call(a, "POST", base, { name: "x", amountCents: 1, startDate: "2026-11-05", frequency: "once" })).status, 409);

    // The new owner adds their own; the old owner never sees it.
    const newId = await addCost(c, car, { name: "New owner GPS", amountCents: 1500, startDate: "2026-12-02", frequency: "monthly" });
    assert.ok(!(await call(a, "GET", base + "?month=2026-12")).text.includes("New owner GPS"));

    // The new owner cannot see or edit the old owner's entries, and other owners and admins cannot either.
    for (const env of [c, as(fx, OWNER_B), as(fx, ADMIN), as(fx, MGR_ONLY)]) {
      for (const res of [
        await call(env, "PATCH", base + "/" + id, { amountCents: 1 }),
        await call(env, "POST", base + "/" + id + "/change-amount", { amountCents: 1, effectiveDate: "2026-11-20" }),
      ]) {
        assert.equal(res.status, 404, res.text);
        assert.ok(!res.text.includes(SECRET));
      }
    }
    // The old owner cannot edit the new owner's entry.
    assert.equal((await call(a, "PATCH", base + "/" + newId, { amountCents: 1 })).status, 404);
    // The new owner can edit their own entry (they hold the car).
    assert.equal((await call(c, "PATCH", base + "/" + newId, { amountCents: 1600 })).status, 200);
  });
});

describe("past owner: entries dated outside their ownership period", () => {
  test("an old owner's entry that starts after the transfer can't be corrected or changed", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const car = fx.ids.carA1;
    const base = "/api/portal/cars/" + car + "/my-costs";
    await moveCarOwner(fx.db, car, fx.ids.c, "2026-12-01");
    // Planted directly (the API would not let a past owner add one): starts after A's period ended.
    const planted = await fx.db
      .prepare(
        "INSERT INTO owner_private_costs (owner_id, car_id, name, amount_cents, start_date, frequency) VALUES (?, ?, 'Late entry', 1000, '2026-12-10', 'monthly')"
      )
      .bind(fx.ids.a, car)
      .run();
    const id = Number(planted.meta.last_row_id);
    const list = (await call(a, "GET", base + "?month=2026-12")).data as unknown as Summary;
    assert.equal(list.entries.find((e) => e.id === id)?.correctable, false);
    const patch = await call(a, "PATCH", base + "/" + id, { amountCents: 1100 });
    assert.equal(patch.status, 409, patch.text);
    assert.equal((patch.data as { reason: string }).reason, "outside_ownership");
    const change = await call(a, "POST", base + "/" + id + "/change-amount", { amountCents: 1100, effectiveDate: "2026-12-20" });
    assert.equal(change.status, 409, change.text);
  });
});

describe("retired car: the last owner has the same rights as a past owner", () => {
  async function retire(fx: Awaited<ReturnType<typeof seed>>, car: number, ownerId: number) {
    const admin = as(fx, ADMIN);
    const plan = (await call(admin, "GET", "/api/portal/admin/cars/" + car + "/reconcile?action=retire&date=2026-12-01")).data as unknown as {
      blockers: { code: string; balanceCents?: number }[];
    };
    const balance = plan.blockers.find((b) => b.code === "owner_balance_not_zero")?.balanceCents ?? 0;
    if (balance > 0) {
      await putW9OnFile(admin, ownerId);
      const paid = await call(admin, "POST", "/api/portal/admin/owners/" + ownerId + "/payouts", {
        periodMonth: "2026-11",
        paidDate: "2026-11-30",
        amountCents: balance,
        note: "settle",
      });
      assert.equal(paid.status, 201, paid.text);
    }
    const done = await call(admin, "POST", "/api/portal/admin/cars/" + car + "/retire", { date: "2026-12-01", reason: "test retire" });
    assert.equal(done.status, 200, done.text);
  }

  test("last owner can Correct and Change amount in period; out of period is 409 outside_ownership; Add and Remove stay 409", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const car = fx.ids.carA2; // one trip and one expense in November, nothing after
    const base = "/api/portal/cars/" + car + "/my-costs";
    const id = await addCost(a, car, { name: "GPS tracker", amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    await retire(fx, car, fx.ids.a);

    const list = (await call(a, "GET", base + "?month=2026-11")).data as unknown as Summary & { windows: { start: string; end: string | null }[] };
    assert.equal(list.readOnly, true);
    assert.deepEqual(list.windows, [{ start: "2026-11-01", end: "2026-12-01" }]);
    assert.equal(list.entries.find((e) => e.id === id)?.correctable, true);

    // Correct in period.
    const fixed = await call(a, "PATCH", base + "/" + id, { amountCents: 2200 });
    assert.equal(fixed.status, 200, fixed.text);
    // Change amount in period: history kept, new segment ends on the last day of the ownership period.
    const changed = await call(a, "POST", base + "/" + id + "/change-amount", { amountCents: 2500, effectiveDate: "2026-11-20" });
    assert.equal(changed.status, 201, changed.text);
    const c = changed.data as unknown as { ended: { endDate: string }; entry: { id: number; startDate: string; endDate: string | null } };
    assert.equal(c.ended.endDate, "2026-11-19");
    assert.deepEqual({ start: c.entry.startDate, end: c.entry.endDate }, { start: "2026-11-20", end: "2026-11-30" });

    // Out of period: 409 outside_ownership.
    const late = await call(a, "POST", base + "/" + c.entry.id + "/change-amount", { amountCents: 2600, effectiveDate: "2026-12-05" });
    assert.equal(late.status, 409, late.text);
    assert.equal((late.data as { reason: string }).reason, "outside_ownership");
    const moved = await call(a, "PATCH", base + "/" + c.entry.id, { startDate: "2026-12-03" });
    assert.equal(moved.status, 409, moved.text);
    assert.equal((moved.data as { reason: string }).reason, "outside_ownership");

    // Add and Remove stay closed.
    const add = await call(a, "POST", base, { name: "New", amountCents: 100, startDate: "2026-11-05", frequency: "once" });
    assert.equal(add.status, 409, add.text);
    assert.equal((add.data as { reason: string }).reason, "read_only");
    const del = await call(a, "DELETE", base + "/" + id);
    assert.equal(del.status, 409, del.text);
    assert.equal((del.data as { reason: string }).reason, "read_only");
  });

  test("other owners, admin and managers get 404 on the last owner's entries of a retired car", async () => {
    const fx = await seed();
    const a = as(fx, OWNER_A);
    const car = fx.ids.carA2;
    const base = "/api/portal/cars/" + car + "/my-costs";
    const id = await addCost(a, car, { name: SECRET, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly" });
    await retire(fx, car, fx.ids.a);
    for (const email of [OWNER_B, OWNER_C, ADMIN, MGR_ONLY, DUAL]) {
      const env = as(fx, email);
      for (const res of [
        await call(env, "GET", base + "?month=2026-11"),
        await call(env, "PATCH", base + "/" + id, { amountCents: 1 }),
        await call(env, "POST", base + "/" + id + "/change-amount", { amountCents: 1, effectiveDate: "2026-11-20" }),
        await call(env, "DELETE", base + "/" + id),
        await call(env, "POST", base, { name: "x", amountCents: 1, startDate: "2026-11-05", frequency: "once" }),
      ]) {
        assert.equal(res.status, 404, email + " " + res.status + " " + res.text);
        assert.ok(!res.text.includes(SECRET));
      }
    }
  });
});
