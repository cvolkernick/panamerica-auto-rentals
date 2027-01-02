"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import { portalRequest } from "@/components/portal/api";
import { W9PayoutOverrideFields } from "@/components/portal/w9-payout-override";
import { PortalField, PortalNotice, portalInputClass } from "@/components/portal/ui";
import { AdminNav } from "@/components/portal/admin-nav";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { carAdminHref } from "@/lib/portal/car-path";
import { dollarsToCents, formatMonthLabel, formatUsdFromCents, monthBounds, todayEastern } from "@/lib/portal/ledger";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { bpsToPercentLabel } from "@/lib/portal/managers";
import type { ManagerLedgerJson, PortalErrorJson } from "@/lib/portal/types";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const controlClass = `${portalInputClass} w-full min-w-0 [color-scheme:dark]`;
const card = "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";
const th = "px-3 py-3 text-left font-heading text-xs tracking-[0.14em] text-white/55 uppercase";
const td = "px-3 py-2 align-top text-white/90";

function signed(cents: number): string {
  return cents < 0 ? `(${formatUsdFromCents(-cents)})` : formatUsdFromCents(cents);
}

function fieldsFrom(error: PortalErrorJson | null): Record<string, string> {
  return error?.fields ?? {};
}

function defaultEntryDate(month: string, currentMonth: string): string {
  const today = todayEastern();
  if (month >= currentMonth) return today;
  const end = monthBounds(month).end;
  const [year, monthIndex, day] = end.split("-").map(Number);
  const prev = new Date(Date.UTC(year, monthIndex - 1, day - 1)).toISOString().slice(0, 10);
  return prev > today ? today : prev;
}

function MoneyLine({ label, value, strong, toneClass }: { label: string; value: string; strong?: boolean; toneClass?: string }) {
  return (
    <div className={`flex justify-between gap-4 border-t border-white/10 py-2 ${strong ? "font-bold text-white" : ""}`}>
      <dt>{label}</dt>
      <dd className={`shrink-0 tabular-nums ${toneClass ?? ""}`}>{value}</dd>
    </div>
  );
}

