/** FE-81 My costs UI, rendered from synthetic fixture data only. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { dollarsToCents, MyCostsView, StatementOwnerCosts } from "../../components/portal/my-costs";
import type { OwnerCostsJson } from "../../lib/portal/owner-costs-store";

function fixture(over: Partial<OwnerCostsJson> = {}): OwnerCostsJson {
  return {
    available: true,
    carId: 7,
    month: "2026-11",
    today: "2026-12-09",
    readOnly: false,
    window: { start: "2026-11-01", end: null },
    entries: [
      { id: 1, name: "GPS tracker", category: null, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly", endDate: null, replacesId: null, looksLikeInsurance: false, looksLikeLoan: false },
    ],
    notes: { insuranceOverlap: null, loan: null },
    monthCosts: { lines: [{ entryId: 1, name: "GPS tracker", date: "2026-11-05", amountCents: 2000 }], totalCents: 2000 },
    lifetime: { fromDate: "2026-11-01", throughDate: "2026-12-09", statementNetCents: 100000, costCents: 4000, netAfterCostsCents: 96000, purchasePriceCents: 2000000, roiAfterCosts: null },
    ...over,
  };
}

const render = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);

describe("My costs section", () => {
  test("shows entries, the month's Net after your costs, and the after-costs P&L", () => {
    const html = render(createElement(MyCostsView, { data: fixture(), ownerShareCents: 50000 }));
    assert.match(html, /My costs/);
    assert.match(html, /GPS tracker/);
    assert.match(html, /Net after your costs/);
    assert.match(html, /\$480\.00/); // 500.00 owner share - 20.00 costs
    assert.match(html, /\$960\.00/); // lifetime after costs
    assert.match(html, /Only you see these/);
  });

  test("insurance heads-up shows only when the API flags overlapping insurance", () => {
    const off = render(createElement(MyCostsView, { data: fixture(), ownerShareCents: 0 }));
    assert.doesNotMatch(off, /insurance-overlap-note/);
    const on = render(
      createElement(MyCostsView, {
        data: fixture({ notes: { insuranceOverlap: "You have more than one insurance cost on this car. You may want to check whether you're double covered.", loan: null } }),
        ownerShareCents: 0,
      })
    );
    assert.match(on, /insurance-overlap-note/);
    assert.match(on, /double covered/);
  });

  test("the add form carries the car-payment note", () => {
    const html = render(createElement(MyCostsView, { data: fixture(), ownerShareCents: 0, editing: { kind: "add" } }));
    assert.match(html, /data-my-costs-form="add"/);
    assert.match(html, /principal, which builds equity/);
  });

  test("a past owner's section is read-only (no add, correct or remove buttons)", () => {
    const html = render(createElement(MyCostsView, { data: fixture({ readOnly: true }), ownerShareCents: 0 }));
    assert.doesNotMatch(html, /Add a cost|Correct|Remove/);
  });

  test("statement section lists the month's costs and the Net after your costs total", () => {
    const html = render(createElement(StatementOwnerCosts, { data: fixture(), monthNetCents: 30000 }));
    assert.match(html, /owner-only/);
    assert.match(html, /\$280\.00/);
  });

  test("dollar input to cents", () => {
    assert.equal(dollarsToCents("20"), 2000);
    assert.equal(dollarsToCents("$1,234.5"), 123450);
    assert.equal(dollarsToCents("0"), null);
    assert.equal(dollarsToCents("1.234"), null);
  });
});
