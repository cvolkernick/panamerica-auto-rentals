"use client";

import { useEffect, useState } from "react";

import { CarBlocksAdmin } from "@/components/portal/car-blocks-admin";

import { portalRequest } from "@/components/portal/api";
import { PortalField, PortalNotice, portalInputClass } from "@/components/portal/ui";
import { Input } from "@/components/ui/input";
import { formatMonthLabel } from "@/lib/portal/ledger";
import type { AdminUtilizationJson } from "@/lib/portal/admin-utilization";
import type { CalendarDayState } from "@/lib/portal/utilization";

const controlClass = `${portalInputClass} w-full min-w-0 [color-scheme:dark]`;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const WEEKDAYS = [
  ["Sun", "Sunday"],
  ["Mon", "Monday"],
  ["Tue", "Tuesday"],
  ["Wed", "Wednesday"],
  ["Thu", "Thursday"],
  ["Fri", "Friday"],
  ["Sat", "Saturday"],
] as const;

/** Each state reads by shape and text as well as color: booked is solid gold, reserved is dashed, service is red with a mark. */
const DAY_STATES: Record<
  Exclude<CalendarDayState, "out_of_window">,
  { label: string; cell: string; swatch: string }
> = {
  booked: {
    label: "Booked",
    cell: "bg-gold/25 font-semibold text-gold",
    swatch: "bg-gold/70",
  },
  available: {
    label: "Available",
    cell: "bg-white/[0.06] text-white/75",
    swatch: "bg-white/20",
  },
  service: {
    label: "Service",
    cell: "bg-red/20 font-semibold text-[#ff8a94]",
    swatch: "bg-red",
  },
  blocked: {
    label: "Blocked",
    cell: "bg-[#f5a524]/20 font-semibold text-[#f5c26b] [background-image:repeating-linear-gradient(135deg,transparent_0_5px,rgba(245,165,36,0.25)_5px_8px)]",
    swatch: "bg-[#f5a524]/70",
  },
  reserved: {
    label: "Reserved",
    cell: "border border-dashed border-gold/70 bg-transparent font-semibold text-gold",
    swatch: "border border-dashed border-gold/80",
  },
  future: {
    label: "Not yet",
    cell: "bg-transparent text-white/35",
    swatch: "bg-transparent ring-1 ring-white/20",
  },
};

function dayNumber(date: string): number {
  return Number(date.slice(8, 10));
}

function longDate(date: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(`${date}T00:00:00Z`));
}

