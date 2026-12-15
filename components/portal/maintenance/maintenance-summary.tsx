import type { MaintenanceSummaryJson } from "@/lib/portal/types";

const TILES: Array<[keyof MaintenanceSummaryJson, string]> = [
  ["open", "Open"],
  ["p0", "P0"],
  ["doNotRent", "Do not rent"],
  ["overdue", "Overdue"],
  ["dueIn7Days", "Due in 7 days"],
  ["blocked", "Blocked"],
  ["quoted", "Quoted"],
  ["needsRecord", "Needs record"],
];

export function MaintenanceSummary({ summary }: { summary: MaintenanceSummaryJson }) {
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-maintenance-summary>
      {TILES.map(([key, label]) => (
        <div key={key} className="rounded-lg bg-white/5 px-3 py-2 ring-1 ring-white/10">
          <dt className="font-heading text-[0.65rem] tracking-[0.14em] text-white/55 uppercase">{label}</dt>
          <dd className="mt-1 text-xl font-bold text-white">{summary[key]}</dd>
        </div>
      ))}
    </dl>
  );
}
