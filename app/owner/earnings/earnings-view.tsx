import Link from "next/link";
import { CarInsuranceBadge } from "@/components/portal/car-insurance-badge";
import type { ReactNode } from "react";

import {
  ADR_HELP,
  DeltaLine,
  Donut,
  EmptyFleet,
  longDay,
  money,
  moneyDeltaText,
  OpenMonthBanner,
  Panel,
  PayoutBadge,
  percentText,
  rate,
  SERIES_COLORS,
  Tile,
} from "@/components/portal/owner-ui";
import { formatMonthLabel } from "@/lib/portal/ledger";
import type { OwnerEarningsJson } from "@/lib/portal/owner-analytics-json";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { ownerHref } from "@/lib/portal/owner-app-paths";

/**
 * Owner earnings (mockup 04). Chris 12/6: Fleet management is its own line and tile with no tier
 * %, payout status reads Paid or Pending with no method or reference, Wheelbase is "Direct" and
 * manual income "Other", pending platform deposits are not shown.
 */
const MIX_COLORS: Record<string, string> = { turo: SERIES_COLORS[1], direct: SERIES_COLORS[0], other: SERIES_COLORS[3] };

function StatementLine({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-white/5 py-2.5">
      <dt className={`text-sm ${strong ? "text-white" : "text-white/65"}`}>{label}</dt>
      <dd className={`text-sm tabular-nums ${strong ? "font-bold text-white" : "text-white/90"}`}>{value}</dd>
    </div>
  );
}

function Box({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 rounded-md bg-white/[0.03] p-3 ring-1 ring-white/10">
      <p className="font-heading text-[0.65rem] tracking-[0.18em] text-white/50 uppercase">{label}</p>
      <div className="mt-2 text-sm font-semibold text-white">{children}</div>
    </div>
  );
}

