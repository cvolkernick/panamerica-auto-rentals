# Owner portal: management fee, running balance, payouts, and monthly statement

Follows the money MVP (`docs/portal-money-mvp-spec.md`, PR #27, main `c27b840`).
Approved by Chris at 1:03 AM ET (America/New_York) on Monday, November 23, 2026:
"Yes, start building the fee, carry-forward and statement update now."

No merge, deploy, or production D1 write is part of this change. `migrations/0006_payouts.sql`
is applied by hand later, after the PR is approved.

## 1. Chris's rules (his words, 11/23 12:57 to 1:02 AM ET)

1. "Any expenses that are logged should be deducted from any rental proceeds for each period. If there are any expenses that have not been accounted for in a previous period (for example, if the prior period had expense but no rentals, or if the prior period(s)' rental income did not fully cover all outstanding expense), any remainder should be accounted for and deducted from following rental proceeds, until expenses are covered. In other words, expenses should accrue so long as they exceed rental proceeds, and payouts should only be made if there is a net surplus that has accrued."
   The main example is onboarding: road-ready work done before the first rentals, possibly in a month that closes before any rental income.
2. "Panamerica management fee is based strictly on rental revenue, regardless of expense. So Panamerica fees should be calculated *pre* expense, and then included in the period statement as a final expense when the period comes to a close. This would also factor into whether a balance rolls over to the next month or not."
3. "Let's keep all expense/revenues self-contained on a car-by-car basis. Each car should be self-contained and self-sustaining." Nothing is ever pooled across an owner's cars.
4. One flagship management plan with the public trip-length tiers: 20% for trips under 7 days, 15% for 7 to 21 days, 10% over 21 days.

## 2. Management fee

Code: `lib/portal/statement.ts` (`tripLengthDays`, `feeRateBps`, `managementFeeCents`, `feeForTrip`).

- Charged per trip, only on trips with `counts_as_income = 1`. Booked, in-progress, and other
  not-yet-counted trips earn no fee.
- **Fee base (assumption, written down on purpose):** the trip's counted income, the same number
  the net report already uses: `payout_cents - COALESCE(tax_cents, 0)`. For Turo that is the
  payout (Turo payouts are already net of sales tax). For Wheelbase it is the payout after the
  sales-tax pass-through. Platform fees the platform already took (Turo's cut, Wheelbase CC and
  Wheelbase fees) are already out of the payout, so the fee is on what the platform actually
  paid for the car, not on the guest-facing trip price.
- **Trip length:** calendar days from `start_date` to `end_date` (both YYYY-MM-DD, local trip
  dates). A same-day trip, or a trip with no usable end date, counts as 1 day. Clock times are
  not used, so a few hours late on return does not move a trip into another tier.
- **Tiers:** under 7 days 20%; 7 through 21 days 15% (exactly 7 and exactly 21 are both 15%);
  22 days and over 10%. Rates are held as basis points (2000 / 1500 / 1000).
- **Rounding:** per trip, to integer cents, half up: `floor((base * bps + 5000) / 10000)`. A
  month's fee is the sum of its trips' rounded fees (never re-rounded on the total). A base of
  zero or less earns no fee.
- **Cancellation fees:** a Turo guest or host cancellation with a non-zero payout already counts
  as income (MVP rule), so it earns a fee at the booked trip's length.
- **Month:** a trip's fee lands in the month its `end_date` falls in (the scheduled end, so a paid
  cancellation uses it too; a trip with no `end_date` falls back to `start_date`), the same
  attribution the net report uses. A trip that does not count as income (Booked, In-progress) earns
  nothing and never opens a month after the current one, so a still-running trip stays off
  statements until it finishes. Trips are not split across months.
  Trip length (fee tier) and manager assignment still use the trip's `start_date`.
- The fee is shown as the last expense line on the statement, after logged expenses.
- The old manual `commission` expense category still exists for existing rows, but the admin
  form warns that the management fee is now automatic. Logging the fee by hand would double it.

## 3. Running balance per car per month

### Ledger start (Chris, 11/26 via Grok)

Panamerica started running cars through the portal in November 2026, so every car's money
starts on **2026-11-01** and November opens at $0.00. Code: `lib/portal/ledger-start.ts`.

