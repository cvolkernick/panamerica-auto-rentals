import {
  ADR_HELP,
  ADR_LABEL,
  CalendarLegend,
  dateRange,
  EmptyFleet,
  ExpenseTable,
  money,
  moneyDeltaText,
  MonthCalendar,
  OpenMonthBanner,
  Panel,
  rate,
  shortMonth,
  Tile,
  vehicleName,
} from "@/components/portal/owner-ui";
import { formatMonthLabel } from "@/lib/portal/ledger";
import type { OwnerOverviewJson, OwnerVehicleDetailJson } from "@/lib/portal/owner-analytics-json";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { ownerHref } from "@/lib/portal/owner-app-paths";

import { CarInsuranceBadge } from "@/components/portal/car-insurance-badge";
import { LiveVehicleCard } from "@/components/portal/live-vehicle-card";
import { MyCosts } from "@/components/portal/my-costs";

import { OwnerMaintenanceView } from "@/components/portal/owner-maintenance-view";

import { MakeMeSell } from "./make-me-sell";

/**
 * Vehicle detail (mockup 05). No guest names (Chris 12/6 #4): trips show dates, length, platform,
 * reservation id, revenue and status. Upcoming reservations show dates and platform only.
 * Calendar starts Sunday with no service days in v1.
 */
const STATUS_LABEL: Record<string, string> = {
  completed: "Completed",
  in_progress: "In progress",
  cancelled: "Cancelled",
  other: "Other",
};

const PLATFORM_CLASS: Record<string, string> = {
  Turo: "bg-royal/20 text-[#9db2ff]",
  Direct: "bg-gold/15 text-gold",
  Other: "bg-white/10 text-white/70",
};

function PlatformBadge({ label }: { label: string }) {
  return <span className={`rounded px-2 py-0.5 text-xs ${PLATFORM_CLASS[label] ?? PLATFORM_CLASS.Other}`}>{label}</span>;
}

function StatementLine({ label, value, sub }: { label: string; value: string; sub?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-white/5 py-2.5">
      <dt className={`text-sm ${sub ? "pl-3 text-white/55" : "text-white/70"}`}>{label}</dt>
      <dd className={`text-sm tabular-nums ${sub ? "text-white/70" : "font-semibold text-white"}`}>{value}</dd>
    </div>
  );
}

export function VehiclePicker({ data }: { data: OwnerOverviewJson }) {
  if (!data.hasCars) return <EmptyFleet />;
  return (
    <div data-vehicle-picker className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {data.vehicles.map((v) => (
        <a
          key={v.carId}
          href={ownerHref("/owner/vehicle/", data.month, v.carId)}
          className="rounded-lg bg-navy-mid p-5 ring-1 ring-white/10 hover:ring-gold/60"
        >
          <p className="font-heading text-xs tracking-[0.24em] text-gold uppercase">{v.year}</p>
          <p className="mt-1 text-xl font-bold text-white">
            {v.make} {v.model}
          </p>
          <p className="text-xs text-white/50">{v.licensePlate}</p>
          <p className="mt-2">
            <CarInsuranceBadge insuranceStatus={v.insuranceStatus} insuranceType={v.insuranceType} />
          </p>
          <dl className="mt-4 grid grid-cols-3 gap-2 text-xs">
            <div>
              <dt className="text-white/45">Utilization</dt>
              <dd className="mt-0.5 font-semibold text-white">{v.utilizationPercentLabel}</dd>
            </div>
            <div>
              <dt className="text-white/45">Revenue</dt>
              <dd className="mt-0.5 font-semibold text-white">{rate(v.revenueCents)}</dd>
            </div>
            <div>
              <dt className="text-white/45">Owner share</dt>
              <dd className={`mt-0.5 font-semibold ${moneyToneClass(v.ownerNetCents)}`}>{rate(v.ownerNetCents)}</dd>
            </div>
          </dl>
        </a>
      ))}
    </div>
  );
}

export function VehicleNotFound() {
  return (
    <div data-vehicle-not-found className="rounded-lg bg-navy-mid p-6 text-white/70 ring-1 ring-white/10">
      That vehicle isn&apos;t on your account.{" "}
      <a href="/owner/vehicle/" className="text-gold hover:underline">
        See your vehicles
      </a>
      .
    </div>
  );
}

