"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalLogout } from "@/components/portal/ui";

export type AdminNavCurrent = "home" | "imports" | "managers" | "w9" | "approvals" | "charges" | "business" | "maintenance" | "other";

const linkClass = "inline-flex items-center font-heading text-sm tracking-[0.16em] text-gold uppercase hover:text-white";

const ITEMS: { href: string; label: string; current: AdminNavCurrent }[] = [
  { href: "/admin/", label: "Owners and cars", current: "home" },
  { href: "/admin/imports/", label: "Trip import", current: "imports" },
  { href: "/admin/managers/", label: "Managers", current: "managers" },
  { href: "/admin/maintenance/", label: "Maintenance", current: "maintenance" },
  { href: "/admin/w9/", label: "W-9s", current: "w9" },
  { href: "/admin/expense-approvals/", label: "Expense approvals", current: "approvals" },
  { href: "/admin/renter-charges/", label: "Renter charges", current: "charges" },
  { href: "/admin/business-financials/", label: "Business financials", current: "business" },
];

type CountResponse = { pendingLineCount?: number; batches?: { pendingLines?: number }[] };

let cached: { at: number; count: number } | null = null;
const CACHE_MS = 4000;

/** Pending lines in non-expired pending batches. 0 when none, loading, or the API is unavailable. */
export function usePendingApprovalCount(): number | null {
  const [count, setCount] = useState<number | null>(cached && Date.now() - cached.at < CACHE_MS ? cached.count : null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (cached && Date.now() - cached.at < CACHE_MS) {
        setCount(cached.count);
        return;
      }
      const result = await portalRequest<CountResponse>("/api/portal/admin/team-expense-batches?countOnly=1");
      if (cancelled) return;
      let n = 0;
      if (result.ok && result.data) {
        if (typeof result.data.pendingLineCount === "number") n = result.data.pendingLineCount;
        else if (Array.isArray(result.data.batches)) {
          n = result.data.batches.reduce((sum, batch) => sum + (batch.pendingLines ?? 0), 0);
        }
      }
      cached = { at: Date.now(), count: n };
      setCount(n);
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  return count;
}

export function AdminNav({ current, onLogout }: { current: AdminNavCurrent; onLogout: () => void }) {
  const count = usePendingApprovalCount();
  return (
    <nav aria-label="Admin" className="flex flex-wrap items-center gap-4">
      {ITEMS.map((item) => {
        const showBadge = item.current === "approvals" && count !== null && count > 0;
        const label =
          count === 1 ? "1 expense line awaiting approval" : `${count} expense lines awaiting approval`;
        return (
          <Link
            key={item.href}
            href={item.href}
            className={linkClass}
            aria-current={current === item.current ? "page" : undefined}
          >
            {item.label}
            {showBadge ? (
              <span
                className="ml-2 inline-flex min-w-5 items-center justify-center rounded-full bg-red px-1.5 py-0.5 font-heading text-[10px] leading-none tracking-normal text-white"
                aria-label={label}
              >
                {count}
              </span>
            ) : null}
          </Link>
        );
      })}
      <PortalLogout onDone={onLogout} />
    </nav>
  );
}

/** Dashboard-only callout. Hidden when the count is 0 or still loading. */
export function PendingApprovalsCallout() {
  const count = usePendingApprovalCount();
  if (count === null || count < 1) return null;
  const label = count === 1 ? "1 expense line awaiting approval" : `${count} expense lines awaiting approval`;
  return (
    <p
      className="mt-8 rounded-xl bg-navy-mid p-5 ring-1 ring-gold/40"
      role="status"
    >
      <Link
        href="/admin/expense-approvals/"
        className="font-heading text-sm tracking-[0.14em] text-gold uppercase hover:text-white"
      >
        {label}
      </Link>
    </p>
  );
}
