"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalNotice } from "@/components/portal/ui";
import { formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { utilizationDetail } from "@/lib/portal/utilization";
import type { CarStatementJson } from "@/lib/portal/types";

import { StatementSheet } from "./statement-sheet";

function signed(cents: number): string {
  return cents < 0 ? `(${formatUsdFromCents(-cents)})` : formatUsdFromCents(cents);
}

export function statementPath(mode: "owner" | "admin", carId: number, month: string): string {
  return mode === "admin"
    ? `/api/portal/admin/cars/${carId}/statement?month=${month}`
    : `/api/portal/cars/${carId}/statement?month=${month}`;
}

export function CarStatement({
  carId,
  mode,
  month,
  reloadToken,
}: {
  carId: number;
  mode: "owner" | "admin";
  month: string;
  reloadToken: number;
}) {
  const [data, setData] = useState<CarStatementJson | null>(null);
  const [loadError, setLoadError] = useState("");

  const monthReady = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);

  useEffect(() => {
    if (!monthReady) return;
    let cancelled = false;
    (async () => {
      const result = await portalRequest<CarStatementJson>(statementPath(mode, carId, month));
      if (cancelled) return;
      if (!result.ok || !result.data) {
        setLoadError("Could not load the statement.");
        setData(null);
        return;
      }
      setLoadError("");
      setData(result.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [carId, mode, month, monthReady, reloadToken]);

  const printHref = `/${mode === "admin" ? "admin" : "owner"}/statement/?car=${carId}&month=${month}`;
  const history = data ? [...data.history].reverse().slice(0, 12) : [];

  return (
    <section id="car-statement" className="mt-10 min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h3 className="text-xl font-bold text-white">Monthly statement</h3>
        {monthReady ? (
          <Link href={printHref} className="font-heading text-xs tracking-[0.16em] text-gold uppercase hover:underline">
            Printable statement
          </Link>
        ) : null}
      </div>
      {loadError ? <PortalNotice>{loadError}</PortalNotice> : null}
      {data ? (
        <p className="mt-3 text-sm text-white/80" data-month-utilization>
          <span className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
            Utilization, {formatMonthLabel(data.month)}
          </span>{" "}
          <span className="font-bold tabular-nums">{data.utilization.month.percentLabel}</span>{" "}
          <span className="text-white/65">· {utilizationDetail(data.utilization.month)}</span>
        </p>
      ) : null}
      {data ? (
        <div className="mt-4">
          <StatementSheet data={data} variant="dark" audience={mode} />
        </div>
      ) : null}

      {history.length > 0 ? (
        <div className="mt-6 overflow-x-auto rounded-xl ring-1 ring-white/10">
          <table className="w-full min-w-[34rem] text-left text-sm text-white">
            <caption className="sr-only">Car net by month</caption>
            <thead className="bg-white/5 text-white/70">
              <tr>
                {["Month", "Opening", "Income", "Expenses", "Fee", "Car net"].map((label) => (
                  <th key={label} className="px-3 py-2 font-heading text-xs tracking-[0.12em] uppercase">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {history.map((row) => (
                <tr key={row.month} className="border-t border-white/10 tabular-nums">
                  <td className="px-3 py-2">
                    {row.month}
                    {row.open ? " (open)" : ""}
                  </td>
                  <td className="px-3 py-2">{signed(row.openingBalanceCents)}</td>
                  <td className="px-3 py-2">{formatUsdFromCents(row.incomeCents)}</td>
                  <td className="px-3 py-2">{signed(-row.expenseCents)}</td>
                  <td className="px-3 py-2">{signed(-row.managementFeeCents)}</td>
                  <td className={`px-3 py-2 ${moneyToneClass(row.closingBalanceCents)}`}>{signed(row.closingBalanceCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