export function OwnerVehicleView({ data }: { data: OwnerVehicleDetailJson }) {
  const k = data.kpis;
  const s = data.statement;
  const monthName = formatMonthLabel(data.month);
  const topMix = [...data.platformMix].sort((a, b) => b.incomeCents - a.incomeCents)[0];
  const secondMix = [...data.platformMix].sort((a, b) => b.incomeCents - a.incomeCents)[1];
  const rankNote = k.rank ? (k.rank.position === 1 ? "Highest of your fleet" : `#${k.rank.position} of ${k.rank.of} in your fleet`) : undefined;
  const states = Array.from(new Set(data.calendar.days.map((d) => d.state)));
  const legend = ["booked", "available", "service", "blocked", "reserved", "future", "out_of_window"].filter((st) => states.includes(st));
  const revenueDelta = moneyDeltaText(k.revenueDelta);
  return (
    <div data-owner-vehicle className="mt-6">
      {data.open ? <OpenMonthBanner month={data.month} /> : null}
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">Your vehicle</p>
          <h2 className="mt-1 font-heading text-3xl font-bold tracking-[0.04em] text-white uppercase">{vehicleName(data.car)}</h2>
          <p className="mt-1 text-sm text-white/60">
            Plate {data.car.licensePlate}
            {data.car.color ? ` · ${data.car.color}` : ""}
          </p>
          <p className="mt-2">
            <CarInsuranceBadge insuranceStatus={data.car.insuranceStatus} insuranceType={data.car.insuranceType} />
          </p>
        </div>
        <CalendarLegend states={legend} />
      </div>

      <div className="mt-5 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <Tile label="Revenue" accent="gold" value={money(k.revenueCents)} note={`${k.trips} trip${k.trips === 1 ? "" : "s"}${revenueDelta ? ` · ${revenueDelta} vs ${shortMonth(previousOf(data.month))}` : ""}`} />
        <Tile label="Expenses" accent="royal" value={money(k.loggedExpenseCents)} note="Logged on this car" />
        <Tile label="Fleet management" accent="royal" value={money(k.feeCents)} note="Statement line" />
        <Tile label="Owner share" accent="green" value={money(k.ownerNetCents)} valueClassName={moneyToneClass(k.ownerNetCents)} note={rankNote} />
        <Tile label="Utilization" accent="gold" value={k.utilization.percentLabel} note={`${k.utilization.bookedDays} of ${k.utilization.availableDays} days`} />
        <Tile label={ADR_LABEL} accent="gold" value={rate(k.adrCents)} title={ADR_HELP} note="Per rental day · in-progress trips excluded" />
        <Tile
          label="Platform mix"
          accent="red"
          value={topMix && topMix.incomeCents > 0 ? `${topMix.label} ${Math.round(topMix.percent ?? 0)}%` : "—"}
          note={secondMix && secondMix.incomeCents > 0 ? `${secondMix.label} ${Math.round(secondMix.percent ?? 0)}%` : undefined}
        />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
        <Panel id="calendar" title={`${monthName} calendar`} subtitle={data.open ? "Booked days through today, reservations ahead" : "Booked and available days"}>
          <MonthCalendar days={data.calendar.days} leadingPad={data.calendar.leadingPad} label={`${monthName} calendar for ${vehicleName(data.car)}`} />
        </Panel>
        <Panel
          id="statement"
          title={`${monthName} statement`}
          subtitle="This vehicle only"
          accent="green"
          aside={
            <span className="flex flex-wrap gap-3">
              <a href={`/owner/statement/?car=${data.car.carId}&month=${data.month}`} className="text-xs text-gold hover:underline">
                Printable statement
              </a>
              <a href={`/api/portal/cars/${data.car.carId}/archive?format=csv`} download data-owner-archive-link className="text-xs text-gold hover:underline">
                Download records (CSV)
              </a>
            </span>
          }
        >
          <dl className="mt-4">
            <StatementLine label="Gross trip earnings" value={money(s.grossCents)} />
            {s.grossByPlatform.map((g) => (
              <StatementLine key={g.key} label={g.label} value={money(g.incomeCents)} sub />
            ))}
            {(s.extraMileageCents ?? 0) !== 0 ? (
              <StatementLine
                label="Extra mileage (100% to owner, no management fee)"
                value={money(s.extraMileageCents ?? 0)}
              />
            ) : null}
            <StatementLine label="Expenses" value={`(${money(s.loggedExpenseCents)})`} />
            <StatementLine label="Fleet management" value={`(${money(s.feeCents)})`} />
            <div className="flex items-baseline justify-between gap-3 pt-4">
              <dt className="text-sm text-white/80">{s.ownerNetCents < 0 ? "Owner share (shortfall)" : "Owner share"}</dt>
              <dd className={`font-heading text-3xl font-bold tabular-nums ${moneyToneClass(s.ownerNetCents)}`}>{money(s.ownerNetCents)}</dd>
            </div>
          </dl>
        </Panel>
      </div>

      <LiveVehicleCard carId={data.car.carId} mode="owner" />

      <MyCosts carId={data.car.carId} month={data.month} ownerShareCents={s.ownerNetCents} />

      <OwnerMaintenanceView carId={data.car.carId} />

      <MakeMeSell car={data.car} />

      <Panel id="trips" title="Trips this month" subtitle={`${data.trips.length} trip${data.trips.length === 1 ? "" : "s"} counted on the ${monthName} statement`} accent="royal" className="mt-6">
        {data.trips.length === 0 ? (
          <p className="mt-4 text-sm text-white/60">No trips this month.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[38rem] text-left text-sm">
              <thead className="text-xs text-white/50">
                <tr>
                  <th scope="col" className="py-2 pr-3 font-normal">Dates</th>
                  <th scope="col" className="px-3 py-2 font-normal">Length</th>
                  <th scope="col" className="px-3 py-2 font-normal">Platform</th>
                  <th scope="col" className="px-3 py-2 font-normal">Reservation</th>
                  <th scope="col" className="px-3 py-2 text-right font-normal">Revenue</th>
                  <th scope="col" className="py-2 pl-3 font-normal">Status</th>
                </tr>
              </thead>
              <tbody>
                {data.trips.map((t, i) => (
                  <tr key={`${t.reservationId}-${i}`} data-trip-row className="border-t border-white/5 text-white/85">
                    <td className="py-2.5 pr-3 whitespace-nowrap">{dateRange(t.startDate, t.endDate)}</td>
                    <td className="px-3 py-2.5 text-white/70">
                      {t.days} day{t.days === 1 ? "" : "s"}
                    </td>
                    <td className="px-3 py-2.5">
                      <PlatformBadge label={t.platform} />
                    </td>
                    <td className="px-3 py-2.5 text-white/70">{t.reservationId}</td>
                    <td className="px-3 py-2.5 text-right tabular-nums">
                      {money(t.revenueCents)}
                      {(t.extraMileageCents ?? 0) !== 0 ? (
                        <span className="mt-0.5 block text-xs text-white/50">
                          Extra mileage {money(t.extraMileageCents ?? 0)}
                        </span>
                      ) : null}
                    </td>
                    <td className="py-2.5 pl-3">
                      <span className="rounded bg-white/10 px-2 py-0.5 text-xs text-white/75">{STATUS_LABEL[t.status] ?? t.status}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      {data.upcoming.length > 0 ? (
        <Panel id="upcoming" title="Upcoming reservations" subtitle="Booked ahead · not income until the trip finishes" accent="gold" className="mt-6">
          <ul className="mt-4 divide-y divide-white/5">
            {data.upcoming.map((u, i) => (
              <li key={`${u.reservationId}-${i}`} data-upcoming-row className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm">
                <span className="text-white">{dateRange(u.startDate, u.endDate)}</span>
                <span className="flex items-center gap-3 text-white/60">
                  <PlatformBadge label={u.platform} />
                  {u.reservationId}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel id="car-expenses" title="Expenses this month" subtitle={`Costs on ${data.car.licensePlate} · receipts ${data.expenses.receiptsOnFile} of ${data.expenses.receiptsOf}`} accent="red" className="mt-6">
        <ExpenseTable rows={data.expenses.items} showVehicle={false} />
      </Panel>
    </div>
  );
}

function previousOf(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}
