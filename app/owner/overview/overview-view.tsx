import Link from "next/link";

import {
  ADR_HELP,
  ADR_LABEL,
  DeltaLine,
  EmptyFleet,
  moneyDeltaText,
  OpenMonthBanner,
  PayoutBadge,
  shortMonth,
  longDay,
  Tile,
} from "@/components/portal/owner-ui";
import { CarInsuranceBadge } from "@/components/portal/car-insurance-badge";
import type { OwnerOverviewJson } from "@/lib/portal/owner-analytics-json";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { ownerHref } from "@/lib/portal/owner-app-paths";
import { formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";
import { CHART, chartGeometry } from "@/lib/portal/owner-overview-chart";
import { netAfterCostsCents } from "@/lib/portal/owner-costs";
import type { OwnerYourCostsJson } from "@/lib/portal/owner-costs-store";

function adrText(cents: number | null): string {
  return cents === null ? "—" : formatUsdFromCents(cents);
}

/**
 * Owner overview body (mockup 01-dashboard), presentational only so it renders in tests from a
 * fixture. Chris's 12/6 UI decisions: Fleet management is its own tile with no tier %, payout
 * status reads Paid or Pending with no method, no guest names, open months say "through today".
 */
function Chart({ data }: { data: OwnerOverviewJson }) {
  const points = data.series.map((p) => ({
    month: p.month,
    revenueCents: p.revenueCents,
    costsCents: p.expensesInclFeeCents,
    ownerNetCents: p.ownerNetCents,
  }));
  const geometry = chartGeometry(points);
  const line = geometry.groups.map((g) => `${g.net.x},${g.net.y}`).join(" ");
  return (
    <figure className="min-w-0 rounded-lg bg-navy-mid p-4 ring-1 ring-white/10">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-heading text-sm tracking-[0.16em] text-white uppercase">Revenue vs costs</span>
        <span className="flex flex-wrap gap-3 text-xs text-white/60">
          <span><span aria-hidden className="mr-1 inline-block size-2.5 rounded-sm bg-royal" />Revenue</span>
          <span><span aria-hidden className="mr-1 inline-block size-2.5 rounded-sm bg-red" />Expenses &amp; fleet mgmt</span>
          <span><span aria-hidden className="mr-1 inline-block h-0.5 w-3 bg-gold align-middle" />Owner share</span>
        </span>
      </figcaption>
      {points.length === 0 ? (
        <p className="mt-6 text-sm text-white/60">No months with activity yet.</p>
      ) : (
        <>
          <svg
            viewBox={`0 0 ${CHART.width} ${CHART.height}`}
            className="mt-3 h-auto w-full"
            role="img"
            aria-labelledby="overview-chart-title"
          >
            <title id="overview-chart-title">{`Revenue, expenses including fleet management, and owner share for the last ${points.length} month${points.length === 1 ? "" : "s"}`}</title>
            {geometry.ticks.map((tick) => (
              <g key={tick.value}>
                <line x1={CHART.left} x2={CHART.width - CHART.right} y1={tick.y} y2={tick.y} stroke="rgba(255,255,255,0.08)" />
                <text x={CHART.left - 6} y={tick.y + 4} textAnchor="end" fontSize="11" fill="rgba(255,255,255,0.5)">
                  {tick.label}
                </text>
              </g>
            ))}
            {geometry.groups.map((g) => (
              <g key={g.month}>
                <rect x={g.revenue.x} y={g.revenue.y} width={g.revenue.width} height={g.revenue.height} rx="2" fill="#2f5bff" />
                <rect x={g.costs.x} y={g.costs.y} width={g.costs.width} height={g.costs.height} rx="2" fill="#e11d2e" />
                <text x={g.labelX} y={CHART.height - 10} textAnchor="middle" fontSize="11" fill="rgba(255,255,255,0.6)">
                  {shortMonth(g.month)}
                </text>
              </g>
            ))}
            {geometry.groups.length > 1 ? <polyline points={line} fill="none" stroke="#e3b341" strokeWidth="2.5" /> : null}
            {geometry.groups.map((g) => (
              <circle key={g.month} cx={g.net.x} cy={g.net.y} r="4" fill="#e3b341" />
            ))}
          </svg>
          <table className="sr-only">
            <caption>Monthly revenue, costs and owner share</caption>
            <thead>
              <tr>
                <th scope="col">Month</th>
                <th scope="col">Revenue</th>
                <th scope="col">Expenses and fleet management</th>
                <th scope="col">Owner share</th>
              </tr>
            </thead>
            <tbody>
              {data.series.map((p) => (
                <tr key={p.month}>
                  <th scope="row">{formatMonthLabel(p.month)}{p.open ? " (through today)" : ""}</th>
                  <td>{formatUsdFromCents(p.revenueCents)}</td>
                  <td>{formatUsdFromCents(p.expensesInclFeeCents)}</td>
                  <td>{formatUsdFromCents(p.ownerNetCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </figure>
  );
}

function SnapshotRow({ label, value, strong, toneClass }: { label: string; value: string; strong?: boolean; toneClass?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-white/5 py-2 last:border-0">
      <dt className="text-sm text-white/60">{label}</dt>
      <dd className={`text-sm tabular-nums ${strong ? "font-bold" : ""} ${toneClass ?? (strong ? "text-white" : "text-white/85")}`}>{value}</dd>
    </div>
  );
}

function Snapshot({ data }: { data: OwnerOverviewJson }) {
  const s = data.snapshot;
  return (
    <section aria-labelledby="snapshot-title" className="min-w-0 rounded-lg bg-navy-mid p-4 ring-1 ring-white/10">
      <h2 id="snapshot-title" className="font-heading text-sm tracking-[0.16em] text-white uppercase">
        {formatMonthLabel(data.month)} snapshot
      </h2>
      <dl className="mt-3">
        <SnapshotRow label="Gross revenue" value={formatUsdFromCents(s.grossCents)} />
        <SnapshotRow label="Expenses" value={formatUsdFromCents(s.loggedExpenseCents)} />
        <SnapshotRow label="Fleet management" value={formatUsdFromCents(s.feeCents)} />
        <SnapshotRow label={s.ownerNetCents < 0 ? "Owner share (shortfall)" : "Owner share"} value={formatUsdFromCents(s.ownerNetCents)} strong toneClass={moneyToneClass(s.ownerNetCents)} />
        <SnapshotRow label="Paid this month" value={formatUsdFromCents(s.payout.paidCents)} />
        <SnapshotRow label="Payout date" value={longDay(s.payout.lastPaidDate)} />
        <div className="flex items-baseline justify-between gap-3 border-b border-white/5 py-2">
          <dt className="text-sm text-white/60">Payout status</dt>
          <dd>
            <PayoutBadge status={s.payout.status} />
          </dd>
        </div>
        {s.payout.amountDueCents > 0 ? (
          <SnapshotRow label="Still due" value={formatUsdFromCents(s.payout.amountDueCents)} />
        ) : null}
        <SnapshotRow label={ADR_LABEL} value={adrText(s.adrCents)} />
      </dl>
    </section>
  );
}

function Vehicles({ data }: { data: OwnerOverviewJson }) {
  return (
    <section aria-labelledby="vehicles-title" className="mt-6 min-w-0 rounded-lg bg-navy-mid p-4 ring-1 ring-white/10">
      <h2 id="vehicles-title" className="font-heading text-sm tracking-[0.16em] text-white uppercase">
        Your vehicles
      </h2>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[44rem] text-left text-sm">
          <thead className="text-xs text-white/50">
            <tr>
              <th scope="col" className="py-2 pr-3 font-normal">Vehicle</th>
              <th scope="col" className="px-3 py-2 text-right font-normal">Trips</th>
              <th scope="col" className="px-3 py-2 text-right font-normal">Days booked</th>
              <th scope="col" className="px-3 py-2 text-right font-normal">Utilization</th>
              <th scope="col" title={ADR_HELP} className="px-3 py-2 text-right font-normal">{ADR_LABEL}</th>
              <th scope="col" className="px-3 py-2 text-right font-normal">Revenue</th>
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
                <td className="px-3 py-2.5 text-right">{v.bookedDays} / {v.availableDays}</td>
                <td className="px-3 py-2.5 text-right">{v.utilizationPercentLabel}</td>
                <td className="px-3 py-2.5 text-right">{adrText(v.adrCents)}</td>
                <td className="px-3 py-2.5 text-right">{formatUsdFromCents(v.revenueCents)}</td>
                <td className={`py-2.5 pl-3 text-right font-semibold ${moneyToneClass(v.ownerNetCents)}`}>
                  {formatUsdFromCents(v.ownerNetCents)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/**
 * "Your costs" and "Net after your costs" (FE-112): the owner's own My costs for the month, summed across their
 * cars, and Net to owner minus them. Their own numbers only: Net to owner and the Expenses tile above are never
 * changed. Like the other tiles it shows $0.00 when there are no costs; it is absent only while loading or
 * before the My costs migration exists (yourCosts null).
 */
function YourCosts({ data, yourCosts }: { data: OwnerOverviewJson; yourCosts: OwnerYourCostsJson }) {
  const costs = yourCosts.totalCents;
  const net = netAfterCostsCents(data.kpis.ownerNetCents, costs);
  return (
    <div data-your-costs className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <Tile label="Your costs" accent="royal" value={formatUsdFromCents(costs)} note="From My costs on your vehicles. Only you see this." />
      <Tile
        label="Net after your costs"
        accent="green"
        value={formatUsdFromCents(net)}
        valueClassName={moneyToneClass(net)}
        note="Net to owner minus your costs."
      />
    </div>
  );
}

export function OwnerOverviewView({ data, yourCosts = null }: { data: OwnerOverviewJson; yourCosts?: OwnerYourCostsJson | null }) {
  if (!data.hasCars) {
    return <EmptyFleet />;
  }
  const k = data.kpis;
  const p = data.previous;
  const prevMonth = p?.month ?? null;
  const util = p?.utilizationPointsDelta ?? null;
  return (
    <div data-owner-overview className="mt-6">
      {data.open ? <OpenMonthBanner month={data.month} /> : null}
      {k.ownerNetCents < 0 ? (
        <p data-shortfall className="mb-4 rounded-md bg-red/15 px-3 py-2 text-sm text-white/85 ring-1 ring-red/40">
          Costs are above revenue for {formatMonthLabel(data.month)}: a shortfall of {formatUsdFromCents(-k.ownerNetCents)}.
        </p>
      ) : null}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Tile label="Revenue" accent="gold" value={formatUsdFromCents(k.revenueCents)}>
          <DeltaLine text={moneyDeltaText(p?.revenueDelta ?? null)} direction={p?.revenueDelta?.cents ?? 0} tone="up-good" previousMonth={prevMonth} />
        </Tile>
        <Tile label="Expenses" accent="royal" value={formatUsdFromCents(k.loggedExpenseCents)}>
          <DeltaLine text={moneyDeltaText(p?.loggedExpenseDelta ?? null)} direction={p?.loggedExpenseDelta?.cents ?? 0} tone="up-bad" previousMonth={prevMonth} />
        </Tile>
        <Tile label="Fleet management" accent="royal" value={formatUsdFromCents(k.feeCents)}>
          <DeltaLine text={moneyDeltaText(p?.feeDelta ?? null)} direction={p?.feeDelta?.cents ?? 0} tone="up-bad" previousMonth={prevMonth} />
        </Tile>
        <Tile label="Net to owner" accent="green" value={formatUsdFromCents(k.ownerNetCents)} valueClassName={moneyToneClass(k.ownerNetCents)}>
          <DeltaLine text={moneyDeltaText(p?.ownerNetDelta ?? null)} direction={p?.ownerNetDelta?.cents ?? 0} tone="up-good" previousMonth={prevMonth} />
        </Tile>
        <Tile label="Utilization" accent="gold" value={k.utilization.percentLabel} note={`${k.utilization.bookedDays} of ${k.utilization.availableDays} days`}>
          <DeltaLine
            text={util === null ? null : `${util > 0 ? "+" : ""}${util.toFixed(1)} pts`}
            direction={util ?? 0}
            tone="up-good"
            previousMonth={prevMonth}
          />
        </Tile>
        <Tile label="Trips" accent="red" value={String(k.trips)}>
          <DeltaLine
            text={p ? `${p.tripsDelta > 0 ? "+" : ""}${p.tripsDelta}` : null}
            direction={p?.tripsDelta ?? 0}
            tone="up-good"
            previousMonth={prevMonth}
          />
        </Tile>
      </div>
      {yourCosts ? <YourCosts data={data} yourCosts={yourCosts} /> : null}
      <div className="mt-6 grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Chart data={data} />
        <Snapshot data={data} />
      </div>
      <Vehicles data={data} />
    </div>
  );
}
