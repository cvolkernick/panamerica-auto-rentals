"use client";

import { useCallback, useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import {
  OWNER_APPROVAL_LABELS,
  categoryLabel,
  ownerApprovalBadgeClass,
  validateDeclineReasonInput,
} from "@/lib/portal/maintenance-display";
import type {
  OwnerMaintenanceApprovalJson,
  OwnerMaintenanceApprovalListJson,
} from "@/lib/portal/types";

function OwnerQuoteFiles({ item }: { item: OwnerMaintenanceApprovalJson }) {
  const files = item.files ?? [];
  if (files.length === 0) return null;
  return (
    <div className="mt-3 grid gap-1" data-owner-approval-files={item.id}>
      <p className="font-heading text-[0.65rem] tracking-[0.16em] text-white/55 uppercase">Quotes &amp; documents</p>
      <ul className="grid gap-1">
        {files.map((file) => (
          <li key={file.id} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="rounded-full bg-gold/20 px-2 py-0.5 text-xs font-medium text-gold capitalize">{file.documentKind}</span>
            <a
              className="text-white underline decoration-white/40 hover:decoration-white"
              href={file.fileUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {file.name}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

const primaryButton =
  "h-10 bg-gold px-4 font-heading text-xs font-bold tracking-[0.16em] text-navy uppercase hover:bg-gold/90";
const secondaryButton =
  "h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "America/New_York",
  });
}

export function OwnerMaintenanceApprovalsView({
  data,
  compact = false,
  busyId = null,
  error = "",
  notice = "",
  onApprove,
  onDecline,
}: {
  data: OwnerMaintenanceApprovalListJson;
  compact?: boolean;
  busyId?: number | null;
  error?: string;
  notice?: string;
  onApprove: (itemId: number) => void;
  onDecline: (itemId: number, reason: string) => void;
}) {
  const [decliningId, setDecliningId] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState("");

  if (compact && data.pending.length === 0) return null;

  function openDecline(itemId: number) {
    setDecliningId(itemId);
    setReason("");
    setReasonError("");
  }

  function submitDecline(itemId: number) {
    const err = validateDeclineReasonInput(reason);
    if (err) {
      setReasonError(err);
      return;
    }
    setReasonError("");
    onDecline(itemId, reason.trim());
    setDecliningId(null);
    setReason("");
  }

  return (
    <section
      aria-labelledby="owner-pending-approvals-title"
      data-owner-maintenance-approvals
      className={compact ? "mb-6 rounded-xl bg-navy-mid p-5 ring-1 ring-gold/30 sm:p-6" : "mt-6 grid gap-6"}
    >
      <div className={compact ? "" : "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6"}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <p className="font-heading text-[0.68rem] tracking-[0.22em] text-gold uppercase">
              Pending approvals
            </p>
            <h2 id="owner-pending-approvals-title" className="mt-1 text-xl font-bold text-white">
              Maintenance estimates over {formatUsdFromCents(data.thresholdCents)}
            </h2>
          </div>
          <span
            data-pending-approval-count
            className="rounded-full bg-gold/20 px-3 py-1 font-heading text-xs font-semibold tracking-[0.14em] text-gold uppercase"
          >
            {data.pending.length} pending
          </span>
        </div>

        <p className="mt-2 text-sm text-white/65">
          Approve an estimate to coordinate payment with Panamerica and release the vehicle for service, or decline with a reason for your fleet manager.
        </p>

        {error ? (
          <p role="alert" className="mt-4 rounded-lg bg-red/20 px-3 py-2 text-sm text-white ring-1 ring-red/40">
            {error}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="mt-4 rounded-lg bg-emerald-500/15 px-3 py-2 text-sm text-emerald-200 ring-1 ring-emerald-400/30">
            {notice}
          </p>
        ) : null}

        {data.pending.length === 0 ? (
          <p className="mt-5 text-sm text-white/70" data-no-pending-approvals>
            No maintenance estimates are waiting on your approval right now.
          </p>
        ) : (
          <ul className="mt-5 grid gap-4" data-pending-approval-list>
            {data.pending.map((item) => {
              const isDeclining = decliningId === item.id;
              const busy = busyId === item.id;
              return (
                <li
                  key={item.id}
                  data-owner-approval-row={item.id}
                  className="rounded-lg bg-white/5 p-4 ring-1 ring-white/10"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold tracking-[0.14em] text-gold uppercase">
                        {item.carLabel}
                      </p>
                      <h3 className="mt-1 text-lg font-bold text-white">{item.title}</h3>
                      <p className="mt-1 flex flex-wrap gap-2 text-xs text-white/75">
                        <span className="rounded-full bg-white/10 px-2 py-0.5 uppercase">{item.priority}</span>
                        <span className="rounded-full bg-white/10 px-2 py-0.5">{categoryLabel(item.category)}</span>
                        {item.vendor ? (
                          <span className="rounded-full bg-white/10 px-2 py-0.5">Vendor: {item.vendor}</span>
                        ) : null}
                        {item.managerName ? (
                          <span className="rounded-full bg-white/10 px-2 py-0.5">Manager: {item.managerName}</span>
                        ) : null}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="font-heading text-[0.65rem] tracking-[0.16em] text-white/55 uppercase">
                        Estimate
                      </p>
                      <p className="text-2xl font-bold text-gold" data-approval-estimate>
                        {item.estimateCents !== null ? formatUsdFromCents(item.estimateCents) : "—"}
                      </p>
                    </div>
                  </div>

                  {item.description ? (
                    <p className="mt-3 text-sm text-white/80">{item.description}</p>
                  ) : null}
                  <OwnerQuoteFiles item={item} />
                  {item.dueDate || item.scheduledDate ? (
                    <p className="mt-2 text-xs text-white/55">
                      {item.dueDate ? `Due ${item.dueDate}` : ""}
                      {item.dueDate && item.scheduledDate ? " · " : ""}
                      {item.scheduledDate ? `Scheduled ${item.scheduledDate}` : ""}
                    </p>
                  ) : null}

                  <div data-owner-mutation className="mt-4 flex flex-wrap items-center gap-3">
                    <Button
                      type="button"
                      className={primaryButton}
                      disabled={busy}
                      data-approve-btn={item.id}
                      onClick={() => onApprove(item.id)}
                    >
                      {busy ? "Working…" : "Approve"}
                    </Button>
                    {!isDeclining ? (
                      <Button
                        type="button"
                        variant="outline"
                        className={secondaryButton}
                        disabled={busy}
                        data-decline-open-btn={item.id}
                        onClick={() => openDecline(item.id)}
                      >
                        Decline
                      </Button>
                    ) : null}
                  </div>

                  {isDeclining ? (
                    <div data-owner-mutation className="mt-4 grid gap-2 rounded-lg bg-navy p-3 ring-1 ring-white/15" data-decline-form={item.id}>
                      <label
                        htmlFor={`decline-reason-${item.id}`}
                        className="font-heading text-xs tracking-[0.14em] text-white/80 uppercase"
                      >
                        Reason for declining (required)
                      </label>
                      <Textarea
                        id={`decline-reason-${item.id}`}
                        className={portalInputClass}
                        rows={3}
                        maxLength={500}
                        placeholder="Explain why you are declining this estimate so the manager and Panamerica team can follow up."
                        value={reason}
                        onChange={(event) => {
                          setReason(event.target.value);
                          if (reasonError) setReasonError("");
                        }}
                      />
                      {reasonError ? (
                        <p role="alert" className="text-xs text-red-300" data-decline-error>
                          {reasonError}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          className="h-9 bg-red/80 px-4 font-heading text-xs tracking-[0.14em] text-white uppercase hover:bg-red"
                          disabled={busy}
                          data-decline-confirm-btn={item.id}
                          onClick={() => submitDecline(item.id)}
                        >
                          Confirm decline
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className={secondaryButton}
                          disabled={busy}
                          onClick={() => {
                            setDecliningId(null);
                            setReason("");
                            setReasonError("");
                          }}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {!compact && data.history.length > 0 ? (
        <div className="rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6" data-approval-history>
          <h2 className="text-lg font-bold text-white">Recent approval decisions</h2>
          <ul className="mt-4 grid gap-3">
            {data.history.map((item: OwnerMaintenanceApprovalJson) => (
              <li
                key={item.id}
                data-owner-approval-history-row={item.id}
                className="rounded-lg bg-white/5 p-4 ring-1 ring-white/10"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs text-white/55">{item.carLabel}</p>
                    <p className="font-semibold text-white">{item.title}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold text-white">
                      {item.estimateCents !== null ? formatUsdFromCents(item.estimateCents) : "—"}
                    </span>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${ownerApprovalBadgeClass(item.approvalStatus)}`}
                    >
                      {OWNER_APPROVAL_LABELS[item.approvalStatus]}
                    </span>
                  </div>
                </div>
                {item.approvalStatus === "pending_admin_payment" ? (
                  <p className="mt-2 text-xs text-white/65">
                    Approved {formatWhen(item.approvedAt)}. Waiting on manual payment confirmation with Panamerica before service begins.
                  </p>
                ) : null}
                {item.approvalStatus === "paid_ready" ? (
                  <p className="mt-2 text-xs text-emerald-200/80">
                    Payment confirmed {formatWhen(item.paymentConfirmedAt)}. Released to your fleet manager for service.
                  </p>
                ) : null}
                {item.approvalStatus === "owner_declined" && item.declineReason ? (
                  <p className="mt-2 text-xs text-white/80" data-history-decline-reason>
                    Declined {formatWhen(item.declinedAt)}: {item.declineReason}
                  </p>
                ) : null}
                <OwnerQuoteFiles item={item} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

export function OwnerMaintenanceApprovals({ compact = false }: { compact?: boolean }) {
  const [data, setData] = useState<OwnerMaintenanceApprovalListJson | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [unavailable, setUnavailable] = useState(false);

  const load = useCallback(async () => {
    const res = await portalRequest<OwnerMaintenanceApprovalListJson>(
      "/api/portal/owner/maintenance-approvals"
    );
    if (!res.ok || !res.data) {
      if (res.error?.reason === "migration_pending") {
        setUnavailable(true);
        return;
      }
      if (!compact) setError("Could not load maintenance approvals. Refresh and try again.");
      return;
    }
    setUnavailable(false);
    setData(res.data);
  }, [compact]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleApprove(itemId: number) {
    const target = data?.pending.find((item) => item.id === itemId);
    setBusyId(itemId);
    setError("");
    setNotice("");
    const res = await portalRequest<{ item: OwnerMaintenanceApprovalJson }>(
      `/api/portal/owner/maintenance-approvals/${itemId}/approve`,
      { method: "POST", body: target?.revision ? { revision: target.revision } : {} }
    );
    setBusyId(null);
    if (!res.ok) {
      setError(
        res.error?.reason === "stale_revision"
          ? "A newer estimate was submitted for this item. The list has been refreshed."
          : res.error?.reason === "already_approved"
            ? "This estimate was already approved."
            : "Could not approve this estimate."
      );
      await load();
      return;
    }
    setNotice("Estimate approved. Panamerica admin has been notified for final sign-off.");
    await load();
  }

  async function handleDecline(itemId: number, reason: string) {
    const target = data?.pending.find((item) => item.id === itemId);
    setBusyId(itemId);
    setError("");
    setNotice("");
    const res = await portalRequest<{ item: OwnerMaintenanceApprovalJson }>(
      `/api/portal/owner/maintenance-approvals/${itemId}/decline`,
      { method: "POST", body: { reason, ...(target?.revision ? { revision: target.revision } : {}) } }
    );
    setBusyId(null);
    if (!res.ok) {
      setError(
        res.error?.reason === "stale_revision"
          ? "A newer estimate was submitted for this item. The list has been refreshed."
          : (res.error?.fields?.reason ?? "Could not decline this estimate.")
      );
      await load();
      return;
    }
    setNotice("Estimate declined. Your reason has been shared with the fleet manager and admin.");
    await load();
  }

  if (unavailable) return null;
  if (!data) {
    if (compact) return null;
    return <p className="mt-6 text-sm text-white/70">Loading pending approvals…</p>;
  }

  return (
    <OwnerMaintenanceApprovalsView
      data={data}
      compact={compact}
      busyId={busyId}
      error={error}
      notice={notice}
      onApprove={handleApprove}
      onDecline={handleDecline}
    />
  );
}
