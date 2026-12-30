"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { portalInputClass } from "@/components/portal/ui";
import { formatUsdFromCents, todayEastern } from "@/lib/portal/ledger";
import { OWNER_APPROVAL_LABELS, ownerApprovalBadgeClass } from "@/lib/portal/maintenance-display";
import type { AdminMaintenanceApprovalJson, AdminMaintenanceApprovalListJson } from "@/lib/portal/types";

function easternDate(timestamp: string): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? "" : todayEastern(date) + " ET";
}

export function AdminMaintenanceApprovalQueueView({
  data,
  busyId,
  error,
  notice,
  onApprove,
  onDecline,
}: {
  data: AdminMaintenanceApprovalListJson;
  busyId: number | null;
  error: string;
  notice: string;
  onApprove: (item: AdminMaintenanceApprovalJson) => void;
  onDecline: (item: AdminMaintenanceApprovalJson, reason: string) => void;
}) {
  const [decliningId, setDecliningId] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [localError, setLocalError] = useState("");

  function submitDecline(item: AdminMaintenanceApprovalJson) {
    if (!reason.trim()) {
      setLocalError("Enter a reason for declining.");
      return;
    }
    setLocalError("");
    onDecline(item, reason.trim());
    setDecliningId(null);
    setReason("");
  }

  return (
    <section className="mt-8 grid gap-4 rounded-xl bg-white/5 p-5 ring-1 ring-white/10" data-admin-maintenance-approval-queue>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
            Maintenance estimate approvals ({data.pending.length})
          </h2>
          <p className="mt-1 text-xs text-white/60">
            Estimates at or under $300 come straight here. Estimates over $300 arrive here after the car owner approves.
          </p>
        </div>
      </div>

      {error ? <p className="rounded-md bg-red/15 px-3 py-2 text-sm text-red-100 ring-1 ring-red/40">{error}</p> : null}
      {notice ? <p className="rounded-md bg-emerald-500/15 px-3 py-2 text-sm text-emerald-100 ring-1 ring-emerald-400/40">{notice}</p> : null}

      {data.pending.length === 0 ? (
        <p className="text-sm text-white/60">No maintenance estimates waiting for admin sign-off.</p>
      ) : (
        <ul className="grid gap-4">
          {data.pending.map((item) => {
            const busy = busyId === item.id;
            const isDeclining = decliningId === item.id;
            return (
              <li key={`${item.id}-${item.revision}`} className="rounded-lg bg-navy/80 p-4 ring-1 ring-white/10" data-admin-approval-card={item.id}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="font-heading text-xs tracking-[0.14em] text-gold uppercase">
                      {item.carLabel} · Rev #{item.revision}
                    </p>
                    <h3 className="mt-1 text-base font-semibold text-white">{item.title}</h3>
                    <p className="mt-1 text-xs text-white/60">
                      {item.managerName ? `Manager: ${item.managerName} · ` : ""}
                      {item.vendor ? `Vendor: ${item.vendor}` : "No vendor"}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-lg font-bold text-white tabular-nums">{formatUsdFromCents(item.estimateCents)}</p>
                    {item.roundStatus !== "superseded" ? (
                      <span className={`mt-1 inline-block rounded-full px-2.5 py-0.5 text-[11px] font-medium ${ownerApprovalBadgeClass(item.roundStatus)}`}>
                        {OWNER_APPROVAL_LABELS[item.roundStatus]}
                      </span>
                    ) : null}
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap gap-3 text-xs text-white/70">
                  {item.estimateCents > 30000 ? (
                    <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-emerald-200">
                      Over $300 · Owner approved {item.ownerApprovedAt ? easternDate(item.ownerApprovedAt) : ""}
                    </span>
                  ) : (
                    <span className="rounded bg-white/10 px-2 py-0.5 text-white/75">
                      $300 or under · Owner step skipped
                    </span>
                  )}
                  {item.linkedTotalCents > 0 ? (
                    <span className="rounded bg-amber-500/15 px-2 py-0.5 text-amber-200 tabular-nums">
                      Spent so far: {formatUsdFromCents(item.linkedTotalCents)}
                    </span>
                  ) : null}
                </div>

                {item.description ? <p className="mt-2 text-sm text-white/80">{item.description}</p> : null}

                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <Button
                    type="button"
                    className="h-10 bg-gold px-5 font-heading text-xs font-bold tracking-[0.16em] text-navy uppercase hover:bg-gold/90"
                    disabled={busy}
                    data-admin-queue-approve={item.id}
                    onClick={() => onApprove(item)}
                  >
                    {busy ? "Working…" : "Approve"}
                  </Button>
                  {!isDeclining ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="h-10 border-white/25 bg-transparent px-5 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10"
                      disabled={busy}
                      data-admin-queue-decline-open={item.id}
                      onClick={() => {
                        setDecliningId(item.id);
                        setReason("");
                        setLocalError("");
                      }}
                    >
                      Decline
                    </Button>
                  ) : null}
                </div>

                {isDeclining ? (
                  <div className="mt-3 grid gap-2 rounded-lg bg-navy p-3 ring-1 ring-white/15" data-admin-queue-decline-form={item.id}>
                    <Textarea
                      rows={2}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      placeholder="Reason for declining (required; shared with manager)…"
                      className={portalInputClass}
                    />
                    {localError ? <p className="text-xs text-red-300">{localError}</p> : null}
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        className="h-9 bg-red px-4 font-heading text-xs tracking-[0.14em] text-white uppercase hover:bg-red/90"
                        disabled={busy}
                        onClick={() => submitDecline(item)}
                      >
                        Confirm decline
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        className="h-9 border-white/25 bg-transparent px-4 text-xs text-white"
                        onClick={() => setDecliningId(null)}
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
    </section>
  );
}

export function AdminMaintenanceApprovalQueue() {
  const [data, setData] = useState<AdminMaintenanceApprovalListJson | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const res = await portalRequest<AdminMaintenanceApprovalListJson>("/api/portal/admin/maintenance-approvals");
      if (cancelled || !res.ok || !res.data) return;
      setData(res.data);
    })();
    return () => {
      cancelled = true;
    };
  }, [reload]);

  function load() {
    setReload((n) => n + 1);
  }

  async function handleApprove(item: AdminMaintenanceApprovalJson) {
    setBusyId(item.id);
    setError("");
    setNotice("");
    const res = await portalRequest(`/api/portal/admin/maintenance/${item.id}/approve`, {
      method: "POST",
      body: { revision: item.revision },
    });
    setBusyId(null);
    if (!res.ok) {
      setError(res.error?.reason ?? "Could not approve this estimate.");
      load();
      return;
    }
    setNotice(`Approved "${item.title}" (${formatUsdFromCents(item.estimateCents)}). Manager has been notified to start work.`);
    load();
  }

  async function handleDecline(item: AdminMaintenanceApprovalJson, reason: string) {
    setBusyId(item.id);
    setError("");
    setNotice("");
    const res = await portalRequest(`/api/portal/admin/maintenance/${item.id}/decline`, {
      method: "POST",
      body: { revision: item.revision, reason },
    });
    setBusyId(null);
    if (!res.ok) {
      setError(res.error?.fields?.reason ?? res.error?.reason ?? "Could not decline this estimate.");
      load();
      return;
    }
    setNotice(`Declined "${item.title}". The manager can revise and resubmit.`);
    load();
  }

  if (!data) return null;
  return (
    <AdminMaintenanceApprovalQueueView
      data={data}
      busyId={busyId}
      error={error}
      notice={notice}
      onApprove={(item) => void handleApprove(item)}
      onDecline={(item, reason) => void handleDecline(item, reason)}
    />
  );
}
