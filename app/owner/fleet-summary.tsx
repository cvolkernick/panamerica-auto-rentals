"use client";

import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { CarInsuranceBadge } from "@/components/portal/car-insurance-badge";
import { W9PayoutOverrideFields } from "@/components/portal/w9-payout-override";
import { PortalField, PortalNotice, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { FleetStatementJson } from "@/lib/portal/types";
import { utilizationDetail } from "@/lib/portal/utilization";
import { dollarsToCents, formatMonthLabel, formatUsdFromCents, todayEastern } from "@/lib/portal/ledger";
import { moneyToneClass } from "@/lib/portal/money-tone";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const compactButton =
  "h-9 border-white/25 bg-transparent px-3 font-heading text-xs tracking-[0.12em] text-white uppercase hover:bg-white/10 hover:text-white";
const controlClass = `${portalInputClass} w-full min-w-0 [color-scheme:dark]`;

function subscribeToNothing() {
  return () => {};
}

function useEasternToday(): string {
  return useSyncExternalStore(subscribeToNothing, () => todayEastern(), () => "");
}

function signed(cents: number): string {
  return cents < 0 ? `(${formatUsdFromCents(-cents)})` : formatUsdFromCents(cents);
}

type FleetPayoutRow = FleetStatementJson["payouts"]["all"][number];

/** Owner-level payouts that count through the selected month. No car column: one payout covers the fleet. */
function OwnerPayoutsTable({
  payouts,
  admin,
  saving,
  onDelete,
}: {
  payouts: FleetPayoutRow[];
  admin: boolean;
  saving: boolean;
  onDelete: (id: number) => void;
}) {
  const rows = [...payouts].sort((a, b) =>
    a.paidDate === b.paidDate ? a.id - b.id : a.paidDate < b.paidDate ? -1 : 1
  );
  return (
    <div className="mt-2 max-w-full min-w-0 overflow-x-auto rounded-xl ring-1 ring-white/10" data-owner-payouts-table>
      <table className="w-full min-w-[28rem] text-left text-sm text-white">
        <caption className="sr-only">Owner payouts through the selected month</caption>
        <thead className="bg-white/5 text-white/70">
          <tr>
            {["Paid on", "Period", "Amount", "Note"].map((heading, index) => (
              <th
                key={heading}
                className={`px-3 py-2 font-heading text-xs tracking-[0.12em] uppercase ${index === 2 ? "text-right" : ""}`}
              >
                {heading}
              </th>
            ))}
            {admin ? (
              <th className="px-3 py-2 font-heading text-xs tracking-[0.12em] uppercase" aria-label="Delete" />
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr className="border-t border-white/10">
              <td className="px-3 py-2 text-white/70" colSpan={admin ? 5 : 4}>
                None recorded.
              </td>
            </tr>
          ) : null}
          {rows.map((payout) => (
            <tr key={payout.id} className="border-t border-white/10 tabular-nums" data-owner-payout={payout.id}>
              <td className="whitespace-nowrap px-3 py-2">{payout.paidDate}</td>
              <td className="whitespace-nowrap px-3 py-2">{payout.periodMonth}</td>
              <td className="whitespace-nowrap px-3 py-2 text-right">{formatUsdFromCents(payout.amountCents)}</td>
              <td className="px-3 py-2 text-white/80">{payout.note ?? "—"}</td>
              {admin ? (
                <td className="whitespace-nowrap px-3 py-2 text-right">
                  <Button
                    type="button"
                    variant="outline"
                    className={compactButton}
                    disabled={saving}
                    onClick={() => onDelete(payout.id)}
                  >
                    Delete
                  </Button>
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function fleetPath(ownerId: number | null, month: string): string {
  return ownerId === null
    ? `/api/portal/fleet/statement?month=${month}`
    : `/api/portal/admin/owners/${ownerId}/fleet-statement?month=${month}`;
}

/**
 * One owner's cars added together for a month. `ownerId` is null on the owner's own page
 * (the session decides whose cars) and set when an admin looks at an owner.
 * Per-car statements stay separate: each row's numbers come from that car's own statement.
 */
export function FleetSummary({
  ownerId,
  onOpenCar,
}: {
  ownerId: number | null;
  onOpenCar?: (carId: number) => void;
}) {
  const today = useEasternToday();
  const [monthOverride, setMonthOverride] = useState<string | null>(null);
  const [data, setData] = useState<FleetStatementJson | null>(null);
  const [loadError, setLoadError] = useState("");
  const [reload, setReload] = useState(0);
  const [notice, setNotice] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [amount, setAmount] = useState("");
  const [paidDate, setPaidDate] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [w9Override, setW9Override] = useState(false);
  const [w9OverrideReason, setW9OverrideReason] = useState("");
  const [utilizationView, setUtilizationView] = useState<"lifetime" | "month">("lifetime");
  const admin = ownerId !== null;
  const month = monthOverride ?? (today ? today.slice(0, 7) : "");
  const monthReady = /^\d{4}-(0[1-9]|1[0-2])$/.test(month);

  useEffect(() => {
    if (!monthReady) return;
    let cancelled = false;
    (async () => {
      const result = await portalRequest<FleetStatementJson>(fleetPath(ownerId, month));
      if (cancelled) return;
      if (!result.ok || !result.data) {
        setLoadError("Could not load the fleet summary.");
        setData(null);
        return;
      }
      setLoadError("");
      setData(result.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [ownerId, month, monthReady, reload]);

  async function recordPayout(event: FormEvent) {
    event.preventDefault();
    const cents = dollarsToCents(amount);
    if (cents === null) {
      setErrors({ amount: "Enter a dollar amount greater than zero, such as 450.00." });
      return;
    }
    setSaving(true);
    setNotice("");
    const result = await portalRequest(`/api/portal/admin/owners/${ownerId}/payouts`, {
      method: "POST",
      body: {
        periodMonth: month,
        paidDate: paidDate ?? today,
        amountCents: cents,
        note,
        ...(w9Override ? { w9Override: true, w9OverrideReason } : {}),
      },
    });
    setSaving(false);
    if (!result.ok) {
      const fields = { ...(result.error?.fields ?? {}) };
      if (fields.amountCents) fields.amount = fields.amountCents;
      setErrors(fields);
      setNotice(
        result.error?.error === "w9_required"
          ? (result.error.reason ?? "A W-9 is required before this payout can be recorded.")
          : "Could not record the payout."
      );
      return;
    }
    setErrors({});
    setAmount("");
    setNote("");
    setW9Override(false);
    setW9OverrideReason("");
    setNotice("Payout recorded.");
    setReload((value) => value + 1);
  }

  async function removePayout(id: number) {
    if (!window.confirm("Delete this payout record?")) return;
    setSaving(true);
    setNotice("");
    const result = await portalRequest(`/api/portal/admin/owners/${ownerId}/payouts/${id}`, { method: "DELETE" });
    setSaving(false);
    setNotice(result.ok ? "Payout deleted." : "Could not delete the payout.");
    if (result.ok) setReload((value) => value + 1);
  }

  const monthLabel = monthReady ? formatMonthLabel(month) : "this month";
  const totals = data?.totals;
  const monthIsCurrent = monthReady && month === today.slice(0, 7);
  const fleetUtilization = data ? data.utilization[utilizationView] : null;

  return (
    <section className="min-w-0" aria-labelledby="fleet-summary-title">
      <h2 id="fleet-summary-title" className="text-2xl font-bold text-white">
        Fleet summary
      </h2>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-white/70">
        All cars together for the month. Each car&apos;s own statement stays separate under Each car. One payout
        is made for the net of all cars.
      </p>
      <div className="mt-6 max-w-xs">
        <PortalField id={`fleet-month-${ownerId ?? "me"}`} label="Month">
          <Input
            id={`fleet-month-${ownerId ?? "me"}`}
            type="month"
            value={month}
            onChange={(event) => setMonthOverride(event.target.value)}
            className={controlClass}
          />
        </PortalField>
      </div>
      {loadError ? <PortalNotice>{loadError}</PortalNotice> : null}
      {notice ? <PortalNotice>{notice}</PortalNotice> : null}

      {data && totals && fleetUtilization ? (
        <>
          <div className="mt-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" data-fleet-total>
            <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
              Total P&amp;L, all cars · {monthLabel}
              {data.open ? " (month open)" : ""}
            </p>
            <p className={`mt-2 text-4xl font-bold tabular-nums ${moneyToneClass(totals.ownerNetCents)}`} data-fleet-net>
              {signed(totals.ownerNetCents)}
            </p>
            <p className="mt-1 text-sm text-white/65">Owner net for the month, after expenses and the Panamerica share.</p>
            {data.promoApplied && data.promoWindow ? (
              <p className="mt-3 rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-xs text-gold" data-fleet-promo data-fleet-promo-30-days>
                50% off first 30 days · {data.promoWindow.startDate} to {data.promoWindow.lastDate} · applies to trip days
                in that window across all cars; trips that cross either end are prorated by day.
              </p>
            ) : data.promoApplied ? (
              <p className="mt-3 rounded-lg border border-gold/40 bg-gold/10 px-3 py-2 text-xs text-gold" data-fleet-promo>
                First-month promo applied · 50% off Panamerica management fees across all cars for {monthLabel}.
              </p>
            ) : null}
          </div>

          <div className="mt-4 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" data-fleet-utilization>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">Utilization, all cars</p>
              <div role="group" aria-label="Utilization window" className="flex gap-2">
                {(
                  [
                    ["lifetime", "Lifetime"],
                    ["month", monthIsCurrent ? "This month" : monthLabel],
                  ] as const
                ).map(([key, text]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={utilizationView === key}
                    onClick={() => setUtilizationView(key)}
                    className={`h-9 rounded-md px-4 font-heading text-xs tracking-[0.12em] uppercase ring-1 ${
                      utilizationView === key
                        ? "bg-gold text-navy ring-gold"
                        : "bg-transparent text-white ring-white/25 hover:bg-white/10"
                    }`}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>
            <p className="mt-2 text-4xl font-bold text-white tabular-nums" data-fleet-utilization-value>
              {fleetUtilization.percentLabel}
            </p>
            <p className="mt-1 text-sm text-white/65" data-fleet-utilization-label>
              {utilizationView === "lifetime"
                ? "Lifetime, since each car's ledger start"
                : monthIsCurrent
                  ? `${monthLabel} so far (through today)`
                  : `${monthLabel} only, not lifetime`}{" "}
              · {utilizationDetail(fleetUtilization)}
            </p>
            <p className="mt-1 text-xs text-white/55">
              Pooled: all booked car-days over all available car-days. Days before a car&apos;s ledger start and days after
              today do not count.
            </p>
          </div>

          {data.cars.length === 0 ? (
            <p className="mt-6 text-base text-white/70">No cars yet.</p>
          ) : (
            <>
              <ul className="mt-6 grid gap-3 sm:hidden" aria-label="Cars">
                {data.cars.map((row) => (
                  <li key={row.carId} className="rounded-xl bg-navy-mid p-4 ring-1 ring-white/10" data-fleet-car={row.carId}>
                    <p className="font-bold text-white">
                      {row.year} {row.make} {row.model}
                    </p>
                    <p className="text-xs text-white/55">Plate {row.licensePlate}</p>
                    <p className="mt-1.5">
                      <CarInsuranceBadge insuranceStatus={row.insuranceStatus} insuranceType={row.insuranceType} />
                    </p>
                    <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm text-white tabular-nums">
                      <dt className="text-white/70">Gross</dt>
                      <dd className="text-right">{formatUsdFromCents(row.grossCents)}</dd>
                      {(row.extraMileageCents ?? 0) !== 0 ? (
                        <>
                          <dt className="text-white/70">Extra mileage (100% to owner, no management fee)</dt>
                          <dd className="text-right">{formatUsdFromCents(row.extraMileageCents ?? 0)}</dd>
                        </>
                      ) : null}
                      <dt className="text-white/70">Expenses</dt>
                      <dd className="text-right">{signed(-row.expenseCents)}</dd>
                      <dt className="text-white/70">Panamerica share</dt>
                      <dd className="text-right">{signed(-row.panamericaShareCents)}</dd>
                      <dt className="border-t border-white/10 pt-1 font-bold">Owner net</dt>
                      <dd className={`border-t border-white/10 pt-1 text-right font-bold ${moneyToneClass(row.ownerNetCents)}`}>{signed(row.ownerNetCents)}</dd>
                    </dl>
                    {onOpenCar ? (
                      <button
                        type="button"
                        className="mt-3 font-heading text-xs tracking-[0.16em] text-gold uppercase hover:underline"
                        onClick={() => onOpenCar(row.carId)}
                      >
                        Open this car&apos;s statement
                      </button>
                    ) : null}
                  </li>
                ))}
                <li className="rounded-xl bg-navy-mid p-4 ring-2 ring-gold/60" data-fleet-total-row>
                  <p className="font-bold text-white">Fleet total</p>
                  <dl className="mt-3 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm font-bold text-white tabular-nums">
                    <dt>Gross</dt>
                    <dd className="text-right">{formatUsdFromCents(totals.grossCents)}</dd>
                    {(totals.extraMileageCents ?? 0) !== 0 ? (
                      <>
                        <dt>Extra mileage (100% to owner, no management fee)</dt>
                        <dd className="text-right">{formatUsdFromCents(totals.extraMileageCents ?? 0)}</dd>
                      </>
                    ) : null}
                    <dt>Expenses</dt>
                    <dd className="text-right">{signed(-totals.expenseCents)}</dd>
                    <dt>Panamerica share</dt>
                    <dd className="text-right">{signed(-totals.panamericaShareCents)}</dd>
                    <dt className="border-t border-white/10 pt-1">Owner net</dt>
                    <dd className={`border-t border-white/10 pt-1 text-right ${moneyToneClass(totals.ownerNetCents)}`}>{signed(totals.ownerNetCents)}</dd>
                  </dl>
                </li>
              </ul>

              <div className="mt-6 hidden overflow-x-auto rounded-xl ring-1 ring-white/10 sm:block">
                <table className="w-full text-left text-sm text-white">
                  <caption className="sr-only">Fleet summary for {monthLabel}</caption>
                  <thead className="bg-white/5 text-white/70">
                    <tr>
                      {["Car", "Gross", "Expenses", "Panamerica share", "Owner net"].map((heading, index) => (
                        <th
                          key={heading}
                          className={`px-3 py-2 font-heading text-xs tracking-[0.12em] uppercase ${index > 0 ? "text-right" : ""}`}
                        >
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.cars.map((row) => (
                      <tr key={row.carId} className="border-t border-white/10 tabular-nums" data-fleet-car={row.carId}>
                        <td className="px-3 py-2">
                          {onOpenCar ? (
                            <button
                              type="button"
                              className="text-left hover:text-gold hover:underline"
                              onClick={() => onOpenCar(row.carId)}
                            >
                              {row.year} {row.make} {row.model}
                            </button>
                          ) : (
                            <>
                              {row.year} {row.make} {row.model}
                            </>
                          )}
                          <span className="block text-xs text-white/55">Plate {row.licensePlate}</span>
                          <span className="mt-1 block">
                            <CarInsuranceBadge insuranceStatus={row.insuranceStatus} insuranceType={row.insuranceType} />
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          {formatUsdFromCents(row.grossCents)}
                          {(row.extraMileageCents ?? 0) !== 0 ? (
                            <span className="mt-0.5 block text-xs text-white/55">
                              Extra mileage {formatUsdFromCents(row.extraMileageCents ?? 0)} (100% to owner, no management fee)
                            </span>
                          ) : null}
                        </td>
                        <td className="px-3 py-2 text-right">{signed(-row.expenseCents)}</td>
                        <td className="px-3 py-2 text-right">{signed(-row.panamericaShareCents)}</td>
                        <td className={`px-3 py-2 text-right ${moneyToneClass(row.ownerNetCents)}`}>{signed(row.ownerNetCents)}</td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr className="border-t-2 border-gold/60 bg-white/5 font-bold tabular-nums" data-fleet-total-row>
                      <td className="px-3 py-3">Fleet total</td>
                      <td className="px-3 py-3 text-right">
                        {formatUsdFromCents(totals.grossCents)}
                        {(totals.extraMileageCents ?? 0) !== 0 ? (
                          <span className="mt-0.5 block text-xs font-normal text-white/55">
                            Extra mileage {formatUsdFromCents(totals.extraMileageCents ?? 0)} (100% to owner, no management fee)
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-3 text-right">{signed(-totals.expenseCents)}</td>
                      <td className="px-3 py-3 text-right">{signed(-totals.panamericaShareCents)}</td>
                      <td className={`px-3 py-3 text-right ${moneyToneClass(totals.ownerNetCents)}`}>{signed(totals.ownerNetCents)}</td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </>
          )}

          <div className="mt-8 min-w-0 max-w-full rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" data-fleet-payout>
            <h3 className="font-heading text-xs tracking-[0.16em] text-gold uppercase">Payout, all cars</h3>
            {admin && data.w9Required ? (
              <p className="mt-3 inline-flex rounded-md bg-gold/15 px-2 py-1 font-heading text-xs tracking-[0.14em] text-gold uppercase" data-w9-needed>
                W-9 needed
              </p>
            ) : null}
            <dl className="mt-4 grid gap-3 text-sm text-white tabular-nums">
              <div className="flex justify-between gap-4">
                <dt className="text-white/80">Fleet net through {monthLabel}</dt>
                <dd className={moneyToneClass(totals.netToDateCents)}>{signed(totals.netToDateCents)}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-white/80">Payouts made</dt>
                <dd>{signed(-data.payouts.throughMonthCents)}</dd>
              </div>
              <div className="flex justify-between gap-4 border-t border-white/10 pt-3 text-base font-bold" data-fleet-due>
                <dt>{data.balanceCents < 0 ? "Amount due (shortfall still being covered)" : "Net amount due, all cars"}</dt>
                <dd className={moneyToneClass(data.amountDueCents)}>{formatUsdFromCents(data.amountDueCents)}</dd>
              </div>
              {data.balanceCents < 0 ? (
                <div className="flex justify-between gap-4 text-white/70">
                  <dt>Shortfall carried forward</dt>
                  <dd className={moneyToneClass(data.balanceCents)}>{signed(data.balanceCents)}</dd>
                </div>
              ) : null}
            </dl>
            <h4 className="mt-6 font-heading text-xs tracking-[0.16em] text-white/55 uppercase">
              Payouts through {monthLabel}
            </h4>
            <OwnerPayoutsTable
              payouts={data.payouts.all.filter((payout) => payout.periodMonth <= data.month)}
              admin={admin}
              saving={saving}
              onDelete={removePayout}
            />

            {admin ? (
              data.month <= data.currentMonth ? (
                <form className="mt-5 grid gap-5 sm:grid-cols-3" onSubmit={recordPayout}>
                  {notice ? (
                    <div className="sm:col-span-3">
                      <PortalNotice>{notice}</PortalNotice>
                    </div>
                  ) : null}
                  <PortalField id={`fleet-payout-date-${ownerId}`} label="Paid on" error={errors.paidDate}>
                    <Input
                      id={`fleet-payout-date-${ownerId}`}
                      type="date"
                      value={paidDate ?? today}
                      onChange={(event) => setPaidDate(event.target.value)}
                      className={controlClass}
                      required
                    />
                  </PortalField>
                  <PortalField id={`fleet-payout-amount-${ownerId}`} label="Amount" error={errors.amount}>
                    <Input
                      id={`fleet-payout-amount-${ownerId}`}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder={data.amountDueCents > 0 ? (data.amountDueCents / 100).toFixed(2) : "450.00"}
                      value={amount}
                      onChange={(event) => setAmount(event.target.value)}
                      className={controlClass}
                      required
                    />
                  </PortalField>
                  <PortalField id={`fleet-payout-note-${ownerId}`} label="Note (optional)" error={errors.note}>
                    <Input
                      id={`fleet-payout-note-${ownerId}`}
                      maxLength={80}
                      autoComplete="off"
                      placeholder={`${monthLabel} payout`}
                      value={note}
                      onChange={(event) => setNote(event.target.value)}
                      className={controlClass}
                    />
                  </PortalField>
                  <W9PayoutOverrideFields
                    show={Boolean(data.w9Required)}
                    checked={w9Override}
                    reason={w9OverrideReason}
                    error={errors.w9OverrideReason}
                    onChecked={setW9Override}
                    onReason={setW9OverrideReason}
                  />
                  <p className="text-xs text-white/60 sm:col-span-3">
                    No bank, account, or Zelle details. A payout draws down the net of all this owner&apos;s cars.
                  </p>
                  <div className="sm:col-span-3">
                    <Button type="submit" className={primaryButton} disabled={saving}>
                      Record payout
                    </Button>
                  </div>
                </form>
              ) : (
                <p className="mt-3 text-sm text-white/70">Payouts can be recorded once the month starts.</p>
              )
            ) : null}
          </div>
          <p className="mt-4 max-w-2xl text-xs leading-relaxed text-white/60">
            Gross is counted rental income after the platform&apos;s own fees and any owner refunds. Panamerica share is the
            management fee, figured per trip before expenses. Owner net is gross minus expenses minus the Panamerica
            share. Each row equals that car&apos;s own statement.
          </p>
        </>
      ) : null}
    </section>
  );
}
