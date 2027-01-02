# Reimbursements are not owner income

Rule (Chris, 2026-12-12): tolls, gas and EV charging that a renter pays back reimburse a business expense. They are
not owner earnings. They are left out of owner income, the management-fee base and the manager-pay base everywhere.

    owner income = payout - pass-through tax - delivery - reimbursements - extras
    pass-through tax = full booking tax, except a partly paid Wheelbase booking (payout below subtotal)
                       uses tax x payout / gross (same helper as ADR)
    extras           = 0 on a partly paid Wheelbase booking when payout <= subtotal - addon
    fee base     = owner income, except extra mileage is left out of the fee base on statement dates
                   on or after 2027-01-01 (extra mileage stays 100% owner income; see portal-statement-spec.md)

## Where reimbursements come from

- **Turo**: `trips.reimbursement_cents` (migration 0034) = `Tolls & tickets` + `Gas reimbursement` +
  `Gas fee` + `On-trip EV charging` + `Post-trip EV charging` from the trip earnings CSV. These are already
  inside `Total earnings`, like Delivery. `Fines (paid to host)`, `Cleaning` and other fees are not
  reimbursements and stay owner income. (`Gas fee` is $0 on every trip in the 12/11 export, so it changes no
  balance today; it is counted so a future gas fee does not reach the owner.) Blank cells are 0; a negative correction nets against the others and the
  total never goes below 0; an unreadable cell is unknown and a re-import keeps the stored value.
- **Wheelbase**: no stored column. A `Manual Charge` payment in `wheelbase_payments` is a reimbursement when it is
  the deposit of a successful card attempt (`renter_charge_attempts.result = 'success'`) on a `toll` or `fuel`
  renter charge of the same booking: payout + card fee equals the attempt amount and the transaction date is within
  1 day before to 5 days after the attempt (UTC date). Each attempt claims at most one payment, so a partial payment
  matches only its own deposit. Every other Manual Charge (rental extensions, add-ons) stays owner income. The match
  runs when statements are read, so a charge recorded after the import is picked up with no backfill.

## Consumers

All money paths read the same rule: owner statements and balance owed (`statement-store.ts`, `fleetStatement`,
which the team `fleet-statement` route and the Monday owner payout use), the admin car report
(`money-store.ts`), owner analytics (`owner-analytics-store.ts`, `owner-analytics.ts`), manager accrual and the
manager view (`managers.ts`, `manager-view.ts`), admin business financials (management fee and manager pay
through `carStatementTotals` and `managerAccrual`), Wheelbase payment lines (`payout-statements.ts`
`withoutReimbursements`), and utilization ADR.

The admin/owner car money report (`carMoneyReport`) and the team-store monthly income summaries agree with
statements: Turo trips and Wheelbase trips with no stored payments count in the month they end; Wheelbase trips
on the payment method (on or after the November 1 cutover) count deposited money in each deposit month. Matched
Wheelbase Manual Charge deposits come out of owner income in that same deposit month. Totals, platform rows and
trip rows all use that rule.

## Business Financials

Admin Business Financials books renter reimbursements as an auto-rolled-up revenue line, "Renter reimbursements
(tolls / fuel / EV)" (`fleetRenterReimbursementsByMonth` in `business-financials.ts`), inside gross revenue and net
profit: Turo `trips.reimbursement_cents` of counted Turo trips by the month the trip ends, plus the Wheelbase Manual
Charge deposits that `paymentInputsForTrips` / `linkReimbursementPayments` flag (the same payments
`withoutReimbursements` takes out of owner statements) by deposit month (transaction date while pending). The toll
and fuel outlays are logged as operating expenses (Helm logs tolls), so a reimbursed outlay nets to zero and an
unrecovered one shows as a cost. This line and "Retained extras (portal trips)" both start on 2026-11-01
(`BUSINESS_ROLLUP_START`, the owner-statement window): earlier trips and deposits never count, not even in All time.
Before 0034 the Turo part reads 0.

## Migration and backfill

1. D1 Time Travel bookmark, then apply `migrations/0034_trip_reimbursements.sql` once with
   `wrangler d1 execute panamerica-portal --remote --file migrations/0034_trip_reimbursements.sql`.
2. Deploy. Before 0034 the code reads reimbursements as 0 and leaves the column out of writes, so either order is
   safe, but the numbers only change after both.
3. Backfill Turo: re-import the all-time Turo trip earnings CSV through Trip Import (admin page or the team
   connector) and commit. The trip upsert sets `reimbursement_cents` on every stored trip; nothing else changes
   for a trip whose other values are the same.

Closed and locked months:

- Locked statement months (`statement_month_locks`) keep the amount actually paid. The difference is booked in the
  next month as an "Adjustment for <month>" line (`applyMonthLocks`), so earlier statements are not rewritten.
- Closed car-history windows (`car_closing_snapshots`) and retired cars: Trip Import already skips those lines and
  reports them as skipped; such trips keep reimbursement 0 until the window is reopened.
- Months that are only paid (not locked) recompute: the over-payment shows as a lower (or negative) running balance
  that later rental income covers before the next payout is due. Payouts are never rewritten.