- Trips with `end_date` (falling back to `start_date` when null), expenses with `entry_date`, and legacy `car_ledger` rows dated before a
  car's ledger start, and payouts whose `period_month` is before the start month, stay in the
  database and are never deleted. No money or report path reads them: statements and their
  history, opening and closing balances, month, to-date and all-time report totals, the owner
  view, team connector income and expense lists, and the manager view and accrual.
- Per car: `cars.ledger_start_date` (migration 0011) is nullable; NULL means the 2026-11-01
  default, applied in code. The column is read defensively, so the code works before 0011 is
  applied.
- Re-importing a pre-start trip still updates its stored row (the import is idempotent), but no
  balance changes, because nothing that sums money reads it.
- Admin and team expense writes (create and edit) dated before the car's start, and admin payout
  writes whose period month or paid date is before it, are rejected with "This date is before this
  car's ledger start (YYYY-MM-DD)." The payout log lists only payouts on or after the start month.

Code: `buildStatements` in `lib/portal/statement.ts`. Months are America/New_York calendar
months. Trips count in their `end_date` month, expenses in their `entry_date` month, payouts in
their `period_month`.

For trips, the ledger-start check uses the same date as the month: a trip counts when its
`end_date` (or `start_date` if null) is on or after the car's ledger start. A trip that began
before the start but ended on or after it (for example 2026-10-26 to 2026-11-01) counts in the
start month. Utilization keeps its own day-based window and is unchanged.

