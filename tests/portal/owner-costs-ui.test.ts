/** FE-81 My costs UI, rendered from synthetic fixture data only. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { dollarsToCents, MyCostsView, parseRoiMode, resolveRoiMode, StatementOwnerCosts } from "../../components/portal/my-costs";
import { AccountRoiView } from "../../components/portal/account-roi";
import { buildCarRoi } from "../../lib/portal/roi";
import type { OwnerCostsJson } from "../../lib/portal/owner-costs-store";

function fixture(over: Partial<OwnerCostsJson> = {}): OwnerCostsJson {
  return {
    available: true,
    carId: 7,
    month: "2026-11",
    today: "2026-12-09",
    readOnly: false,
    window: { start: "2026-11-01", end: null },
    windows: [{ start: "2026-11-01", end: null }],
    entries: [
      { id: 1, name: "GPS tracker", category: null, amountCents: 2000, startDate: "2026-11-05", frequency: "monthly", endDate: null, replacesId: null, looksLikeInsurance: false, looksLikeLoan: false, correctable: true },
    ],
    notes: { insuranceOverlap: null, loan: null },
    monthCosts: { lines: [{ entryId: 1, name: "GPS tracker", date: "2026-11-05", amountCents: 2000 }], totalCents: 2000 },
    lifetime: { fromDate: "2026-11-01", throughDate: "2026-12-09", statementNetCents: 100000, costCents: 4000, netAfterCostsCents: 96000, purchasePriceCents: 2000000, roiBeforeCosts: null, roiAfterCosts: null },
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

describe("ROI before / after your costs toggle", () => {
  const roi = (net: number, label: string) => buildCarRoi(net, 2000000, "2026-11-01") && { ...buildCarRoi(net, 2000000, "2026-11-01"), label };

  test("URL value wins; otherwise after costs when the owner has entries, else Standard", () => {
    assert.equal(resolveRoiMode("standard", true), "standard");
    assert.equal(resolveRoiMode("costs", false), "costs");
    assert.equal(resolveRoiMode(null, true), "costs");
    assert.equal(resolveRoiMode(null, false), "standard");
    assert.equal(resolveRoiMode("bogus", false), "standard");
    assert.equal(parseRoiMode("x"), null);
  });

  test("car page: Standard shows ROI before costs, Including my costs shows ROI after costs, same toggle labels as the statement", () => {
    const data = fixture();
    data.lifetime.roiBeforeCosts = roi(100000, "before label");
    data.lifetime.roiAfterCosts = roi(96000, "after label");
    const std = renderToStaticMarkup(createElement(MyCostsView, { data, ownerShareCents: 0, roiMode: "standard" }));
    assert.match(std, /ROI before your costs/);
    assert.match(std, /before label/);
    assert.doesNotMatch(std, /after label/);
    assert.match(std, />Standard</);
    assert.match(std, />Including my costs</);
    const after = renderToStaticMarkup(createElement(MyCostsView, { data, ownerShareCents: 0, roiMode: "costs" }));
    assert.match(after, /ROI after your costs/);
    assert.match(after, /after label/);
    // no explicit mode: entries exist, so after costs
    const dflt = renderToStaticMarkup(createElement(MyCostsView, { data, ownerShareCents: 0 }));
    assert.match(dflt, /after label/);
  });

  test("Account page: toggle between ROI before and after costs; no toggle before My costs is available", () => {
    const standard = buildCarRoi(100000, 2000000, "2026-11-01");
    const none = renderToStaticMarkup(createElement(AccountRoiView, { carId: 7, standardRoi: standard, costs: null, mode: "costs" }));
    assert.doesNotMatch(none, /data-roi-toggle/);
    assert.match(none, />ROI</);
    const data = fixture();
    data.lifetime.roiAfterCosts = roi(96000, "after label");
    const std = renderToStaticMarkup(createElement(AccountRoiView, { carId: 7, standardRoi: standard, costs: data, mode: "standard" }));
    assert.match(std, /data-account-roi="standard"/);
    assert.match(std, /ROI before your costs/);
    assert.match(std, new RegExp(standard.percentLabel.replace(".", "\\.")));
    const after = renderToStaticMarkup(createElement(AccountRoiView, { carId: 7, standardRoi: standard, costs: data, mode: "costs" }));
    assert.match(after, /data-account-roi="costs"/);
    assert.match(after, /ROI after your costs/);
    assert.match(after, /after label/);
  });

  test("past owner view: correct and change amount stay, add and remove go, with a note", () => {
    const data = fixture({ readOnly: true });
    const html = renderToStaticMarkup(createElement(MyCostsView, { data, ownerShareCents: 0 }));
    assert.match(html, /past-owner-note/);
    assert.match(html, />Correct</);
    assert.match(html, />Change amount</);
    assert.doesNotMatch(html, />Remove</);
    assert.doesNotMatch(html, /Add a cost/);
    const locked = fixture({ readOnly: true });
    locked.entries[0].correctable = false;
    const html2 = renderToStaticMarkup(createElement(MyCostsView, { data: locked, ownerShareCents: 0 }));
    assert.doesNotMatch(html2, />Correct</);
  });
});