export function OwnerEarningsView({ data }: { data: OwnerEarningsJson }) {
  if (!data.hasCars) return <EmptyFleet />;
  const k = data.kpis;
  const s = data.statement;
  const p = data.previous;
  const prevMonth = p?.month ?? null;
  const monthName = formatMonthLabel(data.month);
  const net = s.ownerNetCents;
  return (
    <div data-owner-earnings className="mt-6">
      {data.open ? <OpenMonthBanner month={data.month} /> : null}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Tile label="Gross revenue" accent="gold" value={money(k.revenueCents)}>
          <DeltaLine text={moneyDeltaText(p?.revenueDelta ?? null)} direction={p?.revenueDelta?.cents ?? 0} tone="up-good" previousMonth={prevMonth} />
        </Tile>
        <Tile label="Expenses" accent="royal" value={money(s.loggedExpenseCents)} note="Applied to this statement" />
        <Tile label="Fleet management" accent="royal" value={money(s.feeCents)} note="Statement line" />
        <Tile label="Owner share" accent="green" value={money(net)} valueClassName={moneyToneClass(net)}>
          <DeltaLine text={moneyDeltaText(p?.ownerNetDelta ?? null)} direction={p?.ownerNetDelta?.cents ?? 0} tone="up-good" previousMonth={prevMonth} />
        </Tile>
        <Tile
          label="Per booked day"
          accent="gold"
          value={money(k.ownerNetPerBookedDayCents)}
          note={`Owner share / ${data.totals.bookedDays} booked day${data.totals.bookedDays === 1 ? "" : "s"}`}
        />
        <Tile label="Direct bookings" accent="red" value={percentText(k.directPercent)} note={`${money(k.directIncomeCents)} of ${monthName} revenue`} />
      </div>

      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <Panel id="payout" title="Payout statement" subtitle={`${monthName}${data.open ? " · through today" : ""}`} aside={<PayoutBadge status={s.payout.status} />}>
          <dl className="mt-4">
            <StatementLine label="Gross trip earnings" value={money(s.grossCents)} />
            {(s.extraMileageCents ?? 0) !== 0 ? (
              <StatementLine
                label="Extra mileage (100% to owner, no management fee)"
                value={money(s.extraMileageCents ?? 0)}
              />
            ) : null}
            <StatementLine label="Less expenses" value={`(${money(s.loggedExpenseCents)})`} />
            <StatementLine label="Less fleet management" value={`(${money(s.feeCents)})`} />
            <div className="flex items-baseline justify-between gap-3 py-3">
              <dt className="text-sm text-white/80">{net < 0 ? "Owner share (shortfall)" : "Owner share"}</dt>
              <dd className={`font-heading text-3xl font-bold tabular-nums ${moneyToneClass(net)}`}>{money(net)}</dd>
            </div>
          </dl>
          <div className="mt-2 grid gap-3 sm:grid-cols-3">
            <Box label="Payout date">{longDay(s.payout.lastPaidDate)}</Box>
            <Box label="Paid this month">{money(s.payout.paidCents)}</Box>
            <Box label="Still due">{money(Math.max(0, s.payout.amountDueCents))}</Box>
          </div>
        </Panel>

        <Panel id="mix" title="Platform mix" subtitle={`Where ${monthName} revenue was booked`} accent="royal">
          <div className="mt-4 flex flex-col items-center gap-6 sm:flex-row">
            <Donut
              title={`Platform mix: ${data.platformMix.map((m) => `${m.label} ${money(m.incomeCents)}`).join(", ")}`}
              centerValue={rate(k.revenueCents)}
              centerLabel="Gross revenue"
              segments={data.platformMix.map((m) => ({ label: m.label, cents: m.incomeCents, color: MIX_COLORS[m.key] ?? SERIES_COLORS[7] }))}
            />
            <table className="w-full text-sm">
              <caption className="sr-only">Revenue by platform</caption>
              <tbody>
                {data.platformMix.map((m) => (
                  <tr key={m.key} data-mix-row={m.key}>
                    <th scope="row" className="py-1.5 text-left font-normal text-white/80">
                      <span aria-hidden className="mr-2 inline-block size-2.5 rounded-full" style={{ background: MIX_COLORS[m.key] }} />
                      {m.label}
                    </th>
                    <td className="py-1.5 text-right font-semibold text-white tabular-nums">{money(m.incomeCents)}</td>
                    <td className="w-14 py-1.5 text-right text-white/60 tabular-nums">{percentText(m.percent)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>

      <Panel id="by-vehicle" title="Revenue and owner share by vehicle" subtitle="Net after expenses and fleet management on each car" accent="green" className="mt-6">
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[46rem] text-left text-sm">
            <thead className="text-xs text-white/50">
              <tr>
                <th scope="col" className="py-2 pr-3 font-normal">Vehicle</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Trips</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Days</th>
                <th scope="col" title={ADR_HELP} className="px-3 py-2 text-right font-normal">ADR</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Revenue</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Expenses</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Fleet mgmt</th>
                <th scope="col" className="py-2 pl-3 text-right font-normal">Owner share</th>
              </tr>
            </thead>
            <tbody>
              {data.vehicles.map((v) => (
                <tr key={v.carId} data-vehicle-row className="border-t border-white/5 text-white/85 tabular-nums">
                  <th scope="row" className="py-2.5 pr-3 text-left font-normal">
                    <Link href={ownerHref("/owner/vehicle/", data.month, v.carId)} className="block font-semibold text-white hover:text-gold hover:underline">
                      {v.year} {v.make} {v.model}
                    </Link>
                    <span className="block text-xs text-white/45">{v.licensePlate}</span>
                    <span className="mt-1 block">
                      <CarInsuranceBadge insuranceStatus={v.insuranceStatus} insuranceType={v.insuranceType} />
                    </span>
                  </th>
                  <td className="px-3 py-2.5 text-right">{v.trips}</td>
                  <td className="px-3 py-2.5 text-right">{v.bookedDays}</td>
                  <td className="px-3 py-2.5 text-right">{rate(v.adrCents)}</td>
                  <td className="px-3 py-2.5 text-right">{money(v.revenueCents)}</td>
                  <td className="px-3 py-2.5 text-right text-white/70">{money(v.loggedExpenseCents)}</td>
                  <td className="px-3 py-2.5 text-right text-white/70">{money(v.feeCents)}</td>
                  <td className={`py-2.5 pl-3 text-right font-semibold ${moneyToneClass(v.ownerNetCents)}`}>{money(v.ownerNetCents)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr data-total-row className="border-t border-white/15 font-semibold text-white tabular-nums">
                <th scope="row" className="py-3 pr-3 text-left">Total</th>
                <td className="px-3 py-3 text-right">{data.totals.trips}</td>
                <td className="px-3 py-3 text-right">{data.totals.bookedDays}</td>
                <td className="px-3 py-3 text-right">{rate(data.totals.adrCents)}</td>
                <td className="px-3 py-3 text-right">{money(data.totals.revenueCents)}</td>
                <td className="px-3 py-3 text-right">{money(data.totals.loggedExpenseCents)}</td>
                <td className="px-3 py-3 text-right">{money(data.totals.feeCents)}</td>
                <td className={`py-3 pl-3 text-right ${moneyToneClass(data.totals.ownerNetCents)}`}>{money(data.totals.ownerNetCents)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </Panel>
    </div>
  );
}