function Tile({ label, value, meta, accent }: { label: string; value: string; meta: string; accent: string }) {
  return (
    <div className="relative min-w-0 overflow-hidden rounded-xl bg-navy-mid px-5 pt-5 pb-5 ring-1 ring-white/10">
      <span aria-hidden className={`absolute inset-x-0 top-0 h-[3px] ${accent}`} />
      <dt className="font-heading text-xs tracking-[0.16em] text-white/55 uppercase">{label}</dt>
      <dd className="mt-2 font-heading text-3xl font-bold tracking-wide text-white">{value}</dd>
      <p className="mt-2 text-sm text-white/65">{meta}</p>
    </div>
  );
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function CarUtilization({
  carId,
  month,
  onMonthChange,
}: {
  carId: number;
  month: string;
  onMonthChange: (month: string) => void;
}) {
  const [loaded, setLoaded] = useState<{ key: string; data: AdminUtilizationJson | null } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const monthReady = MONTH.test(month);
  const key = `${carId}:${month}`;

  useEffect(() => {
    if (!MONTH.test(month)) return;
    let cancelled = false;
    (async () => {
      const result = await portalRequest<AdminUtilizationJson>(
        `/api/portal/admin/cars/${carId}/utilization?month=${month}`
      );
      if (cancelled) return;
      setLoaded({ key: `${carId}:${month}`, data: result.ok && result.data ? result.data : null });
    })();
    return () => {
      cancelled = true;
    };
  }, [carId, month, reloadToken]);

  const current = loaded?.key === key ? loaded : null;
  const data = current?.data ?? null;
  const failed = monthReady && current !== null && data === null;
  const monthLabel = monthReady ? formatMonthLabel(month) : "this month";

  return (
    <section id="car-utilization" className="mt-14 min-w-0 scroll-mt-6" aria-labelledby="car-utilization-title">
      <h2 id="car-utilization-title" className="text-2xl font-bold text-white">
        Utilization
      </h2>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-white/70">
        Utilization is booked days divided by the days the car was in the fleet that month. A
        booked day is a rented night: the checkout day is not counted. The current month counts
        through today. Reserved days are upcoming reservations and are not counted yet. Average
        daily rate is counted trip income divided by those same rental nights; trips still in
        progress are not counted until they finish.
      </p>
      <div className="mt-8 max-w-xs">
        <PortalField id={`utilization-month-${carId}`} label="Month">
          <Input
            id={`utilization-month-${carId}`}
            type="month"
            value={month}
            onChange={(event) => onMonthChange(event.target.value)}
            className={controlClass}
          />
        </PortalField>
      </div>
      {failed ? <PortalNotice>Could not load utilization for this month.</PortalNotice> : null}
      {!monthReady ? <PortalNotice>Pick a month to see utilization.</PortalNotice> : null}
      {data ? (
        <>
          <dl className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-label={`Utilization for ${monthLabel}`}>
            <Tile
              label="Utilization"
              value={data.utilization.label}
              meta={
                data.utilization.availableDays > 0
                  ? `${data.utilization.bookedDays} of ${plural(data.utilization.availableDays, "day")} booked`
                  : "No days in the fleet yet"
              }
              accent="bg-gold"
            />
            <Tile
              label="Booked vs available"
              value={
                data.utilization.availableDays > 0
                  ? `${data.utilization.bookedDays} / ${data.utilization.availableDays}`
                  : "—"
              }
              meta={
                data.utilization.availableDays > 0
                  ? `${plural(data.idleDays, "idle day")}, ${plural(data.serviceKindDays ?? data.serviceDays, "service day")}${
                      data.blockedKindDays ? `, ${plural(data.blockedKindDays, "blocked day")}` : ""
                    }`
                  : "Nothing to count"
              }
              accent="bg-[#4f7cff]"
            />
            <Tile
              label="Avg payout / rental day"
              value={data.adr.label}
              meta={data.adr.bookedDays > 0 ? `On ${plural(data.adr.bookedDays, "rental day")}` : "No finished trips"}
              accent="bg-[#3ddc97]"
            />
            <Tile
              label="Reserved ahead"
              value={String(data.reservedDays)}
              meta={data.reservedDays > 0 ? "Upcoming days, not counted yet" : "No upcoming reservations"}
              accent="bg-red"
            />
          </dl>

          <div className="mt-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8">
            <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3">
              <h3 className="font-heading text-xs tracking-[0.16em] text-gold uppercase">{monthLabel} calendar</h3>
              <ul className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-white/70" aria-label="Calendar key">
                {(["booked", "available", "service", "blocked", "reserved", "future"] as const).map((state) => (
                  <li key={state} className="flex items-center gap-2">
                    <span aria-hidden className={`inline-block size-3 rounded-[3px] ${DAY_STATES[state].swatch}`} />
                    {DAY_STATES[state].label}
                  </li>
                ))}
              </ul>
            </div>
            <div className="mt-5 grid max-w-3xl grid-cols-7 gap-1.5 sm:gap-2" role="grid" aria-label={`${monthLabel} calendar`}>
              {WEEKDAYS.map(([short, long]) => (
                <div
                  key={short}
                  role="columnheader"
                  aria-label={long}
                  className="pb-1 text-center font-heading text-[11px] tracking-[0.12em] text-white/50 uppercase"
                >
                  {short}
                </div>
              ))}
              {Array.from({ length: data.calendar.leadingPad }, (_, index) => (
                <div key={`pad-${index}`} role="gridcell" aria-hidden />
              ))}
              {data.calendar.days.map((day) => {
                const style = day.state === "out_of_window" ? null : DAY_STATES[day.state];
                return (
                  <div
                    key={day.date}
                    role="gridcell"
                    aria-label={`${longDate(day.date)}: ${style ? style.label : "Before the car joined the fleet"}`}
                    className={`flex h-10 items-center justify-center rounded-lg text-sm sm:h-11 ${
                      style ? style.cell : "bg-transparent text-white/20"
                    } ${day.date === data.today ? "ring-2 ring-white/60" : ""}`}
                  >
                    {dayNumber(day.date)}
                  </div>
                );
              })}
            </div>
            <p className="mt-4 text-xs leading-relaxed text-white/55">
              {data.hasBlocksInMonth || data.serviceDays > 0 ? "" : "No service or blocked days in this month. "}
              {data.utilization.availableDays === 0
                ? "No days are counted for this month."
                : data.windowEnd < data.calendar.days[data.calendar.days.length - 1].date
                  ? `Counted through ${longDate(data.windowEnd)}.`
                  : `${monthLabel} is complete.`}
            </p>
          </div>
        </>
      ) : null}
      <CarBlocksAdmin
        carId={carId}
        month={monthReady ? month : null}
        onChanged={() => setReloadToken((value) => value + 1)}
        onShowMonth={onMonthChange}
      />
    </section>
  );
}
