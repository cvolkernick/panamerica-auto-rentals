import { EXPENSE_CATEGORY_LABELS, isExpenseCategory } from "@/lib/portal/expenses";
import { formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { platformGroup } from "@/lib/portal/owner-analytics";
import type { CarStatementJson } from "@/lib/portal/types";

function pct(bps: number): string {
  return `${bps / 100}%`;
}

type PromoTrip = { promoDays?: number; promoTripDays?: number };

/** 0046 rolling promo note for one trip line: full 50% off, or prorated by day. Null when no trip day is in the window. */
function promoNote(trip: PromoTrip): string | null {
  if (trip.promoDays === undefined || trip.promoTripDays === undefined || trip.promoDays <= 0) return null;
  if (trip.promoDays >= trip.promoTripDays) return "50% off (first 30 days)";
  return `prorated: ${trip.promoDays} of ${trip.promoTripDays} days at 50% off`;
}

function categoryLabel(category: string): string {
  return isExpenseCategory(category) ? EXPENSE_CATEGORY_LABELS[category] : category;
}

function signed(cents: number): string {
  return cents < 0 ? `(${formatUsdFromCents(-cents)})` : formatUsdFromCents(cents);
}

/**
 * The monthly statement for one car. Used on the car page (dark) and on the
 * printable page (paper). No guest names: trips show platform, dates, and status only.
 */
export function StatementSheet({
  data,
  variant,
  audience = "admin",
}: {
  data: CarStatementJson;
  variant: "dark" | "paper";
  audience?: "owner" | "admin";
}) {
  const owner = audience === "owner";
  const s = data.statement;
  const paper = variant === "paper";
  const frame = paper
    ? "rounded-none bg-white p-8 text-neutral-900 ring-1 ring-neutral-300 print:ring-0 print:p-0"
    : "rounded-xl bg-navy-mid p-5 text-white ring-1 ring-white/10 sm:p-8";
  const muted = paper ? "text-neutral-600" : "text-white/65";
  const rule = paper ? "border-neutral-300" : "border-white/10";
  const accent = paper ? "text-neutral-900" : "text-gold";
  const monthLabel = formatMonthLabel(s.month);
  const tripRows = s.trips;
  // FE-76: Wheelbase trips from Nov 1, 2026 count by deposit month. When any row does, show how each trip ties
  // out: trip total = paid earlier + paid this month + still to come.
  const byPayment = tripRows.some((trip) => trip.payment);
  const adjustments = s.adjustments ?? [];
  const adjustmentCents = adjustments.reduce((sum, line) => sum + line.cents, 0);
  const extraMileageCents = s.extraMileageCents ?? 0;
  const rentalIncomeCents = s.incomeCents - extraMileageCents - adjustmentCents;
  const promoApplied = Boolean(data.promoApplied);
  const promoWindow = data.promoWindow ?? null;

  return (
    <article className={frame} data-statement-sheet>
      <header className={`flex flex-wrap items-baseline justify-between gap-3 border-b pb-4 ${rule}`}>
        <div>
          <p className={`font-heading text-xs tracking-[0.2em] uppercase ${accent}`}>
            Panamerica owner statement
          </p>
          <h3 className="mt-1 text-2xl font-bold">
            {data.car.year} {data.car.make} {data.car.model}
          </h3>
          <p className={`mt-1 text-sm ${muted}`}>Plate {data.car.licensePlate}</p>
        </div>
        <div className="text-right">
          <p className="text-xl font-bold">{monthLabel}</p>
          <p className={`text-sm ${muted}`}>{s.open ? "Month still open, figures may change" : "Month closed"}</p>
        </div>
      </header>

      {promoApplied && promoWindow ? (
        <div
          className={
            paper
              ? "mt-5 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-950"
              : "mt-5 rounded-lg border border-gold/40 bg-gold/10 px-4 py-3 text-sm text-white"
          }
          data-promo-30-days
        >
          <p className={`font-heading text-xs tracking-[0.16em] uppercase ${paper ? "text-emerald-900" : "text-gold"}`}>
            50% off first 30 days · {promoWindow.startDate} to {promoWindow.lastDate}
          </p>
          <p className={`mt-1 text-xs leading-relaxed ${paper ? "text-emerald-900/90" : "text-white/85"}`}>
            {owner ? "Your" : "This owner's"} one-time promo covers trip days from {promoWindow.startDate} through{" "}
            {promoWindow.lastDate} on every car. Those days are charged 50% off standard rates; a trip that crosses the
            start date or the last day is prorated by day. The Rate column shows each trip&apos;s rate.
          </p>
        </div>
      ) : (
      promoApplied ? (
        <div
          className={
            paper
              ? "mt-5 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-3 text-sm text-emerald-950"
              : "mt-5 rounded-lg border border-gold/40 bg-gold/10 px-4 py-3 text-sm text-white"
          }
          data-promo-first-month
        >
          <p className={`font-heading text-xs tracking-[0.16em] uppercase ${paper ? "text-emerald-900" : "text-gold"}`}>
            First-month promo applied · 50% off management fees
          </p>
          <p className={`mt-1 text-xs leading-relaxed ${paper ? "text-emerald-900/90" : "text-white/85"}`}>
            {owner
              ? `Your one-time first-month owner promo is active for ${monthLabel}. Management fees on every counted trip this month are 50% off standard rates (effective discounted rates are shown in the Rate column below).`
              : `First-month owner promo is active for ${monthLabel}. Management fees across this owner's cars are 50% off standard tiers (10% under 7 days · 7.5% for 7 to 21 days · 5% over 21 days).`}
          </p>
        </div>
      ) : null
      )}

      <section className="mt-6">
        <h4 className={`font-heading text-xs tracking-[0.16em] uppercase ${muted}`}>
          {byPayment ? "Trips this month" : "Trips ending this month"}
        </h4>
        {tripRows.length === 0 ? (
          <p className={`mt-2 text-sm ${muted}`}>No trips.</p>
        ) : byPayment ? (
          <PaymentTable trips={tripRows} owner={owner} promoApplied={promoApplied} promoWindow={promoWindow} muted={muted} rule={rule} />
        ) : (
          <table className="mt-2 w-full text-left text-sm">
            <thead className={muted}>
              <tr>
                <th className="py-1 pr-2 font-normal">Trip</th>
                <th className="py-1 pr-2 font-normal">Days</th>
                <th className="py-1 pr-2 text-right font-normal">Income</th>
                <th className="py-1 pr-2 text-right font-normal">Rate</th>
                <th className="py-1 text-right font-normal">Fee</th>
              </tr>
            </thead>
            <tbody>
              {tripRows.map((trip) => (
                <tr key={trip.id} className={`border-t ${rule}`}>
                  <td className="py-1.5 pr-2 align-top">
                    <span className={owner ? "" : "uppercase"}>
                      {owner ? platformGroup(trip.platform).label : trip.platform}
                    </span>{" "}
                    {trip.startDate}
                    {trip.endDate ? ` – ${trip.endDate}` : ""} · {trip.status}
                    {trip.countsAsIncome ? null : <span className={`block text-xs ${muted}`}>Not counted yet</span>}
                  </td>
                  <td className="py-1.5 pr-2 align-top">{trip.days}</td>
                  <td className="py-1.5 pr-2 text-right align-top">
                    {trip.countsAsIncome ? formatUsdFromCents(trip.incomeCents) : "—"}
                    {trip.countsAsIncome && (trip.extraMileageCents ?? 0) !== 0 ? (
                      <span className={`block text-xs ${muted}`}>
                        Extra mileage {formatUsdFromCents(trip.extraMileageCents ?? 0)}
                      </span>
                    ) : null}
                  </td>
                  <td className="py-1.5 pr-2 text-right align-top">
                    {trip.countsAsIncome ? pct(trip.feeRateBps) : "—"}
                    {trip.countsAsIncome && promoWindow ? (
                      promoNote(trip) ? <span className={`block text-xs ${muted}`}>{promoNote(trip)}</span> : null
                    ) : trip.countsAsIncome && promoApplied ? (
                      <span className={`block text-xs ${muted}`}>50% off ({pct(trip.feeRateBps * 2)} std)</span>
                    ) : null}
                  </td>
                  <td className="py-1.5 text-right align-top">
                    {trip.countsAsIncome ? formatUsdFromCents(trip.feeCents) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="mt-6">
        <h4 className={`font-heading text-xs tracking-[0.16em] uppercase ${muted}`}>Statement</h4>
        <dl className="mt-2 text-sm">
          <Line
            label={
              s.openingBalanceCents < 0
                ? "Opening balance (shortfall carried in)"
                : s.openingBalanceCents > 0
                  ? "Opening balance (surplus carried in)"
                  : "Opening balance"
            }
            value={signed(s.openingBalanceCents)}
            rule={rule}
          />
          <Line label="Rental income" value={formatUsdFromCents(rentalIncomeCents)} rule={rule} />
          {extraMileageCents !== 0 ? (
            <Line
              label="Extra mileage (100% to owner, no management fee)"
              value={formatUsdFromCents(extraMileageCents)}
              rule={rule}
            />
          ) : null}
          {adjustments.map((line) => (
            <Line key={line.kind + line.forMonth} label={line.label} value={signed(line.cents)} rule={rule} />
          ))}
          {s.expenses.map((expense) => (
            <Line
              key={expense.id}
              label={`Expense · ${expense.entryDate} · ${categoryLabel(expense.category)}${expense.note ? ` · ${expense.note}` : ""}`}
              value={signed(-expense.amountCents)}
              rule={rule}
              indent
            />
          ))}
          <Line label="Expenses" value={signed(-s.expenseCents)} rule={rule} />
          <Line
            label={
              promoApplied && promoWindow
                ? "Panamerica management fee (50% first-30-days promo where it applies, on rental income before expenses)"
                : promoApplied
                ? "Panamerica management fee (50% first-month promo, on rental income before expenses)"
                : "Panamerica management fee (on rental income, before expenses)"
            }
            value={signed(-s.managementFeeCents)}
            rule={rule}
          />
          <Line
            label="Car running net"
            value={signed(s.closingBalanceCents)}
            rule={rule}
            strong
            toneClass={paper ? undefined : moneyToneClass(s.closingBalanceCents)}
          />
        </dl>
      </section>

      <footer className={`mt-6 border-t pt-4 text-xs leading-relaxed ${rule} ${muted}`}>
        <p>{data.rules.fee}</p>
        {owner ? null : (
          <p className="mt-1">
            {promoApplied && !promoWindow ? "Promo fee tiers (50% off standard): " : "Fee tiers by trip length: "}
            {promoApplied && promoWindow ? "(trips in the 30-day promo window are 50% off these rates) " : ""}
            {data.feeTiers.map((tier) => `${tier.label} ${pct(tier.bps)}`).join(" · ")}.
          </p>
        )}
        <p className="mt-1">{data.rules.carry}</p>
        <p className="mt-1">{data.rules.attribution}</p>
      </footer>
    </article>
  );
}

const STATUS_LABEL = { open: "Open", settled: "Settled", flagged: "Flagged" } as const;

type SheetTrip = CarStatementJson["statement"]["trips"][number];

function PaymentTable({
  trips,
  owner,
  promoApplied,
  promoWindow,
  muted,
  rule,
}: {
  trips: SheetTrip[];
  owner: boolean;
  promoApplied: boolean;
  promoWindow: { startDate: string; lastDate: string } | null;
  muted: string;
  rule: string;
}) {
  return (
    <div className="mt-2 overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead className={muted}>
          <tr>
            <th className="py-1 pr-2 font-normal">Trip</th>
            <th className="py-1 pr-1.5 text-right font-normal">Trip total</th>
            <th className="py-1 pr-2 text-right font-normal">Paid earlier</th>
            <th className="py-1 pr-2 text-right font-normal">Paid this month</th>
            <th className="py-1 pr-2 text-right font-normal">Still to come</th>
            <th className="py-1 pr-2 font-normal">Status</th>
            <th className="py-1 pr-2 text-right font-normal">Rate</th>
            <th className="py-1 text-right font-normal">Fee</th>
          </tr>
        </thead>
        <tbody>
          {trips.map((trip) => {
            const p = trip.payment;
            const counted = trip.countsAsIncome;
            return (
              <tr key={trip.id + ":" + (trip.statementDate ?? "")} className={`border-t ${rule}`}>
                <td className="py-1.5 pr-2 align-top">
                  <span className={owner ? "" : "uppercase"}>{owner ? platformGroup(trip.platform).label : trip.platform}</span>{" "}
                  {trip.startDate}
                  {trip.endDate ? ` – ${trip.endDate}` : ""} · {trip.status}
                  <span className={`block text-xs ${muted}`}>{trip.days} days</span>
                  {p && p.paidBeforeCutoverCents !== 0 ? (
                    <span className={`block text-xs ${muted}`}>
                      Includes {formatUsdFromCents(p.paidBeforeCutoverCents)} paid before Nov 1, 2026
                    </span>
                  ) : null}
                  {p && p.feeTrueUpCents !== 0 ? (
                    <span className={`block text-xs ${muted}`}>
                      Fee includes a {signed(p.feeTrueUpCents)} true-up at trip end
                    </span>
                  ) : null}
                  {counted ? null : <span className={`block text-xs ${muted}`}>Not counted yet</span>}
                  {counted && !p ? <span className={`block text-xs ${muted}`}>Counts in the month it ends</span> : null}
                </td>
                <td className="py-1.5 pr-2 text-right align-top tabular-nums">
                  {counted ? formatUsdFromCents(p ? p.tripIncomeTotalCents : trip.incomeCents) : "—"}
                </td>
                <td className="py-1.5 pr-2 text-right align-top tabular-nums">
                  {counted ? formatUsdFromCents(p ? p.paidEarlierCents : 0) : "—"}
                </td>
                <td className="py-1.5 pr-2 text-right align-top tabular-nums">
                  {counted ? formatUsdFromCents(trip.incomeCents) : "—"}
                  {counted && (trip.extraMileageCents ?? 0) !== 0 ? (
                    <span className={`block text-xs ${muted}`}>
                      Extra mileage {formatUsdFromCents(trip.extraMileageCents ?? 0)}
                    </span>
                  ) : null}
                </td>
                <td className="py-1.5 pr-2 text-right align-top tabular-nums">
                  {counted ? formatUsdFromCents(p ? p.stillToComeCents : 0) : "—"}
                </td>
                <td className="py-1.5 pr-2 align-top">
                  {p ? STATUS_LABEL[p.reconcile.status] : "—"}
                  {p && !owner && p.reconcile.status !== "settled" ? (
                    <span className={`block text-xs ${muted}`}>{p.reconcile.reason}</span>
                  ) : null}
                </td>
                <td className="py-1.5 pr-2 text-right align-top tabular-nums">
                  {counted ? pct(trip.feeRateBps) : "—"}
                  {counted && promoWindow ? (
                    promoNote(trip) ? <span className={`block text-xs ${muted}`}>{promoNote(trip)}</span> : null
                  ) : counted && promoApplied ? (
                    <span className={`block text-xs ${muted}`}>50% off ({pct(trip.feeRateBps * 2)} std)</span>
                  ) : null}
                  {counted && p && p.previousRateBps ? (
                    <span className={`block text-xs ${muted}`}>was {p.previousRateBps.map(pct).join(", ")}</span>
                  ) : null}
                </td>
                <td className="py-1.5 text-right align-top tabular-nums">{counted ? signed(trip.feeCents) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function Line({
  label,
  value,
  rule,
  strong,
  indent,
  toneClass,
}: {
  label: string;
  value: string;
  rule: string;
  strong?: boolean;
  indent?: boolean;
  toneClass?: string;
}) {
  return (
    <div className={`flex justify-between gap-4 border-t py-1.5 ${rule} ${strong ? "font-bold" : ""} ${indent ? "pl-4 text-xs" : ""}`}>
      <dt className="min-w-0 wrap-anywhere">{label}</dt>
      <dd className={`shrink-0 tabular-nums ${toneClass ?? ""}`}>{value}</dd>
    </div>
  );
}
