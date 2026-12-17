"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";

import {
  checkSelectedRange,
  isTrackedForFilter,
  parseFleetAvailability,
  visibleSlugsForFilter,
  type CarAvailability,
} from "@/lib/public/fleet-availability";

export const FLEET_AVAILABILITY_URL = "/api/public/fleet-availability";

function easternToday(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

type LoadState =
  | { status: "loading" }
  | { status: "ready"; cars: CarAvailability[] }
  | { status: "failed" };

const INPUT =
  "h-11 w-full rounded-md border border-white/25 bg-navy px-3 text-base text-white [color-scheme:dark] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold";

/**
 * Fleet date-range filter. Renders the picker above the grid and hides cards whose unavailable ranges overlap the
 * selected dates. While a date filter is set, partner cars whose availability is not tracked are always hidden. Cards themselves are rendered on the server and passed in unchanged, so their links stay as today.
 * If availability can't load, every car stays visible with a small notice.
 */
export function FleetDateFilter({ cars }: { cars: { slug: string; card: ReactNode }[] }) {
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [today, setToday] = useState<string | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    fetch(FLEET_AVAILABILITY_URL, { headers: { accept: "application/json" } })
      .then(async (res) => {
        if (!res.ok) throw new Error("bad status");
        const parsed = parseFleetAvailability(await res.json());
        if (!parsed) throw new Error("bad shape");
        if (!cancelled) {
          setToday(easternToday());
          setLoad({ status: "ready", cars: parsed });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setToday(easternToday());
          setLoad({ status: "failed" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const check = today ? checkSelectedRange(start, end, today) : ({ kind: "none" } as const);
  const filtering = check.kind === "ok" && load.status === "ready";
  const rangeStart = check.kind === "ok" ? check.range.start : null;
  const rangeEnd = check.kind === "ok" ? check.range.end : null;

  const visibleSlugs = useMemo(() => {
    if (!rangeStart || !rangeEnd || load.status !== "ready") return null;
    return new Set(
      visibleSlugsForFilter(
        cars.map((c) => c.slug),
        load.cars,
        { start: rangeStart, end: rangeEnd },
      ),
    );
  }, [cars, rangeStart, rangeEnd, load]);

  // No date filter (or availability not loaded): every car shows, partner cars included.
  const visible = filtering && visibleSlugs ? cars.filter((c) => visibleSlugs.has(c.slug)) : cars;

  const clear = () => {
    setStart("");
    setEnd("");
  };
  const hasDates = Boolean(start || end);

  // Denominator: only cars whose availability is tracked (partner cars are hidden while filtering).
  const trackedCount =
    load.status === "ready"
      ? cars.filter((c) => isTrackedForFilter(c.slug, new Set(load.cars.map((a) => a.slug)))).length
      : cars.length;

  let status: string | null = null;
  if (check.kind === "partial") status = "Pick both a pick-up and a drop-off date to filter.";
  else if (check.kind === "invalid") status = check.message;
  else if (check.kind === "ok" && load.status === "loading") status = "Checking availability…";
  else if (check.kind === "ok" && load.status === "ready")
    status =
      visible.length === 0
        ? null
        : `${visible.length} of ${trackedCount} ${trackedCount === 1 ? "car" : "cars"} available for these dates.`;

  const showEmpty = filtering && visible.length === 0;

  return (
    <>
      <section
        aria-labelledby="fleet-dates-heading"
        className="mt-8 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6"
        data-testid="fleet-date-filter"
      >
        <h2 id="fleet-dates-heading" className="font-heading text-sm tracking-[0.22em] text-gold uppercase">
          Check availability
        </h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div>
            <label htmlFor="fleet-start" className="block text-sm text-white/70">
              Pick-up
            </label>
            <input
              id="fleet-start"
              type="date"
              className={`mt-1 ${INPUT}`}
              value={start}
              min={today ?? undefined}
              onChange={(e) => setStart(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="fleet-end" className="block text-sm text-white/70">
              Drop-off
            </label>
            <input
              id="fleet-end"
              type="date"
              className={`mt-1 ${INPUT}`}
              value={end}
              min={start || today || undefined}
              onChange={(e) => setEnd(e.target.value)}
            />
          </div>
          <button
            type="button"
            onClick={clear}
            disabled={!hasDates}
            className="h-11 rounded-md border border-white/25 px-5 font-heading text-sm tracking-[0.16em] text-white uppercase hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Clear dates
          </button>
        </div>
        <p className="mt-3 min-h-5 text-sm text-white/70" role="status" aria-live="polite">
          {status}
        </p>
        {load.status === "failed" && (
          <p className="mt-1 text-sm text-gold" role="status">
            Availability couldn&apos;t be loaded right now, so all cars are shown. Use a car's booking link to check its dates.
          </p>
        )}
      </section>

      {showEmpty ? (
        <div
          className="mt-10 rounded-xl border border-white/10 p-8 text-center"
          data-testid="fleet-empty-state"
        >
          <p className="text-xl font-bold text-white">No cars are available for these dates.</p>
          <p className="mt-2 text-base text-white/70">Try different dates, or clear them to see the whole fleet.</p>
          <button
            type="button"
            onClick={clear}
            className="mt-6 h-11 rounded-md bg-red px-6 font-heading text-sm tracking-[0.16em] text-white uppercase hover:bg-red/90"
          >
            Clear dates
          </button>
        </div>
      ) : (
        <ul className="mt-10 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {visible.map((c) => c.card)}
        </ul>
      )}
    </>
  );
}
