"use client";

/**
 * Admin car history and transfers (car history slice C). Visible UI change: Chris reviews the screenshots
 * before merge. Every write goes through the A2 routes and their dry run first:
 *   reconcile (dry run) -> review blockers / straddle warnings / closing snapshots -> confirm -> POST.
 * The effective date is a month start only (a month picker, sent as YYYY-MM-01). There is no override and
 * no waiver control: a blocked dry run lists what to fix (a payout, or an owner repayment) and nothing else.
 */
import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalField, PortalNotice, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { dollarsToCents, formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";
import {
  TRANSFER_ACTIONS,
  blockerDetail,
  canReverse,
  latestMonth,
  monthStartFromInput,
  repaymentNoteError,
  repaymentStatus,
  straddleTrips,
  type RepaymentLine,
  type TransferAction,
  type TransferPlanJson,
} from "@/lib/portal/transfer-ui";
import type { CarJson, OwnerJson, PortalErrorJson } from "@/lib/portal/types";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const controlClass = `${portalInputClass} w-full min-w-0 [color-scheme:dark]`;
const selectClass = `${controlClass} rounded-lg border border-input bg-transparent px-2.5`;
const card = "min-w-0 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";
const label = "font-heading text-xs tracking-[0.16em] text-white/55 uppercase";

type Segment = {
  id: number;
  ownerId: number;
  managerId: number | null;
  startDate: string;
  endDate: string | null;
  startKind: string;
  endKind: string | null;
  reason: string | null;
  endReason: string | null;
};

type SnapshotIndex = {
  id: number;
  role: "owner" | "manager";
  partyId: number;
  windowStart: string;
  windowEnd: string;
  closedThroughMonth: string;
  carNetCents: number;
  poolBalanceCents: number;
  sha256Verified: boolean;
};

export type CarHistoryJson = {
  car: { id: number; ownerId: number; status: string; retiredAt: string | null };
  segments: Segment[];
  snapshots: SnapshotIndex[];
};

type ManagerOption = { id: number; name: string };

const KIND_LABEL: Record<string, string> = {
  initial: "Added",
  backfill: "On record",
  owner_transfer: "Owner transfer",
  manager_transfer: "Manager transfer",
  reactivate: "Reactivated",
  retire: "Retired",
};

function fieldsOf(error: PortalErrorJson | null): Record<string, string> {
  return error?.fields ?? {};
}

function nameOf(list: { id: number; name: string }[], id: number | null, none: string): string {
  if (id === null) return none;
  return list.find((item) => item.id === id)?.name ?? `#${id}`;
}

function windowText(start: string, end: string | null): string {
  return end ? `${start} to before ${end}` : `${start} to now`;
}

/** Car status, owner/manager segments and the frozen closing snapshots. */
function HistoryPanel({
  history,
  owners,
  managers,
  exports,
}: {
  history: CarHistoryJson;
  owners: OwnerJson[];
  managers: ManagerOption[];
  exports?: React.ReactNode;
}) {
  const retired = history.car.status === "retired";
  return (
    <div className={card} data-car-history>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="flex flex-wrap items-center gap-3 text-base text-white">
          <span
            data-car-status={history.car.status}
            className={`rounded px-2 py-0.5 font-heading text-xs tracking-[0.16em] uppercase ${retired ? "bg-red/20 text-red" : "bg-green/15 text-green"}`}
          >
            {retired ? "Retired" : "Active"}
          </span>
          {retired && history.car.retiredAt ? <span className="text-white/70">since {history.car.retiredAt}</span> : null}
        </p>
        {exports}
      </div>
      <h3 className="mt-6 font-heading text-sm tracking-[0.16em] text-gold uppercase">Assignment history</h3>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[34rem] text-left text-sm">
          <thead className="text-xs text-white/50">
            <tr>
              <th scope="col" className="py-2 pr-3 font-normal">Window</th>
              <th scope="col" className="px-3 py-2 font-normal">Owner</th>
              <th scope="col" className="px-3 py-2 font-normal">Manager</th>
              <th scope="col" className="py-2 pl-3 font-normal">How it started / ended</th>
            </tr>
          </thead>
          <tbody>
            {history.segments.map((s) => (
              <tr key={s.id} data-segment-row className="border-t border-white/5 align-top text-white/85">
                <td className="py-2.5 pr-3 whitespace-nowrap">{windowText(s.startDate, s.endDate)}</td>
                <td className="px-3 py-2.5">{nameOf(owners, s.ownerId, "Owner")}</td>
                <td className="px-3 py-2.5">{nameOf(managers, s.managerId, "No manager")}</td>
                <td className="py-2.5 pl-3 text-white/70">
                  {KIND_LABEL[s.startKind] ?? s.startKind}
                  {s.endKind ? ` · ${KIND_LABEL[s.endKind] ?? s.endKind}` : ""}
                  {s.endReason ? <span className="block text-xs text-white/50">{s.endReason}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3 className="mt-6 font-heading text-sm tracking-[0.16em] text-gold uppercase">Closing snapshots</h3>
      {history.snapshots.length === 0 ? (
        <p className="mt-3 text-sm text-white/60">None yet. A transfer or retirement freezes one per outgoing party.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[38rem] text-left text-sm">
            <thead className="text-xs text-white/50">
              <tr>
                <th scope="col" className="py-2 pr-3 font-normal">Party</th>
                <th scope="col" className="px-3 py-2 font-normal">Window</th>
                <th scope="col" className="px-3 py-2 font-normal">Closed through</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Car net</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Balance</th>
                <th scope="col" className="py-2 pl-3 font-normal">Integrity</th>
              </tr>
            </thead>
            <tbody>
              {history.snapshots.map((s) => (
                <tr key={s.id} data-snapshot-row className="border-t border-white/5 text-white/85">
                  <td className="py-2.5 pr-3">
                    {s.role === "owner" ? nameOf(owners, s.partyId, "Owner") : nameOf(managers, s.partyId, "Manager")}
                    <span className="block text-xs text-white/50">{s.role === "owner" ? "Owner" : "Manager"}</span>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">{windowText(s.windowStart, s.windowEnd)}</td>
                  <td className="px-3 py-2.5">{formatMonthLabel(s.closedThroughMonth)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{formatUsdFromCents(s.carNetCents)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{formatUsdFromCents(s.poolBalanceCents)}</td>
                  <td className="py-2.5 pl-3">
                    <span className={`rounded px-2 py-0.5 text-xs ${s.sha256Verified ? "bg-green/15 text-green" : "bg-red/20 text-red"}`}>
                      {s.sha256Verified ? "sha256 verified" : "sha256 mismatch"}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function PlanResult({
  plan,
  owners,
  managers,
}: {
  plan: TransferPlanJson;
  owners: OwnerJson[];
  managers: ManagerOption[];
}) {
  const blocked = plan.blockers.length > 0;
  return (
    <div className="mt-6 grid gap-4" data-plan-result={blocked ? "blocked" : "clear"}>
      {blocked ? (
        <div className="rounded-lg bg-red/10 p-4 ring-1 ring-red/40" role="alert" data-blockers>
          <p className="font-heading text-sm tracking-[0.16em] text-red uppercase">
            Blocked: {plan.blockers.length} {plan.blockers.length === 1 ? "item" : "items"} to fix first
          </p>
          <ul className="mt-3 grid gap-2 text-sm text-white/85">
            {plan.blockers.map((b) => {
              const detail = blockerDetail(b);
              return (
                <li key={b.code} data-blocker={b.code}>
                  {b.message}
                  {detail ? <span className="block text-white/60">{detail}</span> : null}
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-xs text-white/55">
            There is no override. Fix each item (record the payout, or record the owner repayment below), then run the dry run again.
          </p>
        </div>
      ) : (
        <div className="rounded-lg bg-green/10 p-4 ring-1 ring-green/40" data-clear>
          <p className="font-heading text-sm tracking-[0.16em] text-green uppercase">Dry run clear</p>
          <p className="mt-2 text-sm text-white/80">
            Effective {plan.date}. The books close through {formatMonthLabel(plan.closedThroughMonth)}; the outgoing balances are $0.
          </p>
        </div>
      )}
      {plan.warnings.map((w) => (
        <div key={w.code} className="rounded-lg bg-gold/10 p-4 ring-1 ring-gold/40" data-warning={w.code}>
          <p className="font-heading text-sm tracking-[0.16em] text-gold uppercase">Warning: trips straddle the date</p>
          <p className="mt-2 text-sm text-white/80">{w.message}</p>
          <ul className="mt-2 grid gap-1 text-sm text-white/70">
            {straddleTrips(w).map((t) => (
              <li key={t.id}>
                {t.externalTripId} · {t.startDate} to {t.endDate ?? "open"} · {t.status}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs text-white/55">A warning does not block.</p>
        </div>
      ))}
      {plan.snapshots.length > 0 ? (
        <div className="rounded-lg bg-white/5 p-4 ring-1 ring-white/10" data-planned-snapshots>
          <p className={label}>Closing snapshots this will freeze</p>
          <ul className="mt-3 grid gap-2 text-sm text-white/85">
            {plan.snapshots.map((s) => (
              <li key={`${s.role}-${s.partyId}`}>
                {s.role === "owner" ? `${nameOf(owners, s.partyId, "Owner")} (owner)` : `${nameOf(managers, s.partyId, "Manager")} (manager)`}
                {" · "}
                {windowText(s.windowStart, s.windowEnd)} · car net {formatUsdFromCents(s.carNetCents)} · balance{" "}
                {formatUsdFromCents(s.poolBalanceCents)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/** Dry run, then confirm, for transfer-owner / transfer-manager / retire. */
function TransferPanel({
  car,
  history,
  owners,
  managers,
  today,
  onDone,
}: {
  car: CarJson;
  history: CarHistoryJson;
  owners: OwnerJson[];
  managers: ManagerOption[];
  today: string;
  onDone: (message: string) => void;
}) {
  const [action, setAction] = useState<TransferAction>("transfer-owner");
  const [month, setMonth] = useState(latestMonth(today));
  const [ownerId, setOwnerId] = useState("");
  const [managerId, setManagerId] = useState("");
  const [reason, setReason] = useState("");
  const [plan, setPlan] = useState<TransferPlanJson | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const retired = history.car.status === "retired";
  const openSegment = history.segments.find((s) => s.endDate === null) ?? null;
  const currentManagerId = openSegment?.managerId ?? null;

  function reset() {
    setPlan(null);
    setConfirming(false);
    setNotice("");
  }

  function body(): Record<string, unknown> | null {
    const date = monthStartFromInput(month);
    const next: Record<string, string> = {};
    if (!date) next.date = "Pick a month. The change takes effect on the 1st.";
    if (action === "transfer-owner" && !ownerId) next.ownerId = "Choose the new owner.";
    if (action === "transfer-manager" && managerId === "") next.managerId = "Choose the new manager, or No manager.";
    setErrors(next);
    if (Object.keys(next).length > 0 || !date) return null;
    const value: Record<string, unknown> = { date };
    if (action === "transfer-owner") value.ownerId = Number(ownerId);
    if (action === "transfer-manager") value.managerId = managerId === "none" ? null : Number(managerId);
    if (reason.trim()) value.reason = reason.trim();
    return value;
  }

  async function dryRun(event: FormEvent) {
    event.preventDefault();
    reset();
    const value = body();
    if (!value) return;
    const query = new URLSearchParams({ action, date: String(value.date) });
    if (action === "transfer-owner") query.set("ownerId", String(value.ownerId));
    if (action === "transfer-manager") query.set("managerId", value.managerId === null ? "none" : String(value.managerId));
    setBusy(true);
    const result = await portalRequest<TransferPlanJson>(`/api/portal/admin/cars/${car.id}/reconcile?${query}`);
    setBusy(false);
    if (!result.ok || !result.data) {
      setErrors(fieldsOf(result.error));
      setNotice(result.error?.reason === "migration_pending" ? "Car history is not set up yet." : "Could not run the dry run.");
      return;
    }
    setPlan(result.data);
  }

  async function confirm() {
    const value = body();
    if (!value) return;
    setBusy(true);
    const result = await portalRequest<TransferPlanJson>(`/api/portal/admin/cars/${car.id}/${action}`, { method: "POST", body: value });
    setBusy(false);
    setConfirming(false);
    if (result.status === 409 && result.error && "blockers" in result.error) {
      // Something changed since the dry run: show the fresh blocker list. Still no override.
      setPlan(result.error as unknown as TransferPlanJson);
      return;
    }
    if (!result.ok || !result.data) {
      setErrors(fieldsOf(result.error));
      setNotice("Could not complete it. Nothing was changed. Run the dry run again.");
      return;
    }
    setPlan(null);
    setReason("");
    onDone(
      action === "retire"
        ? `Retired effective ${value.date}.`
        : action === "transfer-owner"
          ? `Owner transferred effective ${value.date}.`
          : `Manager transferred effective ${value.date}.`
    );
  }

  const actionLabel = TRANSFER_ACTIONS.find((a) => a.value === action);
  const summary =
    action === "transfer-owner"
      ? `Move this car from ${nameOf(owners, car.ownerId, "the current owner")} to ${nameOf(owners, Number(ownerId) || null, "the new owner")}`
      : action === "transfer-manager"
        ? `Move this car from ${nameOf(managers, currentManagerId, "no manager")} to ${managerId === "none" ? "no manager" : nameOf(managers, Number(managerId) || null, "the new manager")}`
        : "Retire this car";

  if (retired) {
    return (
      <div className={card}>
        <p className="text-base text-white/80">This car is retired. Its history stays read-only. Reactivation is not available yet.</p>
      </div>
    );
  }

  return (
    <form className={`${card} grid gap-5`} onSubmit={dryRun} data-transfer-form>
      <fieldset className="grid gap-2">
        <legend className="font-heading tracking-[0.12em] text-white/80 uppercase">Change</legend>
        <div className="flex flex-wrap gap-2" role="radiogroup">
          {TRANSFER_ACTIONS.map((a) => (
            <label
              key={a.value}
              className={`cursor-pointer rounded-lg px-4 py-2 text-sm ring-1 ${action === a.value ? "bg-white/10 text-white ring-gold" : "text-white/70 ring-white/20"}`}
            >
              <input
                type="radio"
                name="transfer-action"
                value={a.value}
                checked={action === a.value}
                onChange={() => {
                  setAction(a.value);
                  reset();
                }}
                className="sr-only"
              />
              {a.label}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid items-start gap-5 md:grid-cols-2">
        <PortalField id="transfer-month" label="Effective month" error={errors.date}>
          <Input
            id="transfer-month"
            type="month"
            value={month}
            max={latestMonth(today)}
            onChange={(e) => {
              setMonth(e.target.value);
              reset();
            }}
            className={controlClass}
          />
          <p className="text-xs text-white/55">
            Takes effect on the 1st{monthStartFromInput(month) ? ` (${monthStartFromInput(month)})` : ""}. Month starts only; the books close through the month before.
          </p>
        </PortalField>
        {action === "transfer-owner" ? (
          <PortalField id="transfer-owner" label="New owner" error={errors.ownerId}>
            <select
              id="transfer-owner"
              value={ownerId}
              onChange={(e) => {
                setOwnerId(e.target.value);
                reset();
              }}
              className={selectClass}
            >
              <option value="">Choose an owner</option>
              {owners
                .filter((o) => o.id !== car.ownerId)
                .map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
            </select>
          </PortalField>
        ) : null}
        {action === "transfer-manager" ? (
          <PortalField id="transfer-manager" label="New manager" error={errors.managerId}>
            <select
              id="transfer-manager"
              value={managerId}
              onChange={(e) => {
                setManagerId(e.target.value);
                reset();
              }}
              className={selectClass}
            >
              <option value="">Choose a manager</option>
              <option value="none">No manager</option>
              {managers
                .filter((m) => m.id !== currentManagerId)
                .map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
            </select>
          </PortalField>
        ) : null}
      </div>
      <PortalField id="transfer-reason" label="Reason (optional)" error={errors.reason}>
        <Input
          id="transfer-reason"
          value={reason}
          maxLength={200}
          onChange={(e) => {
            setReason(e.target.value);
            reset();
          }}
          className={controlClass}
        />
      </PortalField>
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="outline" className={secondaryButton} disabled={busy}>
          Run dry run
        </Button>
        {plan && plan.ok && !confirming ? (
          <Button type="button" className={primaryButton} onClick={() => setConfirming(true)} disabled={busy}>
            Review and confirm
          </Button>
        ) : null}
      </div>
      {notice ? <PortalNotice>{notice}</PortalNotice> : null}
      {plan ? <PlanResult plan={plan} owners={owners} managers={managers} /> : null}
      {plan && plan.ok && confirming ? (
        <div className="rounded-lg bg-white/5 p-5 ring-1 ring-gold/50" data-confirm role="dialog" aria-labelledby="transfer-confirm-title">
          <p id="transfer-confirm-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
            {actionLabel?.confirm}
          </p>
          <p className="mt-3 text-base text-white">
            {summary}, effective {plan.date}.
          </p>
          <p className="mt-2 text-sm text-white/70">
            The books close through {formatMonthLabel(plan.closedThroughMonth)} and {plan.snapshots.length} closing{" "}
            {plan.snapshots.length === 1 ? "snapshot is" : "snapshots are"} frozen. The outgoing party keeps read-only access to
            their own window. This is recorded permanently and cannot be edited.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button type="button" className={primaryButton} onClick={confirm} disabled={busy}>
              {actionLabel?.confirm}
            </Button>
            <Button type="button" variant="outline" className={secondaryButton} onClick={() => setConfirming(false)} disabled={busy}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </form>
  );
}

type RepaymentList = { repayments: RepaymentLine[]; totalCents: number };

/** Owner repayments received: list, record, and reverse (a new negative entry). Never edited or deleted. */
function RepaymentsPanel({
  car,
  history,
  owners,
  today,
  onChanged,
}: {
  car: CarJson;
  history: CarHistoryJson;
  owners: OwnerJson[];
  today: string;
  onChanged: () => void;
}) {
  const heldBy = Array.from(new Set([car.ownerId, ...history.segments.map((s) => s.ownerId)]));
  const [ownerId, setOwnerId] = useState(car.ownerId);
  const [list, setList] = useState<RepaymentList | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [amount, setAmount] = useState("");
  const [receivedDate, setReceivedDate] = useState(today);
  const [note, setNote] = useState("");
  const [tieToCar, setTieToCar] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [reversing, setReversing] = useState<number | null>(null);
  const [reverseNote, setReverseNote] = useState("");
  const [reverseError, setReverseError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<RepaymentList>(`/api/portal/admin/owners/${ownerId}/repayments`);
      if (cancelled) return;
      setFailed(!result.ok || !result.data);
      setList(result.ok && result.data ? result.data : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [ownerId, reload]);

  async function record(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    const cents = dollarsToCents(amount);
    const next: Record<string, string> = {};
    if (cents === null) next.amountCents = "Enter the amount received, greater than zero.";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedDate) || receivedDate > today) next.receivedDate = "Use the date it was received (not in the future).";
    const noteError = repaymentNoteError(note);
    if (noteError) next.methodNote = noteError;
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    const result = await portalRequest(`/api/portal/admin/owners/${ownerId}/repayments`, {
      method: "POST",
      body: { amountCents: cents, receivedDate, methodNote: note.trim(), carId: tieToCar ? car.id : null },
    });
    setBusy(false);
    if (!result.ok) {
      setErrors(fieldsOf(result.error));
      setNotice("Could not record the repayment.");
      return;
    }
    setAmount("");
    setNote("");
    setNotice("Repayment recorded.");
    setReload((v) => v + 1);
    onChanged();
  }

  async function reverse(line: RepaymentLine) {
    const noteError = repaymentNoteError(reverseNote);
    if (noteError) {
      setReverseError(noteError);
      return;
    }
    setBusy(true);
    const result = await portalRequest(`/api/portal/admin/owners/${ownerId}/repayments/${line.id}/reverse`, {
      method: "POST",
      body: { methodNote: reverseNote.trim() },
    });
    setBusy(false);
    if (!result.ok) {
      setReverseError(result.error?.reason === "already_reversed" ? "Already reversed." : "Could not reverse it.");
      return;
    }
    setReversing(null);
    setReverseNote("");
    setReverseError("");
    setNotice(`Repayment #${line.id} reversed with a new entry.`);
    setReload((v) => v + 1);
    onChanged();
  }

  return (
    <div className={card} data-repayments>
      <p className="max-w-3xl text-sm leading-relaxed text-white/70">
        An owner shortfall clears only when the owner pays it back. Each payment is one permanent entry; a mistake is
        corrected by a reversal entry, never an edit or delete.
      </p>
      {heldBy.length > 1 ? (
        <div className="mt-5 max-w-sm">
          <PortalField id="repayment-owner" label="Owner">
            <select
              id="repayment-owner"
              value={ownerId}
              onChange={(e) => {
                setOwnerId(Number(e.target.value));
                setReversing(null);
                setNotice("");
              }}
              className={selectClass}
            >
              {heldBy.map((id) => (
                <option key={id} value={id}>
                  {nameOf(owners, id, "Owner")}
                  {id === car.ownerId ? " (current)" : ""}
                </option>
              ))}
            </select>
          </PortalField>
        </div>
      ) : null}
      {notice ? <PortalNotice>{notice}</PortalNotice> : null}
      {failed ? <PortalNotice>Could not load the repayments.</PortalNotice> : null}
      {list ? (
        list.repayments.length === 0 ? (
          <p className="mt-5 text-sm text-white/60">No repayments recorded for {nameOf(owners, ownerId, "this owner")}.</p>
        ) : (
          <div className="mt-5 overflow-x-auto">
            <table className="w-full min-w-[40rem] text-left text-sm">
              <thead className="text-xs text-white/50">
                <tr>
                  <th scope="col" className="py-2 pr-3 font-normal">#</th>
                  <th scope="col" className="px-3 py-2 font-normal">Received</th>
                  <th scope="col" className="px-3 py-2 text-right font-normal">Amount</th>
                  <th scope="col" className="px-3 py-2 font-normal">How paid</th>
                  <th scope="col" className="px-3 py-2 font-normal">Status</th>
                  <th scope="col" className="py-2 pl-3 font-normal">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {list.repayments.map((line) => (
                  <tr key={line.id} data-repayment-row={line.kind} className="border-t border-white/5 align-top text-white/85">
                    <td className="py-2.5 pr-3 text-white/60">{line.id}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap">{line.receivedDate}</td>
                    <td className={`px-3 py-2.5 text-right tabular-nums ${line.amountCents < 0 ? "text-red" : ""}`}>
                      {formatUsdFromCents(line.amountCents)}
                    </td>
                    <td className="px-3 py-2.5">{line.methodNote}</td>
                    <td className="px-3 py-2.5">
                      <span className={`rounded px-2 py-0.5 text-xs ${line.reversed || line.kind === "owner_repayment_reversal" ? "bg-white/10 text-white/70" : "bg-green/15 text-green"}`}>
                        {repaymentStatus(line)}
                      </span>
                    </td>
                    <td className="py-2.5 pl-3">
                      {canReverse(line) && reversing !== line.id ? (
                        <button
                          type="button"
                          className="text-xs text-gold hover:underline"
                          onClick={() => {
                            setReversing(line.id);
                            setReverseNote("");
                            setReverseError("");
                          }}
                        >
                          Reverse
                        </button>
                      ) : null}
                      {reversing === line.id ? (
                        <div className="grid min-w-56 gap-2" data-reverse-form>
                          <label htmlFor={`reverse-${line.id}`} className="text-xs text-white/70">
                            Why it is reversed (required)
                          </label>
                          <Input
                            id={`reverse-${line.id}`}
                            value={reverseNote}
                            maxLength={120}
                            onChange={(e) => setReverseNote(e.target.value)}
                            className={controlClass}
                          />
                          {reverseError ? <p className="text-xs text-white/80">{reverseError}</p> : null}
                          <p className="text-xs text-white/55">Adds a {formatUsdFromCents(-line.amountCents)} entry. The original stays on record.</p>
                          <div className="flex gap-3">
                            <button type="button" className="text-xs text-red hover:underline" onClick={() => reverse(line)} disabled={busy}>
                              Confirm reversal
                            </button>
                            <button type="button" className="text-xs text-white/70 hover:underline" onClick={() => setReversing(null)}>
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-white/15 text-white">
                  <td colSpan={2} className="py-2.5 pr-3 text-xs text-white/60">Net repaid</td>
                  <td className="px-3 py-2.5 text-right font-bold tabular-nums">{formatUsdFromCents(list.totalCents)}</td>
                  <td colSpan={3} />
                </tr>
              </tfoot>
            </table>
          </div>
        )
      ) : null}
      <form className="mt-6 grid gap-5 md:grid-cols-2" onSubmit={record} data-repayment-form>
        <PortalField id="repayment-amount" label="Amount received" error={errors.amountCents}>
          <Input id="repayment-amount" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} className={controlClass} />
        </PortalField>
        <PortalField id="repayment-date" label="Received on" error={errors.receivedDate}>
          <Input id="repayment-date" type="date" value={receivedDate} max={today} onChange={(e) => setReceivedDate(e.target.value)} className={controlClass} />
        </PortalField>
        <PortalField id="repayment-note" label="How it was paid" error={errors.methodNote}>
          <Input
            id="repayment-note"
            placeholder="Zelle, check, cash"
            value={note}
            maxLength={120}
            onChange={(e) => setNote(e.target.value)}
            className={controlClass}
          />
        </PortalField>
        <label className="flex items-center gap-3 self-end pb-3 text-sm text-white/80">
          <input type="checkbox" checked={tieToCar} onChange={(e) => setTieToCar(e.target.checked)} />
          Tie to this car
        </label>
        <div className="md:col-span-2">
          <Button type="submit" className={primaryButton} disabled={busy}>
            Record repayment
          </Button>
        </div>
      </form>
    </div>
  );
}

/** The whole section on the admin car page. */
export function CarTransfers({
  car,
  owners,
  today,
  onCarChanged,
  exportsFor,
}: {
  car: CarJson;
  owners: OwnerJson[];
  today: string;
  onCarChanged: () => void;
  exportsFor?: (history: CarHistoryJson) => React.ReactNode;
}) {
  const [history, setHistory] = useState<CarHistoryJson | null>(null);
  const [managers, setManagers] = useState<ManagerOption[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "pending" | "error">("loading");
  const [reload, setReload] = useState(0);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [h, m] = await Promise.all([
        portalRequest<CarHistoryJson>(`/api/portal/admin/cars/${car.id}/history`),
        portalRequest<{ managers: ManagerOption[] }>("/api/portal/admin/managers"),
      ]);
      if (cancelled) return;
      if (h.status === 409) {
        setState("pending");
        return;
      }
      if (!h.ok || !h.data) {
        setState("error");
        return;
      }
      setHistory(h.data);
      setManagers((m.data?.managers ?? []).map((x) => ({ id: Number(x.id), name: x.name })));
      setState("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, [car.id, reload]);

  return (
    <section className="mt-14" aria-labelledby="car-transfers-title" data-car-transfers>
      <h2 id="car-transfers-title" className="text-2xl font-bold text-white">
        Ownership, transfers and retirement
      </h2>
      {message ? <PortalNotice>{message}</PortalNotice> : null}
      {state === "loading" ? <PortalNotice>Loading.</PortalNotice> : null}
      {state === "pending" ? <PortalNotice>Car history is not set up on this database yet.</PortalNotice> : null}
      {state === "error" ? <PortalNotice>Could not load the car history.</PortalNotice> : null}
      {history && today ? (
        <div className="mt-8 grid min-w-0 grid-cols-1 gap-6">
          <HistoryPanel history={history} owners={owners} managers={managers} exports={exportsFor?.(history)} />
          <h3 className="text-xl font-bold text-white">Transfer or retire</h3>
          <TransferPanel
            key={`${history.segments.length}-${history.car.status}`}
            car={car}
            history={history}
            owners={owners}
            managers={managers}
            today={today}
            onDone={(text) => {
              setMessage(text);
              setReload((v) => v + 1);
              onCarChanged();
            }}
          />
          <h3 className="text-xl font-bold text-white">Owner repayments</h3>
          <RepaymentsPanel car={car} history={history} owners={owners} today={today} onChanged={() => setMessage("")} />
        </div>
      ) : null}
    </section>
  );
}
