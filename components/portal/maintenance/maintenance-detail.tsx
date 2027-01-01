"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { portalInputClass } from "@/components/portal/ui";
import { CopyMaintenanceLink } from "@/components/portal/maintenance/copy-maintenance-link";
import { MaintenanceActivity, MaintenanceNotes } from "@/components/portal/maintenance/maintenance-activity";
import { MaintenanceEditForm } from "@/components/portal/maintenance/maintenance-form";
import { MaintenanceFiles } from "@/components/portal/maintenance/maintenance-files";
import { MaintenanceLinks } from "@/components/portal/maintenance/maintenance-links";
import {
  OWNER_APPROVAL_LABELS,
  STATUS_LABELS,
  editValuesFromItem,
  showDoNotRent,
  ownerApprovalBadgeClass,
  submitMaintenanceEdit,
  type MaintenanceEditValues,
} from "@/lib/portal/maintenance-display";
import {
  maintenanceCategoryLabel,
  maintenancePriorityLabel,
} from "@/lib/portal/maintenance-activity";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import { nextOilChangeDueMi } from "@/lib/portal/maintenance";
import { formatMiles } from "@/components/portal/maintenance/maintenance-row";
import type { MaintenanceDetailJson } from "@/lib/portal/types";

const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

export function MaintenanceDetail({
  detail,
  today,
  canRecordExpense,
  canReopen,
  apiBase,
  actor,
  viewerUserId = null,
  onChanged,
}: {
  detail: MaintenanceDetailJson;
  today: string;
  canRecordExpense: boolean;
  canReopen: boolean;
  apiBase: string;
  actor: "admin" | "manager";
  viewerUserId?: number | null;
  onChanged: () => void;
}) {
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<MaintenanceEditValues>(() => editValuesFromItem(detail.item));
  const [editErrors, setEditErrors] = useState<Record<string, string>>({});
  const [editMessage, setEditMessage] = useState("");
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const [estimateInput, setEstimateInput] = useState(
    detail.item.estimateCents !== null ? (detail.item.estimateCents / 100).toFixed(2) : ""
  );
  const [submittingEstimate, setSubmittingEstimate] = useState(false);
  const [estimateMessage, setEstimateMessage] = useState("");
  const [estimateError, setEstimateError] = useState("");
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminDeclineOpen, setAdminDeclineOpen] = useState(false);
  const [adminDeclineReason, setAdminDeclineReason] = useState("");
  const [adminActionError, setAdminActionError] = useState("");
  const [ownerOverrideOpen, setOwnerOverrideOpen] = useState(false);
  const [ownerOverrideReason, setOwnerOverrideReason] = useState("");
  const [seenId, setSeenId] = useState(detail.item.id);
  const [seenVersion, setSeenVersion] = useState(detail.item.version);
  if (seenId !== detail.item.id || seenVersion !== detail.item.version) {
    setSeenId(detail.item.id);
    setSeenVersion(detail.item.version);
    setValues(editValuesFromItem(detail.item));
    setEditErrors({});
    setEditMessage("");
    setStale(false);
    setSaving(false);
    if (seenId !== detail.item.id) setEditing(false);
  }

  async function addNote(event: FormEvent) {
    event.preventDefault();
    const saved = await portalRequest(`${apiBase}/maintenance/${detail.item.id}/notes`, {
      method: "POST",
      body: { text: note },
    });
    if (!saved.ok) {
      setMessage(saved.error?.fields?.text ?? "Could not save the note. The note is still here.");
      return;
    }
    setNote("");
    setMessage("");
    onChanged();
  }

  async function reopen() {
    const saved = await portalRequest(`${apiBase}/maintenance/${detail.item.id}/reopen`, { method: "POST" });
    setMessage(saved.ok ? "" : "Could not reopen this item.");
    if (saved.ok) onChanged();
  }

  async function submitEstimate(event: FormEvent) {
    event.preventDefault();
    setEstimateError("");
    setEstimateMessage("");
    const cleaned = estimateInput.replace(/[$,\s]/g, "");
    const dollars = Number(cleaned);
    if (!cleaned || !Number.isFinite(dollars) || dollars < 0 || dollars > 50000) {
      setEstimateError("Enter a valid non-negative dollar estimate.");
      return;
    }
    const estimateCents = Math.round(dollars * 100);
    setSubmittingEstimate(true);
    const result = await portalRequest<{ item: MaintenanceDetailJson["item"] }>(
      `${apiBase}/maintenance/${detail.item.id}/estimate`,
      {
        method: "POST",
        body: { estimateCents, expectedVersion: detail.item.version },
      }
    );
    setSubmittingEstimate(false);
    if (!result.ok) {
      setEstimateError(
        result.error?.reason === "stale_version"
          ? "This item changed while you were editing. Reloading."
          : (result.error?.fields?.estimateCents ?? result.error?.reason ?? "Could not submit estimate.")
      );
      if (result.error?.reason === "stale_version") onChanged();
      return;
    }
    setEstimateMessage(
      estimateCents > 30000
        ? "Estimate submitted. Sent to the car owner for approval first, then admin."
        : "Estimate submitted. Sent to Panamerica admin for approval."
    );
    onChanged();
  }

  async function adminApproveRound() {
    const rev = detail.item.approvalRound?.revision;
    if (!rev) return;
    setAdminBusy(true);
    setAdminActionError("");
    const result = await portalRequest(
      `/api/portal/admin/maintenance/${detail.item.id}/approve`,
      { method: "POST", body: { revision: rev } }
    );
    setAdminBusy(false);
    if (!result.ok) {
      setAdminActionError(result.error?.reason ?? "Could not approve estimate.");
      return;
    }
    onChanged();
  }

  async function adminDeclineRound() {
    const rev = detail.item.approvalRound?.revision;
    if (!rev) return;
    if (!adminDeclineReason.trim()) {
      setAdminActionError("Enter a reason for declining.");
      return;
    }
    setAdminBusy(true);
    setAdminActionError("");
    const result = await portalRequest(
      `/api/portal/admin/maintenance/${detail.item.id}/decline`,
      { method: "POST", body: { revision: rev, reason: adminDeclineReason.trim() } }
    );
    setAdminBusy(false);
    if (!result.ok) {
      setAdminActionError(result.error?.fields?.reason ?? result.error?.reason ?? "Could not decline estimate.");
      return;
    }
    setAdminDeclineOpen(false);
    setAdminDeclineReason("");
    onChanged();
  }

  async function adminOverrideOwnerApproval() {
    const rev = detail.item.approvalRound?.revision;
    if (!rev) return;
    const reason = ownerOverrideReason.trim();
    if (reason.length < 10) {
      setAdminActionError("Enter a reason of at least 10 characters.");
      return;
    }
    setAdminBusy(true);
    setAdminActionError("");
    const result = await portalRequest(
      `/api/portal/admin/maintenance/${detail.item.id}/override-owner-approval`,
      { method: "POST", body: { revision: rev, reason } }
    );
    setAdminBusy(false);
    if (!result.ok) {
      setAdminActionError(
        result.error?.fields?.reason ?? result.error?.reason ?? "Could not override owner approval."
      );
      return;
    }
    setOwnerOverrideOpen(false);
    setOwnerOverrideReason("");
    onChanged();
  }

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    const saved = await submitMaintenanceEdit(portalRequest, {
      apiBase,
      itemId: detail.item.id,
      version: detail.item.version,
      values,
    });
    setSaving(false);
    if (!saved.ok) {
      setEditErrors(saved.feedback.fields);
      setEditMessage(saved.feedback.message);
      setStale(saved.feedback.kind === "stale");
      return;
    }
    setEditing(false);
    setEditMessage("");
    setStale(false);
    onChanged();
  }

  return (
    <div className="grid gap-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10" data-maintenance-detail>
      <header className="grid gap-3" data-maintenance-detail-header>
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 basis-56">
            {detail.item.carLabel ? (
              <p className="text-sm font-semibold break-words text-gold" data-maintenance-detail-car>
                {detail.item.carLabel}
              </p>
            ) : null}
            <h2 className="mt-1 text-xl leading-snug font-bold break-words text-white" data-maintenance-detail-title>
              {detail.item.title}{" "}
              <span className="text-sm font-normal text-white/45">#{detail.item.id}</span>
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-2" data-maintenance-detail-actions>
            <CopyMaintenanceLink itemId={detail.item.id} />
            <Button className={secondaryButton} type="button" data-maintenance-edit-toggle onClick={() => setEditing((open) => !open)}>
              {editing ? "Close edit" : "Edit item"}
            </Button>
          </div>
        </div>
        <p className="flex flex-wrap gap-2 text-xs text-white/80" data-maintenance-detail-badges>
          <span className="rounded-full bg-white/10 px-2 py-1">{STATUS_LABELS[detail.item.status]}</span>
          <span className="rounded-full bg-white/10 px-2 py-1">{maintenancePriorityLabel(detail.item.priority)}</span>
          <span className="rounded-full bg-white/10 px-2 py-1">{maintenanceCategoryLabel(detail.item.category)}</span>
          {detail.item.overdue ? <span className="rounded-full bg-gold/20 px-2 py-1 text-gold">Overdue</span> : null}
          {showDoNotRent(detail.item) ? (
            <span className="rounded-full bg-red/30 px-2 py-1 text-white" data-detail-do-not-rent>
              Do not rent
            </span>
          ) : null}
          <span className="rounded-full bg-white/10 px-2 py-1" data-detail-assignee>
            {detail.item.assigneeName ? `Assigned to ${detail.item.assigneeName}` : "Unassigned"}
            {detail.item.assigneeDrift ? " · assignee no longer manages this car" : ""}
          </span>
          {detail.item.ownerApprovalStatus ? (
            <span
              className={`rounded-full px-2 py-1 ${ownerApprovalBadgeClass(detail.item.ownerApprovalStatus)}`}
              data-detail-owner-approval-badge={detail.item.ownerApprovalStatus}
            >
              {OWNER_APPROVAL_LABELS[detail.item.ownerApprovalStatus]}
            </span>
          ) : null}
        </p>
        {detail.item.vendor || detail.item.estimateCents !== null || detail.item.dueDate || detail.item.odometerMi !== null ? (
          <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-white/70" data-maintenance-detail-facts>
            {detail.item.vendor ? <span>Vendor: {detail.item.vendor}</span> : null}
            {detail.item.estimateCents !== null ? <span>Estimate: {formatUsdFromCents(detail.item.estimateCents)}</span> : null}
            {detail.item.dueDate ? <span>Due {detail.item.dueDate}</span> : null}
            {detail.item.odometerMi !== null && detail.item.odometerMi !== undefined ? (
              <span data-maintenance-odometer-readout>Odometer: {formatMiles(detail.item.odometerMi)}</span>
            ) : null}
          </p>
        ) : null}
        {detail.item.status === "completed" && nextOilChangeDueMi(detail.item) !== null ? (
          <p>
            <span className="inline-block rounded-full bg-gold/20 px-3 py-1 text-sm font-semibold text-gold" data-next-oil-change-due>
              Next oil change due: {formatMiles(nextOilChangeDueMi(detail.item) as number)}
            </span>
          </p>
        ) : null}
        {detail.item.description ? (
          <p className="text-sm leading-relaxed whitespace-pre-wrap text-white/85" data-maintenance-detail-description>
            {detail.item.description}
          </p>
        ) : null}
        <p className="text-[0.7rem] text-white/35" data-maintenance-detail-version>
          Version {detail.item.version}
        </p>
      </header>
      <div
        className="grid gap-3 rounded-lg bg-white/5 p-4 ring-1 ring-white/10"
        data-approval-chain-panel={detail.item.approvalRound?.status ?? "none"}
        data-owner-approval-panel={detail.item.ownerApprovalStatus ?? undefined}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-heading text-xs tracking-[0.14em] text-white/60 uppercase">
            Estimate approval{detail.item.approvalRound ? ` · Rev #${detail.item.approvalRound.revision}` : ""}
          </span>
          {detail.item.ownerApprovalStatus ? (
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${ownerApprovalBadgeClass(detail.item.ownerApprovalStatus)}`}
            >
              {OWNER_APPROVAL_LABELS[detail.item.ownerApprovalStatus]}
            </span>
          ) : (
            <span className="rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-medium text-white/70">
              No estimate submitted
            </span>
          )}
        </div>
        {detail.item.approvalRound ? (
          <p className="text-sm text-white/80">
            Submitted estimate:{" "}
            <strong className="text-white tabular-nums">
              {formatUsdFromCents(detail.item.approvalRound.estimateCents)}
            </strong>
            {detail.item.approvalRound.estimateCents > 30000
              ? " · Over $300 (owner → admin)"
              : " · $300 or under (admin only)"}
          </p>
        ) : null}
        {(detail.item.approvalRound?.status === "declined" || detail.item.ownerApprovalStatus === "owner_declined") &&
        (detail.item.approvalRound?.declineReason || detail.item.ownerDeclineReason) ? (
          <p className="rounded-md bg-red/15 px-3 py-2 text-sm text-red-100 ring-1 ring-red/40" data-detail-decline-reason>
            <span className="font-semibold text-white">Decline reason:</span>{" "}
            {detail.item.approvalRound?.declineReason ?? detail.item.ownerDeclineReason}
          </p>
        ) : null}
        {detail.item.status !== "completed" && detail.item.status !== "canceled" && detail.item.approvalRound?.status !== "approved" ? (
          <p className="text-xs text-amber-200/90" data-work-gate-notice>
            Work cannot move to In Progress or Completed until an estimate is approved.
          </p>
        ) : null}
        {detail.item.approvalRound?.status === "approved" ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-emerald-200/85">
              Approved for service. Overruns above 15%, $100, or crossing $300 require a revised estimate.
            </p>
            {actor === "manager" ? (
              <Link
                href={`/manager/expenses/?carId=${detail.item.carId}&maintenanceItemId=${detail.item.id}`}
                className="inline-flex h-9 items-center rounded-md bg-gold px-3 font-heading text-xs font-bold tracking-[0.14em] text-navy uppercase hover:bg-gold/90"
                data-submit-reimbursement-link
              >
                Submit for reimbursement
              </Link>
            ) : null}
          </div>
        ) : null}
        {actor === "admin" && detail.item.approvalRound?.status === "pending_owner" ? (
          <div className="grid gap-2 border-t border-white/10 pt-3" data-admin-override-owner-panel>
            <p className="text-xs text-white/70">
              Use this only when the owner already approved outside the portal. It records the owner
              step and sends the estimate to admin approval. It does not create an expense.
            </p>
            {!ownerOverrideOpen ? (
              <Button
                type="button"
                variant="outline"
                className={secondaryButton}
                disabled={adminBusy}
                data-admin-override-owner-btn
                onClick={() => {
                  setOwnerOverrideOpen(true);
                  setAdminActionError("");
                }}
              >
                Override owner approval
              </Button>
            ) : (
              <div className="grid gap-2 rounded-md bg-navy p-3 ring-1 ring-white/15">
                <label
                  className="font-heading text-xs tracking-[0.14em] text-white/70 uppercase"
                  htmlFor={`owner-override-reason-${detail.item.id}`}
                >
                  Override reason
                </label>
                <Textarea
                  id={`owner-override-reason-${detail.item.id}`}
                  rows={3}
                  value={ownerOverrideReason}
                  onChange={(e) => setOwnerOverrideReason(e.target.value)}
                  placeholder="Why the owner step can be skipped (at least 10 characters)…"
                  className={portalInputClass}
                  data-admin-override-owner-reason
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    className="h-9 bg-gold px-4 font-heading text-xs font-bold tracking-[0.14em] text-navy uppercase hover:bg-gold/90"
                    disabled={adminBusy}
                    data-admin-override-owner-confirm
                    onClick={() => void adminOverrideOwnerApproval()}
                  >
                    {adminBusy ? "Working…" : "Confirm override"}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-9 border-white/25 bg-transparent px-4 text-xs text-white"
                    onClick={() => {
                      setOwnerOverrideOpen(false);
                      setOwnerOverrideReason("");
                      setAdminActionError("");
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
            {adminActionError ? <p className="text-xs text-red-300">{adminActionError}</p> : null}
          </div>
        ) : null}
        {actor === "admin" && detail.item.approvalRound?.status === "pending_admin" ? (
          <div className="grid gap-2 border-t border-white/10 pt-3">
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="button"
                className="h-10 bg-gold px-4 font-heading text-xs font-bold tracking-[0.16em] text-navy uppercase hover:bg-gold/90"
                disabled={adminBusy}
                data-admin-approve-round-btn
                onClick={() => void adminApproveRound()}
              >
                {adminBusy ? "Working…" : "Approve estimate"}
              </Button>
              {!adminDeclineOpen ? (
                <Button
                  type="button"
                  variant="outline"
                  className={secondaryButton}
                  disabled={adminBusy}
                  onClick={() => setAdminDeclineOpen(true)}
                >
                  Decline
                </Button>
              ) : null}
            </div>
            {adminDeclineOpen ? (
              <div className="grid gap-2 rounded-md bg-navy p-3 ring-1 ring-white/15">
                <Textarea
                  rows={2}
                  value={adminDeclineReason}
                  onChange={(e) => setAdminDeclineReason(e.target.value)}
                  placeholder="Reason for declining (sent to manager)…"
                  className={portalInputClass}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    className="h-9 bg-red px-4 font-heading text-xs tracking-[0.14em] text-white uppercase hover:bg-red/90"
                    disabled={adminBusy}
                    onClick={() => void adminDeclineRound()}
                  >
                    Confirm decline
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="h-9 border-white/25 bg-transparent px-4 text-xs text-white"
                    onClick={() => setAdminDeclineOpen(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : null}
            {adminActionError ? <p className="text-xs text-red-300">{adminActionError}</p> : null}
          </div>
        ) : null}
        {detail.item.status !== "completed" && detail.item.status !== "canceled" ? (
          <form onSubmit={(e) => void submitEstimate(e)} className="grid gap-2 border-t border-white/10 pt-3" data-estimate-submit-form>
            <label className="font-heading text-xs tracking-[0.14em] text-white/70 uppercase" htmlFor={`estimate-input-${detail.item.id}`}>
              {detail.item.approvalRound ? "Submit revised estimate (USD)" : "Submit estimate for approval (USD)"}
            </label>
            <div className="flex flex-wrap items-center gap-3">
              <input
                id={`estimate-input-${detail.item.id}`}
                type="text"
                inputMode="decimal"
                value={estimateInput}
                onChange={(e) => setEstimateInput(e.target.value)}
                placeholder="250.00"
                className={`${portalInputClass} max-w-44`}
              />
              <Button
                type="submit"
                className="h-11 bg-gold px-5 font-heading text-xs font-bold tracking-[0.16em] text-navy uppercase hover:bg-gold/90"
                disabled={submittingEstimate}
              >
                {submittingEstimate ? "Submitting…" : detail.item.approvalRound ? "Resubmit estimate" : "Submit estimate"}
              </Button>
            </div>
            <p className="text-xs text-white/55">
              Estimates $300 or under go to admin. Estimates over $300 go to the car owner first, then admin.
            </p>
            {estimateError ? <p className="text-xs text-red-300">{estimateError}</p> : null}
            {estimateMessage ? <p className="text-xs text-emerald-300">{estimateMessage}</p> : null}
          </form>
        ) : null}
      </div>
      {editing ? (
        <MaintenanceEditForm
          item={detail.item}
          values={values}
          errors={editErrors}
          message={editMessage}
          stale={stale}
          submitting={saving}
          onChange={setValues}
          onSubmit={saveEdit}
          onReload={onChanged}
          onCancel={() => {
            setEditing(false);
            setValues(editValuesFromItem(detail.item));
            setEditErrors({});
            setEditMessage("");
            setStale(false);
          }}
        />
      ) : null}
      <form className="grid gap-2" onSubmit={addNote} data-maintenance-note>
        <label className="font-heading text-xs tracking-[0.16em] text-white/70 uppercase" htmlFor={`note-${detail.item.id}`}>
          Add a note
        </label>
        <Textarea id={`note-${detail.item.id}`} className={portalInputClass} value={note} onChange={(event) => setNote(event.target.value)} />
        {message ? <p className="text-sm text-white/80">{message}</p> : null}
        <Button className={secondaryButton} type="submit">
          Add note
        </Button>
      </form>
      <MaintenanceFiles
        itemId={detail.item.id}
        files={detail.files ?? []}
        filesAvailable={detail.filesAvailable ?? false}
        apiBase={apiBase}
        onChanged={onChanged}
      />
      <MaintenanceNotes events={detail.events} itemId={detail.item.id} />
      <MaintenanceLinks
        item={detail.item}
        links={detail.links}
        linkedTotalCents={detail.linkedTotalCents}
        today={today}
        canRecordExpense={canRecordExpense}
        actor={actor}
        viewerUserId={viewerUserId}
        apiBase={apiBase}
        onChanged={onChanged}
      />
      {canReopen && (detail.item.status === "completed" || detail.item.status === "canceled") ? (
        <Button className={secondaryButton} type="button" onClick={reopen}>
          Reopen
        </Button>
      ) : null}
      <MaintenanceActivity events={detail.events} item={detail.item} />
    </div>
  );
}
