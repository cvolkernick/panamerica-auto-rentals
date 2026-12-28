import type { ReactNode } from "react";
import { Paperclip } from "lucide-react";

import { formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";

/** Presentational pieces shared by the owner portal pages (no hooks, renders in tests). */

export type Delta = { cents: number; percent: number | null } | null;

const SHORT_MONTH = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short" });
const SHORT_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const LONG_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });

function utcDate(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d || 1));
}

export function shortMonth(month: string): string {
  return SHORT_MONTH.format(utcDate(`${month}-01`));
}

export function shortDay(date: string): string {
  return SHORT_DAY.format(utcDate(date));
}

export function longDay(date: string | null): string {
  return date ? LONG_DAY.format(utcDate(date)) : "—";
}

export function dateRange(start: string, end: string | null): string {
  if (!end || end === start) return shortDay(start);
  if (start.slice(0, 7) === end.slice(0, 7)) return `${shortDay(start)}–${Number(end.slice(8, 10))}`;
  return `${shortDay(start)} – ${shortDay(end)}`;
}

export function money(cents: number | null | undefined): string {
  return cents === null || cents === undefined ? "—" : formatUsdFromCents(cents);
}

/** Whole-dollar rate, like the mockups' ADR column. */
export function rate(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  return `$${Math.round(cents / 100).toLocaleString("en-US")}`;
}

export function percentText(percent: number | null | undefined): string {
  return percent === null || percent === undefined ? "—" : `${Math.round(percent)}%`;
}

export function vehicleName(car: { year: number; make: string; model: string }): string {
  return `${car.year} ${car.make} ${car.model}`;
}

/** Up is good for revenue and owner share, bad for costs. */
export type Tone = "up-good" | "up-bad";

export function moneyDeltaText(delta: Delta): string | null {
  if (!delta) return null;
  const sign = delta.cents > 0 ? "+" : "";
  if (delta.percent === null) return `${sign}${formatUsdFromCents(delta.cents)}`;
  return `${delta.percent > 0 ? "+" : ""}${delta.percent.toFixed(1)}%`;
}

export function DeltaLine({
  text,
  direction,
  tone,
  previousMonth,
}: {
  text: string | null;
  direction: number;
  tone: Tone;
  previousMonth: string | null;
}) {
  if (text === null || previousMonth === null) {
    return <p className="mt-2 text-xs text-white/45">— no prior month</p>;
  }
  const good = direction === 0 ? null : (direction > 0) === (tone === "up-good");
  const color = good === null ? "text-white/55" : good ? "text-green" : "text-red";
  const arrow = direction > 0 ? "▲" : direction < 0 ? "▼" : "■";
  return (
    <p className={`mt-2 text-xs ${color}`}>
      <span aria-hidden>{arrow} </span>
      {text} <span className="text-white/45">vs {shortMonth(previousMonth)}</span>
    </p>
  );
}

const ACCENTS = { gold: "bg-gold", royal: "bg-royal", green: "bg-green", red: "bg-red" } as const;
export type Accent = keyof typeof ACCENTS;

export function Tile({
  label,
  value,
  note,
  accent,
  valueClassName = "text-white",
  title,
  children,
}: {
  label: string;
  value: string;
  note?: string;
  accent?: Accent;
  /** Optional hover/help text for the tile (shown as the native tooltip). */
  title?: string;
  /** Color of the value text; defaults to white. */
  valueClassName?: string;
  children?: ReactNode;
}) {
  return (
    <div data-kpi={label} title={title} className="relative min-w-0 overflow-hidden rounded-lg bg-navy-mid p-4 ring-1 ring-white/10">
      {accent ? <span aria-hidden className={`absolute inset-x-0 top-0 h-0.5 ${ACCENTS[accent]}`} /> : null}
      <p className="font-heading text-[0.7rem] tracking-[0.2em] text-white/55 uppercase">{label}</p>
      <p className={`mt-2 truncate text-2xl font-bold tabular-nums ${valueClassName}`}>{value}</p>
      {note ? <p className="mt-1 text-xs text-white/50">{note}</p> : null}
      {children}
    </div>
  );
}

