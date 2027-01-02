import Link from "next/link";
import { CarInsuranceBadge } from "@/components/portal/car-insurance-badge";

import {
  CalendarLegend,
  DAY_STATE_CLASS,
  DAY_STATE_LABEL,
  ADR_HELP,
  ADR_LABEL,
  EmptyFleet,
  OpenMonthBanner,
  Panel,
  rate,
  shortDay,
  Tile,
} from "@/components/portal/owner-ui";
import { formatMonthLabel } from "@/lib/portal/ledger";
import type { OwnerUtilizationJson } from "@/lib/portal/owner-analytics-json";
import { ownerHref } from "@/lib/portal/owner-app-paths";

/**
 * Owner utilization (mockup 02). The mockup's Service days tile shows idle days. Since FE-156 (Chris un-held
 * car_blocks on Dec 21, 2026) days covered by a car block show as "service" or "blocked" in the heatmap.
 * The current month counts through today; days after today are neutral, or "reserved" when a
 * booking already covers them (Chris 12/6 #8).
 */
function barColor(ratio: number | null): string {
  if (ratio === null) return "bg-white/20";
  if (ratio >= 0.75) return "bg-green";
  if (ratio >= 0.5) return "bg-gold";
  return "bg-royal";
}

export function OwnerUtilizationView({ data }: { data: OwnerUtilizationJson }) {
  if (!data.hasCars) return <EmptyFleet />;
  const k = data.kpis;
  const monthName = formatMonthLabel(data.month);
  const best = k.bestUtilized;
  const cars = new Map(data.vehicles.map((v) => [v.carId, v]));
  const dayCount = data.heatmap[0]?.days.length ?? 0;
  const states = Array.from(new Set(data.heatmap.flatMap((row) => row.days.map((d) => d.state))));
  const legend = ["booked", "available", "service", "blocked", "reserved", "future", "out_of_window"].filter((s) => states.includes(s));
  return (
    <div data-owner-utilization className="mt-6">
      {data.open ? <OpenMonthBanner month={data.month} /> : null}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Tile
          label="Fleet utilization"
          accent="gold"
          value={k.utilization.percentLabel}
          note={`${k.utilization.bookedDays} booked days · ${k.utilization.availableDays} available`}
        />
        <Tile
          label={ADR_LABEL}
          accent="green"
          value={rate(k.adrCents)}
          title={ADR_HELP}
          note="Finished trips · net of fees & tax · in-progress trips excluded"
        />
        <Tile
          label="Best utilized"
          accent="royal"
          value={best ? `${best.model} ${best.licensePlate}` : "—"}
          note={best ? `${best.percentLabel} · ${best.bookedDays} days booked` : "No days in the window yet"}
        />
        <Tile label="Idle days" accent="gold" value={String(k.idleDays)} note={data.open ? "Available, not a rented night, through today" : "Available, not a rented night"} />
      </div>

      <Panel id="by-vehicle" title="Utilization by vehicle" subtitle="Rented nights, rate, and share of the month" className="mt-6">
        <ul className="mt-4 divide-y divide-white/5">
          {data.vehicles.map((v) => (
            <li key={v.carId} data-util-row className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 py-3 md:grid-cols-[12rem_minmax(0,1fr)_4.5rem_6rem_4rem]">
              <div className="min-w-0">
                <Link href={ownerHref("/owner/vehicle/", data.month, v.carId)} className="block truncate text-sm font-semibold text-white hover:text-gold hover:underline">
                  {v.year} {v.make} {v.model}
                </Link>
                <span className="block text-xs text-white/45">{v.licensePlate}</span>
                <span className="mt-1 block">
                  <CarInsuranceBadge insuranceStatus={v.insuranceStatus} insuranceType={v.insuranceType} />
                </span>
              </div>
              <div
                role="meter"
                aria-label={`${v.make} ${v.model} utilization`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={v.ratio === null ? 0 : Math.round(v.ratio * 1000) / 10}
                className="order-last col-span-2 h-2.5 overflow-hidden rounded-full bg-white/10 md:order-none md:col-span-1"
              >
                <div className={`h-full rounded-full ${barColor(v.ratio)}`} style={{ width: `${Math.round((v.ratio ?? 0) * 100)}%` }} />
              </div>
              <span className="text-right text-sm font-semibold text-white tabular-nums">{v.percentLabel}</span>
              <span className="hidden text-right text-sm text-white/70 tabular-nums md:block">
                {v.bookedDays} / {v.availableDays} d
              </span>
              <span className="hidden text-right text-sm text-white/70 tabular-nums md:block">{rate(v.adrCents)}</span>
            </li>
          ))}
        </ul>
      </Panel>

      <Panel
        id="heatmap"
        title={`${monthName} calendar`}
        subtitle="Each cell is one day on one of your vehicles"
        accent="royal"
        className="mt-6"
        aside={<CalendarLegend states={legend} />}
      >
        <div className="mt-4 overflow-x-auto">
          <table data-heatmap className="border-separate border-spacing-1 text-xs">
            <caption className="sr-only">Day-by-day status for each vehicle in {monthName}</caption>
            <thead>
              <tr>
                <th scope="col" className="sr-only">Vehicle</th>
                {Array.from({ length: dayCount }, (_, i) => (
                  <th key={i} scope="col" className="w-6 text-center font-normal text-white/45 tabular-nums">
                    {i + 1}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.heatmap.map((row) => {
                const car = cars.get(row.carId);
                return (
                  <tr key={row.carId}>
                    <th scope="row" className="min-w-[7.5rem] pr-2 text-left font-normal">
                      <span className="block text-white">{car ? `${car.make} ${car.model}` : ""}</span>
                      <span className="block text-[0.65rem] text-white/45">{car?.licensePlate}</span>
                    </th>
                    {row.days.map((day) => (
                      <td key={day.date} className="p-0">
                        <span
                          data-day-state={day.state}
                          title={`${shortDay(day.date)}: ${DAY_STATE_LABEL[day.state] ?? day.state}`}
                          aria-label={`${shortDay(day.date)}: ${DAY_STATE_LABEL[day.state] ?? day.state}`}
                          className={`block h-6 w-6 rounded ${DAY_STATE_CLASS[day.state] ?? ""}`}
                        />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
