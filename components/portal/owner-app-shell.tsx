import Link from "next/link";
import type { ReactNode } from "react";

import { formatMonthLabel } from "@/lib/portal/ledger";

/**
 * Owner app shell from Chris's approved mockups (sidebar layout). Ships unlinked and noindex;
 * it replaces the current owner home only at the go-live slice. Items for pages that are not
 * built yet are shown disabled so the layout matches the mockup without dead links.
 */
export type OwnerSection = "overview" | "utilization" | "expenses" | "earnings" | "vehicles";

export const OWNER_SECTIONS: { key: OwnerSection; label: string; href: string | null }[] = [
  { key: "overview", label: "Overview", href: "/owner/overview/" },
  { key: "utilization", label: "Utilization", href: null },
  { key: "expenses", label: "Expenses", href: null },
  { key: "earnings", label: "Earnings", href: null },
  { key: "vehicles", label: "Vehicles", href: null },
];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

export function OwnerMonthPicker({
  month,
  months,
  onChange,
}: {
  month: string;
  months: readonly string[];
  onChange: (month: string) => void;
}) {
  const options = months.length > 0 ? [...months].reverse() : [month];
  return (
    <label className="flex items-center gap-2">
      <span className="sr-only">Month</span>
      <select
        data-month-picker
        value={month}
        onChange={(event) => onChange(event.target.value)}
        className="h-10 rounded-md bg-navy-mid px-3 text-sm text-white ring-1 ring-white/15 focus:ring-gold focus:outline-none"
      >
        {options.map((value) => (
          <option key={value} value={value}>
            {formatMonthLabel(value)}
          </option>
        ))}
      </select>
    </label>
  );
}

export function OwnerAppShell({
  active,
  title,
  ownerName,
  toolbar,
  footer,
  children,
}: {
  active: OwnerSection;
  title: string;
  ownerName: string;
  toolbar?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div data-owner-app className="mx-auto grid max-w-[1440px] min-w-0 gap-6 px-4 py-8 sm:px-6 lg:grid-cols-[14rem_minmax(0,1fr)] lg:py-10">
      <aside className="min-w-0 lg:sticky lg:top-6 lg:self-start">
        <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">Owner portal</p>
        <p className="mt-6 hidden font-heading text-[0.65rem] tracking-[0.22em] text-white/45 uppercase lg:block">
          Your fleet
        </p>
        <nav aria-label="Owner portal" className="mt-3">
          <ul className="flex gap-2 overflow-x-auto pb-2 lg:flex-col lg:overflow-visible lg:pb-0">
            {OWNER_SECTIONS.map((item) => {
              const current = item.key === active;
              const base = "flex h-10 shrink-0 items-center gap-2 rounded-md px-3 text-sm whitespace-nowrap";
              if (current) {
                return (
                  <li key={item.key}>
                    <span aria-current="page" className={`${base} bg-gold/15 text-gold ring-1 ring-gold/60`}>
                      {item.label}
                    </span>
                  </li>
                );
              }
              if (!item.href) {
                return (
                  <li key={item.key}>
                    <span aria-disabled="true" className={`${base} cursor-not-allowed text-white/35`}>
                      {item.label}
                      <span className="rounded bg-white/5 px-1.5 py-0.5 font-heading text-[0.6rem] tracking-[0.14em] uppercase">
                        Soon
                      </span>
                    </span>
                  </li>
                );
              }
              return (
                <li key={item.key}>
                  <Link href={item.href} className={`${base} text-white/75 hover:bg-white/5 hover:text-white`}>
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="mt-6 hidden items-center gap-3 border-t border-white/10 pt-5 lg:flex">
          <span aria-hidden className="flex size-9 items-center justify-center rounded-full bg-royal text-xs font-bold text-white">
            {initials(ownerName)}
          </span>
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-white">{ownerName}</span>
            <span className="block text-xs text-white/50">Owner account</span>
          </span>
        </div>
        {footer ? <div className="mt-4 hidden lg:block">{footer}</div> : null}
      </aside>
      <main className="min-w-0">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/10 pb-5">
          <div className="min-w-0">
            <p className="text-xs text-white/50">Owner portal / {ownerName}</p>
            <h1 className="mt-1 font-heading text-3xl font-bold tracking-[0.06em] text-white uppercase">{title}</h1>
          </div>
          {toolbar ? <div className="flex items-center gap-3">{toolbar}</div> : null}
        </div>
        {children}
        {footer ? <div className="mt-8 lg:hidden">{footer}</div> : null}
      </main>
    </div>
  );
}