Each car has **one running balance** (revised 11/23 per Chris's rule that "payouts should only be
made if there is a net surplus that has accrued" and "expenses should accrue so long as they
exceed rental proceeds"):

```
balance through M = sum over months <= M of (income - expenses - management fee)
                    - sum of payouts recorded for months <= M
payout due through M = max(0, balance through M)
```

A negative balance is the carried shortfall. An unpaid surplus is not owed separately for its own
month: it stays in the balance and is netted against any later shortfall before anything is paid.

The run starts at the car's first activity month (earliest trip, expense, or payout) and goes
through the later of the current month and the requested month. Per month `m`:

```
opening(m)    = ending(m - 1)              (0 for the first month; positive or negative)
closing(m)    = opening(m) + income(m) - expenses(m) - fee(m)
ending(m)     = closing(m) - paid(m)       (= balance through m; becomes next month's opening)
payout_due(m) = max(0, ending(m))
```

- The statement's opening line is the opening balance, positive (unpaid surplus carried in) or
  negative (shortfall carried in).
- "Payout due now" is the latest month's `payout_due`, not a sum across months.
- The current month is marked open. Its payout due is labeled "if the month closed today".
- A month before the car's first activity reads as an empty zero statement.
- Each car is computed only from its own trips, expenses, and payouts. There is no owner-level
  pooling anywhere.

Netting example (test): June closes +$80 (after the fee) and is not paid. July has $120 of
maintenance and no trips: opening +$80, ending -$40, payout due $0. August earns $80 after the
fee: opening -$40, ending +$40, payout due $40.

Worked onboarding example (unit and API tests): $800 road-ready work in October, no trips.
October closes at -$800 and carries it. November has a 5-day trip with $500 income: fee $100
(20%), closing -$400, carried. December has a 10-day trip with $1,000 income: fee $150 (15%),
closing +$450, payout due $450.

## 4. Payout records

Migration `migrations/0006_payouts.sql`, table `payouts`:
`id, car_id, period_month (YYYY-MM), paid_date (YYYY-MM-DD), amount_cents (> 0), note (<= 80
chars, optional), created_at, created_by`. `car_id` is `ON DELETE RESTRICT`, and deleting a car
with payouts returns 409 `car_has_payouts`.

- No bank, account, routing, Zelle, or guest details. The API rejects a note with an `@`, or a
  run of 6 or more digits (with optional spaces or dashes), so account and phone numbers cannot
  be typed in.
- `period_month` cannot be later than the current Eastern month.
- Admin: `GET/POST /api/portal/admin/cars/:id/payouts`, `DELETE /api/portal/admin/cars/:id/payouts/:payoutId`.
  POST and DELETE go through the same session CSRF token and same-origin check as every other
  admin write. A payout id under the wrong car id is 404. There is no edit; delete and re-record.
- Owner: `GET /api/portal/cars/:id/payouts`, read-only, `owner_id`-scoped (404 for a car the
  owner does not own). Non-GET is 404.

### 4.1 A re-import that changes a month already paid out

Trip rows are upserted on `(platform, external_trip_id)`, so a later import can change a paid
month's income. Payout rows are never touched by an import, and nothing recomputes or rewrites
them. The statement is recomputed from current data every time, so any revision just moves the
running balance:

- **Income goes down** (refund, adjustment): the balance after the payout goes negative. The
  statement flags the overpaid amount, payout due is 0, and the shortfall carries forward and is
  recovered from later rental income. Nothing is clawed back by editing the payout.
- **Income goes up**: the extra raises the balance and shows up in payout due from that month on.

## 5. Monthly statement

API: `GET /api/portal/admin/cars/:id/statement?month=YYYY-MM` (admin) and
`GET /api/portal/cars/:id/statement?month=YYYY-MM` (owner, `owner_id`-scoped). The response has
the car (year, make, model, plate), the month's statement, the full month-by-month history, the
total owed, and the fee tiers.

Statement lines, in order: opening balance (positive or negative); trips ending this month (platform, dates,
status, days, counted income, fee rate, fee; no guest names); rental income; each expense and the
expense total; Panamerica management fee (last expense line); closing balance; payouts recorded
(each one); ending balance carried to next month; payout due (zero while the balance is negative).

UI:
- Admin car page (`/admin/cars/<plate>/`) and owner view (`/owner/`): the existing net report
  totals stay (relabeled "Net before fee"), followed by the monthly statement, a running-balance
  table for the last 12 months, and, for admin, the payout list and "Record payout" form.
- Printable page: `/admin/statement/?car=<id>&month=YYYY-MM` and
  `/owner/statement/?car=<id>&month=YYYY-MM`. Paper styling; print CSS hides the site header,
  footer, and buttons, so the browser's Print / Save as PDF gives a clean one-page statement.
  Both pages are `noindex` and sit under the existing `/admin/*` and `/owner/*` header rules.

## 6. Tests

`tests/portal/statement.test.ts`: trip length; 6/7/21/22-day boundaries; half-up rounding per
trip; non-income trips earn no fee; cancellation-fee income; an unpaid month-1 surplus netted
against a month-2 shortfall; a partial payout drawing down the balance; onboarding (October expense, no
trips, covered by November and December income, payout only once positive); multi-month
shortfall including a month with no income (fee 0); no pooling across cars; overpay carries
forward; open month; payout validation; the API end to end on a memory D1 with all migrations
(Wheelbase-style tax pass-through as fee base, empty month before first activity, no guest data
in the payload); owner isolation (statement and payouts 404 for another owner's car, admin routes
403 for owners, payout under the wrong car 404, car delete blocked by payouts); a re-import after
a payout in both directions with the payout row unchanged; and CSRF (wrong or missing token, and a
cross-origin request, are 403; the right token on the same origin is 201/200).

## 7. Open questions for Chris

1. Fee base: counted income (platform payout after tax, after the platform's own fees), as built.
   Should it instead be the guest-facing trip price (Turo trip price, Wheelbase Subtotal)?
2. Trip length: calendar days from start to end date, as built. Turo's export also has a "Trip
   days" column; should Turo trips use that instead?
3. A trip that only has a negative or zero counted amount (for example a refund-only adjustment)
   earns no fee and does not refund an earlier fee. Is that right?
4. Payouts for the current, still-open month are allowed (for mid-month payouts). Should they
   wait until the month closes?

## 8. Fleet summary and owner-level payouts (2026-12-02, Chris t1845u to t1847u, for Justin)

Superseding notes for sections 3 to 5 above:

- **Per-car statements carry no payout lines.** A car's statement and history show income, expenses,
  the management fee, and the car's own running net (opening, "Car running net").
  Payouts recorded, payout due, ending balance, and overpaid are gone from the per-car API, the car
  page, and the printable statement. Expenses and everything else per car are unchanged.
- **Fleet summary** (owner page, default tab "Fleet summary"; "Each car" tab keeps the per-car
  views): `GET /api/portal/fleet/statement?month=YYYY-MM` (owner, scoped to that owner's cars) and
  `GET /api/portal/admin/owners/:id/fleet-statement?month=YYYY-MM` (admin, same payload). One row per
  car (gross, expenses, Panamerica share, owner net) read straight from that car's own statement,
  plus a fleet total. Code: `lib/portal/fleet-summary.ts` (pure sums, no new fee or balance math).
- **One payout per owner on the net of all cars.**
  `amount due = max(0, sum of car net to date - payouts with period month <= selected month)`.
  A car with a shortfall now nets against the owner's other cars (this replaces rule 3 in section 1
  for payouts only; each car's own statement is still self-contained).
- **Storage.** A new payout is recorded at owner level (`POST /api/portal/admin/owners/:id/payouts`,
  `DELETE .../payouts/:payoutId`) and tagged with `payouts.owner_id` (migration 0022). Reads select
  by owner, so a car that later changes owner leaves its stored payouts with the owner they were
  paid to. Migration 0049 makes `car_id` nullable (`ON DELETE SET NULL`): removing the storing car
  keeps the payout with that owner. New rows still record the owner's lowest-id car when one exists,
  because the team write log still needs a car. The old per-car payout routes (admin and owner) are
  removed. The fleet summary lists these payouts in an owner-level table (paid on, period, amount,
  note). Apply 0049 by hand; do not run it from a deploy.
- Month close: there is no month-close or locking in the portal beyond the "open" flag on the
  current month; the fleet summary shows "(month open)" when the selected month is still open.

## Delivery fee (migration 0014)

Turo's trip earnings export (47 columns) has a `Delivery` column. It is already inside `Total earnings`
(`payout_cents`, unchanged). It belongs to the company and the managing manager, not the owner.

- Stored in `trips.delivery_cents` (and `trip_import_rows.delivery_cents`). NULL = not saved yet
  (old imports, Wheelbase, manual income); math treats NULL as 0. A blank Turo cell is stored as 0.
  Re-importing the trip earnings export updates it on the existing trip.
- Owner counted income = `payout_cents - COALESCE(tax_cents, 0) - COALESCE(delivery_cents, 0)`.
  This is the owner statement, fleet summary, ROI and car report income, and the management-fee base,
  so the owner pays no management fee on delivery. Recorded payouts (`car_ledger` payout rows) are untouched.
- Manager accrual for an income-counting trip covered by an assignment =
  `managerShareCents(fee, shareBps) + managerShareCents(delivery_cents, shareBps)` (half up).
  Delivery is not in the fee base, so it is not counted twice. No covering manager: company keeps all delivery.
- Only trips that count as income move owner or manager money; others still store delivery.

## Extra mileage (migration 0041, cutover 2027-01-01)

Turo's trip earnings export has an `Excess distance` column. Wheelbase's bookings export has a
`Mileage Fee` column. Both amounts are already inside the trip payout (`payout_cents`, unchanged).
Unlike delivery, extras and reimbursements, extra mileage **is** owner income. From statement dates
on or after **2027-01-01** it is left out of the management-fee base only, and credited 100% to the
owner.

- Stored in `trips.extra_mileage_cents` (and `trip_import_rows.extra_mileage_cents`). NULL = not
  saved yet; math treats NULL as 0. A blank cell is stored as 0. A negative cell is stored as 0.
  An unreadable cell is NULL so a re-import keeps the stored value.
- Owner counted income stays `payout - tax - delivery - reimbursements - extras`. Extra mileage
  remains inside that income.
- **Before 2027-01-01:** extra mileage stays in the management-fee base, matching every earlier
  statement. Historical balances do not change.
- **On or after 2027-01-01:** `managementFeeCents` is figured on fee-eligible rental income
  (counted income minus extra mileage). The fee base never goes below 0 if extra mileage is larger
  than counted income. Closing balance and car running net stay
  `opening + income - expenses - fee`, which is the same as
  `opening + rental income + extra mileage - management fee - expenses`.
- The cutover uses the line's statement date: trip end date (or start date), or a Wheelbase
  payment's deposit date. A 2026 payment keeps extra mileage in the fee base even if a later
  payment of the same booking lands in 2027.
- Wheelbase payment lines still split tax across payments in proportion to payout. Extra mileage
  is split the same way for the fee base and the statement line, and does not change the tax split.
- Per-car statements, the fleet summary, and earnings views show extra mileage as its own line
  when it is non-zero: "Extra mileage (100% to owner, no management fee)".
