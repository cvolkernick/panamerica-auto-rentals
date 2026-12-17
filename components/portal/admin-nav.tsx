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
type ManagerCount = { pendingCount?: number };

let cached: { at: number; count: number } | null = null;
const CACHE_MS = 4000;

/** Pending agent lines plus pending manager requests. 0 when none, loading, or the API is unavailable. */
export function usePendingApprovalCount(refreshToken = 0): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (refreshToken === 0 && cached && Date.now() - cached.at < CACHE_MS) {
        setCount(cached.count);
        return;
      }
      const [result, managers] = await Promise.all([
        portalRequest<CountResponse>("/api/portal/admin/team-expense-batches?countOnly=1"),
        portalRequest<ManagerCount>("/api/portal/admin/expense-requests?countOnly=1"),
      ]);
      if (cancelled) return;
      let n = 0;
      if (result.ok && result.data) {
        if (typeof result.data.pendingLineCount === "number") n = result.data.pendingLineCount;
        else if (Array.isArray(result.data.batches)) {
          n = result.data.batches.reduce((sum, batch) => sum + (batch.pendingLines ?? 0), 0);
        }
      }
      if (managers.ok && managers.data && typeof managers.data.pendingCount === "number") n += managers.data.pendingCount;
      cached = { at: Date.now(), count: n };
      setCount(n);
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshToken]);
  return count;
}

export function AdminNav({
  current,
  onLogout,
  refreshToken = 0,
}: {
  current: AdminNavCurrent;
  onLogout: () => void;
  /** Bump this after an approval so the badge refetches instead of keeping the last count. */
  refreshToken?: number;
}) {
  const count = usePendingApprovalCount(refreshToken);
  return (
    <nav aria-label="Admin" className="flex flex-wrap items-center gap-4">
      {ITEMS.map((item) => {
        const showBadge = item.current === "approvals" && count !== null && count > 0;
        const label = count === 1 ? "1 expense awaiting approval" : `${count} expenses awaiting approval`;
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
  const label = count === 1 ? "1 expense awaiting approval" : `${count} expenses awaiting approval`;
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
