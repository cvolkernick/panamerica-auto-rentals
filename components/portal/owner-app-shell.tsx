import Image from "next/image";
import Link from "next/link";
import type { ReactNode } from "react";
import { CalendarDays, Car, CheckCircle2, CircleDollarSign, FileText, LayoutGrid, Settings } from "lucide-react";

import { W9GateBanner } from "@/components/portal/w9-gate-banner";
import { formatMonthLabel } from "@/lib/portal/ledger";
import { ownerHref } from "@/lib/portal/owner-app-paths";

/**
 * Owner portal shell from Chris's approved mockups: full-screen, left sidebar on desktop, a top
 * bar with a scrolling nav on tablet and phone. The public site header/footer are left off these
 * pages (SiteChromeGate). Pages are noindex; /owner/ links in.
 */
export type OwnerSection = "overview" | "utilization" | "expenses" | "earnings" | "vehicles" | "approvals" | "account";

export const OWNER_SECTIONS: { key: OwnerSection; label: string; href: string; Icon: typeof LayoutGrid }[] = [
  { key: "overview", label: "Overview", href: "/owner/", Icon: LayoutGrid },
  { key: "utilization", label: "Utilization", href: "/owner/utilization/", Icon: CalendarDays },
  { key: "expenses", label: "Expenses", href: "/owner/expenses/", Icon: FileText },
  { key: "earnings", label: "Earnings", href: "/owner/earnings/", Icon: CircleDollarSign },
  { key: "vehicles", label: "Vehicles", href: "/owner/vehicle/", Icon: Car },
  { key: "approvals", label: "Approvals", href: "/owner/approvals/", Icon: CheckCircle2 },
  { key: "account", label: "Account", href: "/owner/account/", Icon: Settings },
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
  if (!options.includes(month)) options.unshift(month);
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

function Brand() {
  return (
    <Link href="/" className="flex items-center gap-3 rounded-sm focus-visible:ring-2 focus-visible:ring-gold focus-visible:outline-none">
      <Image src="/logo.jpg" alt="" width={36} height={54} className="h-10 w-auto rounded-sm ring-1 ring-white/15" />
      <span className="font-heading text-base leading-none tracking-[0.18em] text-white uppercase">
        Panamerica
        <span className="mt-1 block text-[0.62rem] font-semibold tracking-[0.28em] text-gold">Owner portal</span>
      </span>
    </Link>
  );
}

function NavItems({ active, month, layout }: { active: OwnerSection; month: string | null; layout: "side" | "top" }) {
  return (
    <ul className={layout === "side" ? "flex flex-col gap-1" : "flex gap-2 overflow-x-auto pb-1"}>
      {OWNER_SECTIONS.map(({ key, label, href, Icon }) => {
        const current = key === active;
        const base = "flex h-10 shrink-0 items-center gap-3 rounded-md px-3 text-sm whitespace-nowrap";
        return (
          <li key={key}>
            <a
              href={ownerHref(href, month)}
              aria-current={current ? "page" : undefined}
              className={
                current
                  ? `${base} bg-gold/15 text-gold ring-1 ring-gold/60`
                  : `${base} text-white/75 hover:bg-white/5 hover:text-white`
              }
            >
              <Icon aria-hidden className="size-4" />
              {label}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

export function OwnerAppShell({
  active,
  title,
  ownerName,
  month = null,
  crumbs = [],
  toolbar,
  footer,
  children,
}: {
  active: OwnerSection;
  title: string;
  ownerName: string;
  /** Selected month, carried in nav links. */
  month?: string | null;
  crumbs?: string[];
  toolbar?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div data-owner-app className="min-h-screen bg-navy lg:grid lg:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="hidden border-r border-white/10 bg-[#0a1020] lg:sticky lg:top-0 lg:flex lg:h-screen lg:flex-col lg:px-4 lg:py-5">
        <Brand />
        <p className="mt-8 font-heading text-[0.65rem] tracking-[0.22em] text-white/45 uppercase">Your fleet</p>
        <nav aria-label="Owner portal" className="mt-3">
          <NavItems active={active} month={month} layout="side" />
        </nav>
        <div className="mt-auto border-t border-white/10 pt-4">
          <div className="flex items-center gap-3">
            <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-full bg-royal text-xs font-bold text-white">
              {initials(ownerName)}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-sm font-semibold text-white">{ownerName}</span>
              <span className="block text-xs text-white/50">Owner account</span>
            </span>
          </div>
          {footer ? <div className="mt-3">{footer}</div> : null}
        </div>
      </aside>
      <div className="min-w-0">
        <div className="border-b border-white/10 bg-[#0a1020] px-4 pt-4 pb-3 lg:hidden">
          <div className="flex items-center justify-between gap-3">
            <Brand />
            <span aria-hidden className="flex size-9 items-center justify-center rounded-full bg-royal text-xs font-bold text-white">
              {initials(ownerName)}
            </span>
          </div>
          <nav aria-label="Owner portal" className="mt-4">
            <NavItems active={active} month={month} layout="top" />
          </nav>
        </div>
        <div className="mx-auto max-w-[1240px] px-4 py-6 sm:px-6 lg:px-8">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-white/10 pb-5">
            <div className="min-w-0">
              <p className="text-xs text-white/50">{["Owner portal", ownerName, ...crumbs].join(" / ")}</p>
              <h1 className="mt-1 font-heading text-3xl font-bold tracking-[0.06em] text-white uppercase">{title}</h1>
            </div>
            {toolbar ? <div className="flex items-center gap-3">{toolbar}</div> : null}
          </div>
          <W9GateBanner submitPath="/owner/account/#w9" />
          {children}
          <div className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-5 text-xs text-white/45 lg:hidden">
            {footer}
          </div>
        </div>
      </div>
    </div>
  );
}