export function Panel({
  title,
  subtitle,
  accent = "gold",
  aside,
  className = "",
  id,
  children,
}: {
  title: string;
  subtitle?: string;
  accent?: Accent;
  aside?: ReactNode;
  className?: string;
  id?: string;
  children: ReactNode;
}) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section aria-labelledby={headingId} className={`min-w-0 rounded-lg bg-navy-mid p-4 ring-1 ring-white/10 sm:p-5 ${className}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <span aria-hidden className={`mb-3 block h-0.5 w-8 ${ACCENTS[accent]}`} />
          <h2 id={headingId} className="font-heading text-sm tracking-[0.16em] text-white uppercase">
            {title}
          </h2>
          {subtitle ? <p className="mt-1 text-xs text-white/55">{subtitle}</p> : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function OpenMonthBanner({ month }: { month: string }) {
  return (
    <p data-open-month role="status" className="mb-4 rounded-md bg-royal/15 px-3 py-2 text-sm text-white/85 ring-1 ring-royal/40">
      {formatMonthLabel(month)} is in progress: figures through today.
    </p>
  );
}

export function EmptyFleet() {
  return (
    <div data-empty-fleet className="mt-8 rounded-lg bg-navy-mid p-6 text-white/70 ring-1 ring-white/10">
      No cars are linked to your account yet. Your portal fills in once your first car is enrolled.
    </div>
  );
}

export function PayoutBadge({ status }: { status: "paid" | "pending" }) {
  const paid = status === "paid";
  return (
    <span
      data-payout-status
      className={`rounded px-2 py-0.5 font-heading text-xs tracking-[0.14em] uppercase ${
        paid ? "bg-green/15 text-green" : "bg-gold/15 text-gold"
      }`}
    >
      {paid ? "Paid" : "Pending"}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// Donut (platform mix, expense categories)
// ---------------------------------------------------------------------------------------------

export const SERIES_COLORS = ["#e3b341", "#2f5bff", "#e11d2e", "#22c55e", "#a78bfa", "#f97316", "#22d3ee", "#94a3b8"];

export function Donut({
  segments,
  centerValue,
  centerLabel,
  title,
}: {
  segments: { label: string; cents: number; color: string }[];
  centerValue: string;
  centerLabel: string;
  title: string;
}) {
  const total = segments.reduce((sum, s) => sum + Math.max(0, s.cents), 0);
  const radius = 42;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <svg viewBox="0 0 120 120" role="img" aria-label={title} className="size-40 shrink-0 sm:size-44">
      <circle cx="60" cy="60" r={radius} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="16" />
      {total > 0
        ? segments
            .filter((s) => s.cents > 0)
            .map((s) => {
              const length = (s.cents / total) * circumference;
              const dash = `${length} ${circumference - length}`;
              const node = (
                <circle
                  key={s.label}
                  cx="60"
                  cy="60"
                  r={radius}
                  fill="none"
                  stroke={s.color}
                  strokeWidth="16"
                  strokeDasharray={dash}
                  strokeDashoffset={-offset}
                  transform="rotate(-90 60 60)"
                />
              );
              offset += length;
              return node;
            })
        : null}
      <text x="60" y="58" textAnchor="middle" fontSize="11" fontWeight="700" fill="#fff">
        {centerValue}
      </text>
      <text x="60" y="72" textAnchor="middle" fontSize="7" fill="rgba(255,255,255,0.55)">
        {centerLabel}
      </text>
    </svg>
  );
}

// ---------------------------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------------------------

export type DayState = string;

/** Owner-facing day labels. Service days are not tracked in v1 (Chris 12/6 #7), so none show. */
export const DAY_STATE_LABEL: Record<string, string> = {
  booked: "Booked",
  available: "Available",
  reserved: "Reserved (upcoming)",
  future: "Ahead",
  out_of_window: "Not in your ledger",
  service: "Service",
  blocked: "Blocked",
};

export const DAY_STATE_CLASS: Record<string, string> = {
  booked: "bg-gold/80 text-navy",
  available: "bg-white/[0.07] text-white/70",
  reserved: "bg-gold/25 text-gold ring-1 ring-gold/50",
  future: "bg-transparent text-white/35 ring-1 ring-white/10",
  out_of_window: "bg-transparent text-white/20",
  service: "bg-red/70 text-white",
  blocked: "bg-[#f5a524]/70 text-navy",
};

export function CalendarLegend({ states }: { states: string[] }) {
  return (
    <ul className="flex flex-wrap gap-3 text-xs text-white/60">
      {states.map((state) => (
        <li key={state} className="flex items-center gap-1.5">
          <span aria-hidden className={`inline-block size-3 rounded-sm ${DAY_STATE_CLASS[state]}`} />
          {DAY_STATE_LABEL[state]}
        </li>
      ))}
    </ul>
  );
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Sunday-start month grid (Chris 12/6 #8). */
export function MonthCalendar({
  days,
  leadingPad,
  label,
}: {
  days: { date: string; state: DayState }[];
  leadingPad: number;
  label: string;
}) {
  return (
    <div data-month-calendar role="grid" aria-label={label} className="mt-4">
      <div role="row" className="grid grid-cols-7 gap-1.5 text-center text-[0.65rem] tracking-[0.12em] text-white/45 uppercase">
        {WEEKDAYS.map((day) => (
          <span key={day} role="columnheader">
            {day}
          </span>
        ))}
      </div>
      <div role="row" className="mt-1.5 grid grid-cols-7 gap-1.5">
        {Array.from({ length: leadingPad }, (_, i) => (
          <span key={`pad-${i}`} aria-hidden />
        ))}
        {days.map((day) => (
          <span
            key={day.date}
            role="gridcell"
            data-day-state={day.state}
            aria-label={`${shortDay(day.date)}: ${DAY_STATE_LABEL[day.state] ?? day.state}`}
            className={`flex h-10 items-center justify-center rounded-md text-sm tabular-nums sm:h-11 ${DAY_STATE_CLASS[day.state] ?? ""}`}
          >
            {Number(day.date.slice(8, 10))}
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Expense table (expenses page and vehicle detail)
// ---------------------------------------------------------------------------------------------

export type ExpenseRow = {
  kind: "expense" | "fee";
  id: number | null;
  date: string;
  categoryLabel: string;
  description: string;
  vehicle: { carId: number; year: number; make: string; model: string; licensePlate: string };
  amountCents: number;
  receipt: { id: number; name: string } | null;
};

export function ReceiptCell({ row }: { row: ExpenseRow }) {
  if (row.receipt) {
    return (
      <a
        href={`/api/portal/files/${row.receipt.id}`}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1 text-green hover:underline"
        aria-label={`Receipt for ${row.description}`}
      >
        <Paperclip aria-hidden className="size-3.5" />
        Receipt
      </a>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-white/40">
      <Paperclip aria-hidden className="size-3.5" />
      {row.kind === "fee" ? "Statement" : "None"}
    </span>
  );
}

export function ExpenseTable({ rows, showVehicle }: { rows: ExpenseRow[]; showVehicle: boolean }) {
  if (rows.length === 0) return <p className="mt-4 text-sm text-white/60">No expenses this month.</p>;
  return (
    <div className="mt-4 overflow-x-auto">
      <table className={`w-full text-left text-sm ${showVehicle ? "min-w-[46rem]" : "min-w-[36rem]"}`}>
        <thead className="text-xs text-white/50">
          <tr>
            <th scope="col" className="py-2 pr-3 font-normal">Date</th>
            <th scope="col" className="px-3 py-2 font-normal">Category</th>
            <th scope="col" className="px-3 py-2 font-normal">Description</th>
            {showVehicle ? <th scope="col" className="px-3 py-2 font-normal">Vehicle</th> : null}
            <th scope="col" className="px-3 py-2 font-normal">Document</th>
            <th scope="col" className="py-2 pl-3 text-right font-normal">Amount</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={`${row.kind}-${row.id ?? `fee-${row.vehicle.carId}`}-${index}`} data-expense-row={row.kind} className="border-t border-white/5 text-white/85">
              <td className="py-2.5 pr-3 whitespace-nowrap text-white/70">{shortDay(row.date)}</td>
              <td className="px-3 py-2.5">{row.categoryLabel}</td>
              <td className="px-3 py-2.5">{row.description}</td>
              {showVehicle ? (
                <td className="px-3 py-2.5 text-white/70">
                  {row.vehicle.make} {row.vehicle.model} · {row.vehicle.licensePlate}
                </td>
              ) : null}
              <td className="px-3 py-2.5 text-xs">
                <ReceiptCell row={row} />
              </td>
              <td className="py-2.5 pl-3 text-right tabular-nums">{money(row.amountCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** ADR card label and help text, shared by the owner pages so the rate is never read as the guest daily rate. */
export const ADR_LABEL = "Avg payout / rental day";
export const ADR_HELP =
  "Average owner payout per rental day (nights, checkout day excluded), net of platform fees and pass-through tax. Trips still in progress are not counted until they finish.";
