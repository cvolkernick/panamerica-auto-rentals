import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  blockerDetail,
  canReverse,
  latestMonth,
  monthStartFromInput,
  repaymentNoteError,
  repaymentStatus,
  straddleTrips,
  type RepaymentLine,
} from "../../lib/portal/transfer-ui";

// Car history slice C: the admin transfer screens. Month starts only, repayment-only, no override.

const SOURCE = readFileSync(new URL("../../app/admin/cars/car-transfer.tsx", import.meta.url), "utf8");
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("transfer screens: guard rails", () => {
  test("no override or waive control: the only mention is the sentence saying there is none", () => {
    const hits = CODE.match(/[^.\n]*\b(override|waive|waiver|force)\b[^.\n]*/gi) ?? [];
    assert.deepEqual(hits.map((h) => h.trim()), ["There is no override"]);
  });

  test("the screens call only the A2 transfer/repayment routes and the B history route", () => {
    const urls = [...CODE.matchAll(/`(\/api\/portal\/[^`]*)`|"(\/api\/portal\/[^"]*)"/g)].map((m) => m[1] ?? m[2]);
    assert.ok(urls.length > 0);
    const allowed = [
      /^\/api\/portal\/admin\/cars\/\$\{car\.id\}\/(history|reconcile\?\$\{query\}|\$\{action\})$/,
      /^\/api\/portal\/admin\/managers$/,
      /^\/api\/portal\/admin\/owners\/\$\{ownerId\}\/repayments(\/\$\{line\.id\}\/reverse)?$/,
    ];
    for (const url of urls) assert.ok(allowed.some((re) => re.test(url)), `unexpected route ${url}`);
    assert.ok(!/method:\s*"(DELETE|PATCH|PUT)"/.test(CODE), "no edit or delete calls");
  });

  test("the effective date is a month picker, never a day picker", () => {
    assert.match(CODE, /id="transfer-month"\s+type="month"/);
    assert.ok(!/id="transfer-month"[^>]*type="date"/.test(CODE));
  });
});

describe("transfer helpers", () => {
  test("monthStartFromInput turns YYYY-MM into the 1st and refuses anything else", () => {
    assert.equal(monthStartFromInput("2026-12"), "2026-12-01");
    for (const bad of ["", "2026-13", "2026-12-15", "26-12", "1999-01", "2026-1"]) assert.equal(monthStartFromInput(bad), null, bad);
    assert.equal(latestMonth("2026-12-06"), "2026-12");
  });

  test("blocker details read the route's fields", () => {
    assert.equal(
      blockerDetail({ code: "owner_balance_not_zero", message: "", balanceCents: -12345, throughMonth: "2026-11" }),
      "Owner shortfall through November 2026: $123.45. It clears only through an owner repayment."
    );
    assert.equal(
      blockerDetail({ code: "owner_balance_not_zero", message: "", balanceCents: 5000, throughMonth: "2026-11" }),
      "Owed to the owner through November 2026: $50.00."
    );
    assert.equal(blockerDetail({ code: "manager_balance_not_zero", message: "", endingOwedCents: 700, throughMonth: "2026-11" }), "Manager balance through November 2026: $7.00.");
    assert.equal(blockerDetail({ code: "rows_after_retire_date", message: "", trips: 2, expenses: 0, ledger: 1 }), "2 trips, 1 ledger on or after the date.");
    assert.equal(blockerDetail({ code: "date_in_future", message: "", latest: "2026-12-01" }), "Latest allowed: 2026-12-01.");
    assert.equal(blockerDetail({ code: "same_owner", message: "" }), null);
    assert.deepEqual(straddleTrips({ code: "trips_straddle_date", message: "" }), []);
  });

  test("repayments: a received entry reverses once; a reversal never does", () => {
    const base: RepaymentLine = { id: 1, kind: "owner_repayment_received", receivedDate: "2026-12-02", amountCents: 5000, carId: 1, methodNote: "Zelle", reversesId: null, reversed: false, hasReceipt: false };
    assert.equal(canReverse(base), true);
    assert.equal(repaymentStatus(base), "Received");
    assert.equal(canReverse({ ...base, reversed: true }), false);
    assert.equal(repaymentStatus({ ...base, reversed: true }), "Reversed");
    const reversal = { ...base, id: 2, kind: "owner_repayment_reversal" as const, amountCents: -5000, reversesId: 1 };
    assert.equal(canReverse(reversal), false);
    assert.equal(repaymentStatus(reversal), "Reversal of #1");
  });

  test("repayment note rules match the route", () => {
    assert.match(repaymentNoteError("  ") ?? "", /Required/);
    assert.match(repaymentNoteError("x".repeat(121)) ?? "", /120/);
    assert.match(repaymentNoteError("acct 123456") ?? "", /account or card numbers/);
    assert.equal(repaymentNoteError("Zelle 1234"), null);
  });
});