export function ManagerLedger({ managerId, email }: { managerId: number; email: string }) {
  const [report, setReport] = useState<ManagerLedgerJson | null>(null);
  const [missing, setMissing] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [month, setMonth] = useState("");
  const [notice, setNotice] = useState("");
  const [payoutErrors, setPayoutErrors] = useState<Record<string, string>>({});
  const [claimErrors, setClaimErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const [paidDate, setPaidDate] = useState("");
  const [paidAmount, setPaidAmount] = useState("");
  const [paidNote, setPaidNote] = useState("");
  const [w9Override, setW9Override] = useState(false);
  const [w9OverrideReason, setW9OverrideReason] = useState("");
  const [claimDate, setClaimDate] = useState("");
  const [claimAmount, setClaimAmount] = useState("");
  const [claimDescription, setClaimDescription] = useState("");
  const [claimPlate, setClaimPlate] = useState("");

  useEffect(() => {
    let cancelled = false;
    const requested = new URLSearchParams(window.location.search).get("month");
    const query = requested ? `?month=${encodeURIComponent(requested)}` : "";
    (async () => {
      const result = await portalRequest<ManagerLedgerJson>(
        `/api/portal/admin/managers/${managerId}/ledger${query}`
      );
      if (cancelled) return;
      if (result.status === 404) {
        setMissing(true);
        setReport(null);
        setLoadError("");
        return;
      }
      if (!result.ok || !result.data) {
        setMissing(false);
        setReport(null);
        const monthError = result.error?.fields?.month;
        setLoadError(monthError ?? "Could not load this manager's ledger.");
        if (requested) setMonth(requested);
        return;
      }
      setMissing(false);
      setLoadError("");
      setReport(result.data);
      setMonth(result.data.month);
      const entryDate = defaultEntryDate(result.data.month, result.data.currentMonth);
      setPaidDate((current) => current || entryDate);
      setClaimDate((current) => current || entryDate);
    })();
    return () => {
      cancelled = true;
    };
  }, [managerId, reloadToken]);

  function chooseMonth(next: string) {
    const url = new URL(window.location.href);
    if (next) url.searchParams.set("month", next);
    else url.searchParams.delete("month");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}`);
    setMonth(next);
    setPaidDate("");
    setClaimDate("");
    setNotice("");
    setReloadToken((value) => value + 1);
  }

  async function recordPayout(event: FormEvent) {
    event.preventDefault();
    const cents = dollarsToCents(paidAmount);
    if (cents === null) {
      setPayoutErrors({ amount: "Enter a dollar amount greater than zero, such as 450.00." });
      return;
    }
    setSaving(true);
    setNotice("");
    const result = await portalRequest<{ payout: { id: number } }>(
      `/api/portal/admin/managers/${managerId}/payouts`,
      {
        method: "POST",
        body: {
          date: paidDate,
          amountCents: cents,
          note: paidNote,
          ...(w9Override ? { w9Override: true, w9OverrideReason } : {}),
        },
      }
    );
    setSaving(false);
    if (!result.ok) {
      const fields = fieldsFrom(result.error);
      if (fields.amountCents) fields.amount = fields.amountCents;
      setPayoutErrors(fields);
      setNotice(
        result.error?.error === "w9_required"
          ? (result.error.reason ?? "A W-9 is required before this payout can be recorded.")
          : result.error?.reason === "migration_pending"
            ? "Payouts are not available yet."
            : "Could not record the payout."
      );
      return;
    }
    setPayoutErrors({});
    setPaidAmount("");
    setPaidNote("");
    setW9Override(false);
    setW9OverrideReason("");
    if (paidDate.slice(0, 7) !== month) chooseMonth(paidDate.slice(0, 7));
    else setReloadToken((value) => value + 1);
    setNotice("Payout recorded.");
  }

  async function recordReimbursement(event: FormEvent) {
    event.preventDefault();
    const cents = dollarsToCents(claimAmount);
    if (cents === null) {
      setClaimErrors({ amount: "Enter a dollar amount greater than zero, such as 45.00." });
      return;
    }
    setSaving(true);
    setNotice("");
    const result = await portalRequest(
      `/api/portal/admin/managers/${managerId}/reimbursements`,
      {
        method: "POST",
        body: {
          date: claimDate,
          amountCents: cents,
          description: claimDescription,
          plate: claimPlate || null,
          status: "approved",
        },
      }
    );
    setSaving(false);
    if (!result.ok) {
      const fields = fieldsFrom(result.error);
      if (fields.amountCents) fields.amount = fields.amountCents;
      setClaimErrors(fields);
      setNotice("Could not record the reimbursement.");
      return;
    }
    setClaimErrors({});
    setClaimAmount("");
    setClaimDescription("");
    setClaimPlate("");
    if (claimDate.slice(0, 7) !== month) chooseMonth(claimDate.slice(0, 7));
    else setReloadToken((value) => value + 1);
    setNotice("Approved reimbursement recorded.");
  }

  async function removeRow(kind: "payouts" | "reimbursements", id: number) {
    const label = kind === "payouts" ? "payout" : "reimbursement";
    if (!window.confirm(`Delete this ${label} record?`)) return;
    setSaving(true);
    setNotice("");
    const result = await portalRequest(`/api/portal/admin/managers/${managerId}/${kind}/${id}`, { method: "DELETE" });
    setSaving(false);
    setNotice(result.ok ? `${label[0].toUpperCase()}${label.slice(1)} deleted.` : `Could not delete the ${label}.`);
    if (result.ok) setReloadToken((value) => value + 1);
  }

  if (missing) {
    return (
      <PortalShellBack title="Manager not found">
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-white/70">
          That manager is not in the portal.
        </p>
      </PortalShellBack>
    );
  }

  const monthReady = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
  const monthLabel = monthReady ? formatMonthLabel(month) : "this month";
  const manager = report?.manager;
  const balance = report?.balance;
  const carTotal = report?.earningsByCar.reduce(
    (sum, car) => ({
      tripCount: sum.tripCount + car.tripCount,
      incomeCents: sum.incomeCents + car.incomeCents,
      feeCents: sum.feeCents + car.feeCents,
      shareCents: sum.shareCents + car.shareCents,
    }),
    { tripCount: 0, incomeCents: 0, feeCents: 0, shareCents: 0 }
  );

  return (
    <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">Admin</p>
      <h1 className="mt-3 text-4xl font-bold text-white sm:text-5xl">{manager?.name ?? "Manager"}</h1>
      <div className="mt-4 max-w-2xl text-base leading-relaxed text-white/70">
        <p>
          Signed in as {email}.
          {manager ? (
            <>
              {" "}
              Share {manager.shareBps === null ? "not started" : bpsToPercentLabel(manager.shareBps)}. Login{" "}
              {manager.accountEmail ?? "not linked"}.
            </>
          ) : null}
        </p>
        {report ? (
          <p className="mt-2">
            {report.currentCars.length === 0
              ? "No current cars."
              : `Current cars: ${report.currentCars
                  .map((car) => `${car.year} ${car.make} ${car.model} (${car.licensePlate})`)
                  .join(", ")}.`}
          </p>
        ) : null}
      </div>
      <div className="mt-6">
        <AdminNav current="managers" onLogout={() => setReloadToken((value) => value + 1)} />
      </div>

      {loadError ? <PortalNotice>{loadError}</PortalNotice> : null}
      {notice ? <PortalNotice>{notice}</PortalNotice> : null}

      <div className="mt-10 max-w-xs">
        <PortalField id="manager-ledger-month" label="Month">
          <Input
            id="manager-ledger-month"
            type="month"
            value={monthReady ? month : ""}
            onChange={(event) => chooseMonth(event.target.value)}
            className={controlClass}
          />
        </PortalField>
      </div>
      {monthReady ? (
        <p className="mt-3 text-sm text-white/70">
          {monthLabel}. {report?.open ? "Month still open, figures may change." : "Month closed."}
        </p>
      ) : null}

      {report && balance ? (
        <>
          <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Tile label="Share earned" value={formatUsdFromCents(report.summary.shareCents)} valueClassName={moneyToneClass(report.summary.shareCents)} />
            <Tile label="Approved reimbursements" value={formatUsdFromCents(report.summary.reimbursementCents)} />
            <Tile label="Payouts recorded" value={formatUsdFromCents(report.summary.payoutCents)} />
            <Tile
              label="Balance owed"
              value={formatUsdFromCents(report.summary.owedCents)}
              valueClassName={moneyToneClass(report.summary.owedCents)}
              note={report.summary.overpaidCents > 0 ? `Overpaid ${formatUsdFromCents(report.summary.overpaidCents)}` : undefined}
            />
          </div>

          <section className="mt-14" aria-labelledby="earnings-by-car">
            <h2 id="earnings-by-car" className="text-2xl font-bold text-white">
              Earnings by car
            </h2>
            <div className="mt-4 overflow-x-auto rounded-xl ring-1 ring-white/10">
              <table className="w-full min-w-[40rem] text-left text-sm text-white">
                <caption className="sr-only">Share by car for {monthLabel}</caption>
                <thead className="bg-white/5">
                  <tr>
                    {["Car", "Trips", "Trip income", "Company fee", "Manager share"].map((label) => (
                      <th key={label} className={th}>
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.earningsByCar.length === 0 ? (
                    <tr>
                      <td colSpan={5} className={`${td} text-white/70`}>
                        No counted trips end this month.
                      </td>
                    </tr>
                  ) : null}
                  {report.earningsByCar.map((car) => (
                    <tr key={car.carId} className="border-t border-white/10">
                      <td className={td}>
                        {car.licensePlate ? (
                          <Link href={carAdminHref({ id: car.carId, licensePlate: car.licensePlate })} className="text-gold hover:underline">
                            {car.year} {car.make} {car.model} ({car.licensePlate})
                          </Link>
                        ) : (
                          `Car ${car.carId}`
                        )}
                      </td>
                      <td className={td}>{car.tripCount}</td>
                      <td className={td}>{formatUsdFromCents(car.incomeCents)}</td>
                      <td className={td}>{formatUsdFromCents(car.feeCents)}</td>
                      <td className={`px-3 py-2 align-top ${moneyToneClass(car.shareCents, "text-white/90")}`}>{formatUsdFromCents(car.shareCents)}</td>
                    </tr>
                  ))}
                  {carTotal && report.earningsByCar.length > 0 ? (
                    <tr className="border-t border-white/10 font-bold">
                      <td className={td}>Total</td>
                      <td className={td}>{carTotal.tripCount}</td>
                      <td className={td}>{formatUsdFromCents(carTotal.incomeCents)}</td>
                      <td className={td}>{formatUsdFromCents(carTotal.feeCents)}</td>
                      <td className={`px-3 py-2 align-top ${moneyToneClass(carTotal.shareCents, "text-white/90")}`}>{formatUsdFromCents(carTotal.shareCents)}</td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
          </section>

          <section className="mt-14" aria-labelledby="earnings-by-trip">
            <h2 id="earnings-by-trip" className="text-2xl font-bold text-white">
              Earnings by trip
            </h2>
            <div className="mt-4 overflow-x-auto rounded-xl ring-1 ring-white/10">
              <table className="w-full min-w-[56rem] text-left text-sm text-white">
                <caption className="sr-only">Counted trips ending in {monthLabel}</caption>
                <thead className="bg-white/5">
                  <tr>
                    {["Start", "End", "Car", "Platform", "Trip income", "Fee rate", "Company fee", "Delivery", "Share rate", "Share"].map(
                      (label) => (
                        <th key={label} className={th}>
                          {label}
                        </th>
                      )
                    )}
                  </tr>
                </thead>
                <tbody>
                  {report.earningsByTrip.length === 0 ? (
                    <tr>
                      <td colSpan={10} className={`${td} text-white/70`}>
                        No counted trips end this month.
                      </td>
                    </tr>
                  ) : null}
                  {report.earningsByTrip.map((trip) => (
                    <tr key={trip.tripId} className="border-t border-white/10">
                      <td className={td}>{trip.startDate}</td>
                      <td className={td}>{trip.endDate ?? `${trip.days} days`}</td>
                      <td className={td}>{trip.licensePlate ?? `Car ${trip.carId}`}</td>
                      <td className={`${td} uppercase`}>{trip.platform}</td>
                      <td className={td}>{formatUsdFromCents(trip.incomeCents)}</td>
                      <td className={td}>{bpsToPercentLabel(trip.feeRateBps)}</td>
                      <td className={td}>{formatUsdFromCents(trip.feeCents)}</td>
                      <td className={td}>{formatUsdFromCents(trip.deliveryCents)}</td>
                      <td className={td}>{bpsToPercentLabel(trip.shareBps)}</td>
                      <td className={`px-3 py-2 align-top ${moneyToneClass(trip.shareCents, "text-white/90")}`}>{formatUsdFromCents(trip.shareCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 max-w-3xl text-sm leading-relaxed text-white/70">{report.shareMath}</p>
          </section>

          <section className={`mt-14 ${card}`} aria-labelledby="reimbursements-title">
            <h2 id="reimbursements-title" className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
              Approved reimbursements for {monthLabel}
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-white/70">
              Managers cannot submit a claim from their own page yet. Record an approved reimbursement here. A later
              approval queue can add pending rows to this same list. Pending and declined rows do not change the balance
              owed. Whether a cost is also billed to the car owner does not change what this manager is owed.
            </p>
            <ul className="mt-4 divide-y divide-white/10 text-sm text-white">
              {report.reimbursements.length === 0 ? <li className="py-2 text-white/70">None recorded.</li> : null}
              {report.reimbursements.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                  <span>
                    {row.date} · {formatUsdFromCents(row.amountCents)} · {row.description}
                    {row.plate ? ` · ${row.plate}` : ""}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    className={secondaryButton}
                    disabled={saving}
                    onClick={() => removeRow("reimbursements", row.id)}
                  >
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
            {report.pendingReimbursements.length > 0 ? (
              <div className="mt-6">
                <h3 className="font-heading text-xs tracking-[0.16em] text-white/55 uppercase">Pending review</h3>
                <ul className="mt-2 divide-y divide-white/10 text-sm text-white/80">
                  {report.pendingReimbursements.map((row) => (
                    <li key={row.id} className="py-2">
                      {row.date} · {formatUsdFromCents(row.amountCents)} · {row.description} · {row.status}
                      {row.plate ? ` · ${row.plate}` : ""}. Not in the balance.
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            {report.ledgerReady ? (
              <form className="mt-6 grid gap-5 sm:grid-cols-2" onSubmit={recordReimbursement}>
                <PortalField id="claim-date" label="Date" error={claimErrors.date}>
                  <Input
                    id="claim-date"
                    type="date"
                    value={claimDate}
                    onChange={(event) => setClaimDate(event.target.value)}
                    className={controlClass}
                    required
                  />
                </PortalField>
                <PortalField id="claim-amount" label="Amount" error={claimErrors.amount}>
                  <Input
                    id="claim-amount"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="45.00"
                    value={claimAmount}
                    onChange={(event) => setClaimAmount(event.target.value)}
                    className={controlClass}
                    required
                  />
                </PortalField>
                <PortalField id="claim-description" label="Description" error={claimErrors.description}>
                  <Input
                    id="claim-description"
                    maxLength={200}
                    autoComplete="off"
                    placeholder="Oil change"
                    value={claimDescription}
                    onChange={(event) => setClaimDescription(event.target.value)}
                    className={controlClass}
                    required
                  />
                </PortalField>
                <PortalField id="claim-plate" label="Car (optional)" error={claimErrors.plate}>
                  <select
                    id="claim-plate"
                    value={claimPlate}
                    onChange={(event) => setClaimPlate(event.target.value)}
                    className={`${controlClass} rounded-lg border border-input bg-transparent px-2.5`}
                  >
                    <option value="">No car</option>
                    {report.carChoices.map((car) => (
                      <option key={car.id} value={car.licensePlate}>
                        {car.label}
                      </option>
                    ))}
                  </select>
                </PortalField>
                <div className="sm:col-span-2">
                  <Button type="submit" className={primaryButton} disabled={saving}>
                    Record reimbursement
                  </Button>
                </div>
              </form>
            ) : (
              <p className="mt-4 text-sm text-white/70">
                Recording is unavailable until the manager ledger migration is applied.
              </p>
            )}
          </section>

          <section className={`mt-10 ${card}`} aria-labelledby="payouts-title">
            {(report as ManagerLedgerJson & { w9Required?: boolean }).w9Required ? (
              <p className="mb-3 inline-flex rounded-md bg-gold/15 px-2 py-1 font-heading text-xs tracking-[0.14em] text-gold uppercase" data-w9-needed>
                W-9 needed
              </p>
            ) : null}
            <h2 id="payouts-title" className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
              Payouts for {monthLabel}
            </h2>
            <p className="mt-3 text-sm leading-relaxed text-white/70">
              One payout can cover share, a reimbursement, or both. Say which in the note. It counts in the month of
              the date, and it is not rewritten if a later trip import changes the fee.
            </p>
            <ul className="mt-4 divide-y divide-white/10 text-sm text-white">
              {report.payouts.length === 0 ? <li className="py-2 text-white/70">None recorded.</li> : null}
              {report.payouts.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                  <span>
                    {row.date} · {formatUsdFromCents(row.amountCents)}
                    {row.note ? ` · ${row.note}` : ""}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    className={secondaryButton}
                    disabled={saving}
                    onClick={() => removeRow("payouts", row.id)}
                  >
                    Delete
                  </Button>
                </li>
              ))}
            </ul>
            {report.ledgerReady ? (
              <form className="mt-6 grid gap-5 sm:grid-cols-3" onSubmit={recordPayout}>
                {notice ? (
                  <div className="sm:col-span-3">
                    <PortalNotice>{notice}</PortalNotice>
                  </div>
                ) : null}
                <PortalField id="payout-date" label="Paid on" error={payoutErrors.date}>
                  <Input
                    id="payout-date"
                    type="date"
                    value={paidDate}
                    onChange={(event) => setPaidDate(event.target.value)}
                    className={controlClass}
                    required
                  />
                </PortalField>
                <PortalField id="payout-amount" label="Amount" error={payoutErrors.amount}>
                  <Input
                    id="payout-amount"
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder={balance.owedCents > 0 ? (balance.owedCents / 100).toFixed(2) : "450.00"}
                    value={paidAmount}
                    onChange={(event) => setPaidAmount(event.target.value)}
                    className={controlClass}
                    required
                  />
                </PortalField>
                <PortalField id="payout-note" label="Note (optional)" error={payoutErrors.note}>
                  <Input
                    id="payout-note"
                    maxLength={80}
                    autoComplete="off"
                    placeholder="Share and reimbursement"
                    value={paidNote}
                    onChange={(event) => setPaidNote(event.target.value)}
                    className={controlClass}
                  />
                </PortalField>
                <W9PayoutOverrideFields
                  show={Boolean((report as ManagerLedgerJson & { w9Required?: boolean }).w9Required)}
                  checked={w9Override}
                  reason={w9OverrideReason}
                  error={payoutErrors.w9OverrideReason}
                  onChecked={setW9Override}
                  onReason={setW9OverrideReason}
                />
                <p className="text-xs text-white/60 sm:col-span-3">No bank, account, or Zelle details.</p>
                <div className="sm:col-span-3">
                  <Button type="submit" className={primaryButton} disabled={saving}>
                    Record payout
                  </Button>
                </div>
              </form>
            ) : null}
          </section>

          <section className={`mt-10 ${card}`} aria-labelledby="owed-title">
            <h2 id="owed-title" className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
              Balance owed · {monthLabel}
            </h2>
            <dl className="mt-4 text-sm text-white/85">
              <MoneyLine
                label={
                  balance.openingOwedCents < 0
                    ? "Opening balance (overpaid, carried in)"
                    : balance.openingOwedCents > 0
                      ? "Opening balance (unpaid from earlier months)"
                      : "Opening balance"
                }
                value={signed(balance.openingOwedCents)}
              />
              <MoneyLine label="Share earned this month" value={formatUsdFromCents(balance.shareCents)} toneClass={moneyToneClass(balance.shareCents, "")} />
              <MoneyLine label="Approved reimbursements this month" value={formatUsdFromCents(balance.reimbursementCents)} />
              <MoneyLine label="Closing" value={signed(balance.closingCents)} strong />
              <MoneyLine label="Payouts recorded this month" value={signed(-balance.payoutCents)} />
              <MoneyLine label="Ending balance, carried to next month" value={signed(balance.endingOwedCents)} strong toneClass={moneyToneClass(balance.endingOwedCents, "")} />
              <MoneyLine label="Balance owed" value={formatUsdFromCents(balance.owedCents)} strong toneClass={moneyToneClass(balance.owedCents, "")} />
            </dl>
            {balance.overpaidCents > 0 ? (
              <p className="mt-3 text-sm leading-relaxed text-white/70">
                The company overpaid by {formatUsdFromCents(balance.overpaidCents)}. That amount carries into the next
                month and comes out of later share and reimbursements.
              </p>
            ) : null}
          </section>
        </>
      ) : null}
    </div>
  );
}

function Tile({ label, value, note, valueClassName = "text-white" }: { label: string; value: string; note?: string; valueClassName?: string }) {
  return (
    <div className={card}>
      <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">{label}</p>
      <p className={`mt-2 text-2xl font-bold tabular-nums ${valueClassName}`}>{value}</p>
      {note ? <p className="mt-1 text-sm text-white/70">{note}</p> : null}
    </div>
  );
}

function PortalShellBack({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mx-auto max-w-6xl px-4 py-14 sm:px-6 sm:py-20">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">Admin</p>
      <h1 className="mt-3 text-4xl font-bold text-white sm:text-5xl">{title}</h1>
      {children}
      <div className="mt-6">
        <Link href="/admin/managers/" className="font-heading text-sm tracking-[0.16em] text-gold uppercase hover:text-white">
          Back
        </Link>
      </div>
    </div>
  );
}
