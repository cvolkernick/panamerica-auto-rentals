"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { FileLink } from "@/components/portal/file-link";
import { PortalForbidden, PortalLogin, PortalNotice, PortalShell } from "@/components/portal/ui";
import { AdminNav } from "@/components/portal/admin-nav";
import { Button } from "@/components/ui/button";
import { EXPENSE_CATEGORY_LABELS, type ExpenseCategory } from "@/lib/portal/expenses";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import type { SessionJson } from "@/lib/portal/types";

// Approval step for expense batches proposed by a team agent (docs/team-connector.md) and for
// manager expense requests (FE-25). Nothing is written until an admin approves here. Agent lines
// are approved or declined on their own; the commit writes only the approved lines. A manager
// request is one expense: approve posts it to that manager's payout and, when billed to the
// owner, to the car. Every decision carries the hash and version of exactly what is shown.
// The page only reads and decides through the admin-session API; it holds no token.

const secondaryButton =
  "h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const lineDecline =
  "border-white/25 bg-transparent text-white hover:bg-white/10 hover:text-white";
const card = "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";
const th = "py-2 pr-4 text-left font-heading text-xs tracking-[0.14em] text-white/55 uppercase";
const td = "py-3 pr-4 align-top text-white/90";
const tabOn = "h-10 bg-gold px-4 font-heading text-xs tracking-[0.14em] text-navy uppercase";
const tabOff =
  "h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.14em] text-white uppercase hover:bg-white/10";

const LIST_PATH = "/api/portal/admin/team-expense-batches";
const MANAGER_PATH = "/api/portal/admin/expense-requests";

type BatchEntry = {
  position: number;
  car: string;
  entryDate: string;
  category: string;
  amount: string;
  note: string | null;
  decision: "pending" | "approved" | "declined";
  existingExpenseId: number | null;
};

type Batch = {
  id: number;
  version: number;
  status: string;
  agentName: string;
  createdAt: string;
  expiresAt: string;
  total: string;
  entryCount: number;
  summaryHash: string;
  pendingLines: number;
  approvedLines: number;
  declinedLines: number;
  approvedTotal: string;
  entries: BatchEntry[];
};

type Receipt = { id: number; name: string; type: string; sizeBytes: number };

type ManagerRequest = {
  id: number;
  version: number;
  status: string;
  summaryHash: string;
  createdAt: string;
  managerName: string;
  car: { year: number; make: string; model: string; licensePlate: string };
  entryDate: string;
  category: string;
  amountCents: number;
  note: string | null;
  billingSuggestion: "owner" | "internal" | null;
  receipt: Receipt | null;
  maintenanceItemId?: number | null;
  maintenanceItemTitle?: string | null;
  maintenanceApprovedEstimateCents?: number | null;
  overrunWarning?: string | null;
  unplannedOverThreshold?: boolean;
};

type Tab = "all" | "agents" | "managers";

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "not-admin" }
  | { kind: "error" }
  | {
      kind: "ready";
      batches: Batch[];
      managerRequests: ManagerRequest[];
      migrationPending: boolean;
      managerMigrationPending: boolean;
    };

function pendingPositions(batch: Batch): number[] {
  return batch.entries.filter((entry) => entry.decision === "pending").map((entry) => entry.position);
}

function when(iso: string): string {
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

function categoryLabel(category: string): string {
  return category in EXPENSE_CATEGORY_LABELS ? EXPENSE_CATEGORY_LABELS[category as ExpenseCategory] : category;
}

export function ExpenseApprovalWarning({
  request,
}: {
  request: Pick<ManagerRequest, "unplannedOverThreshold" | "overrunWarning">;
}) {
  if (!request.unplannedOverThreshold && !request.overrunWarning) return null;
  return (
    <div
      className="mt-3 rounded-lg bg-amber-500/15 px-3.5 py-2.5 text-sm text-amber-100 ring-1 ring-amber-400/40"
      data-expense-warning
    >
      <strong className="font-semibold text-amber-200">
        {request.unplannedOverThreshold ? "Flagged · Unplanned repair over $300: " : "Overrun warning: "}
      </strong>
      {request.unplannedOverThreshold
        ? "No prior approval. Owner has been notified; admin approval required."
        : request.overrunWarning}
    </div>
  );
}

export function ExpenseApprovals() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<number | null>(null);
  const [tab, setTab] = useState<Tab>("all");
  const [billing, setBilling] = useState<Record<number, "owner" | "internal">>({});
  const [declining, setDeclining] = useState<number | null>(null);
  const [reasons, setReasons] = useState<Record<number, string>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) return setGate({ kind: "signed-out" });
      if (session.status === 403) return setGate({ kind: "forbidden", email: session.error?.email });
      if (session.network || !session.ok || !session.data) return setGate({ kind: "error" });
      if (!session.data.owner.isAdmin) return setGate({ kind: "not-admin" });
      const [list, managers] = await Promise.all([
        portalRequest<{ batches: Batch[] }>(LIST_PATH),
        portalRequest<{ requests: ManagerRequest[] }>(`${MANAGER_PATH}?source=manager&status=pending`),
      ]);
      if (cancelled) return;
      if (list.status === 403 || managers.status === 403) return setGate({ kind: "not-admin" });
      const migrationPending = list.status === 409 && list.error?.reason === "migration_pending";
      const managerMigrationPending = managers.status === 409 && managers.error?.reason === "migration_pending";
      if (!migrationPending && (!list.ok || !list.data)) return setGate({ kind: "error" });
      if (!managerMigrationPending && (!managers.ok || !managers.data)) return setGate({ kind: "error" });
      const requests = managers.data?.requests ?? [];
      setBilling((current) => {
        const next = { ...current };
        for (const request of requests) {
          if (!next[request.id]) next[request.id] = request.billingSuggestion ?? "owner";
        }
        return next;
      });
      setGate({
        kind: "ready",
        batches: list.data?.batches ?? [],
        managerRequests: requests,
        migrationPending,
        managerMigrationPending,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  async function decide(batch: Batch, positions: number[], decision: "approved" | "declined") {
    setMessage("");
    setBusy(batch.id);
    const result = await portalRequest<{ batch: Batch }>(`${LIST_PATH}/${batch.id}/decisions`, {
      method: "POST",
      body: {
        summaryHash: batch.summaryHash,
        version: batch.version,
        decisions: positions.map((position) => ({ position, decision })),
      },
    });
    setBusy(null);
    const verb = decision === "approved" ? "approved" : "declined";
    if (!result.ok) {
      const reason = result.error?.reason;
      setMessage(
        reason === "batch_expired"
          ? `Batch ${batch.id} expired. Ask for a new proposal.`
          : reason === "stale_version" || reason === "line_already_decided"
            ? `Batch ${batch.id} changed since this page loaded, so nothing was saved. The page was reloaded; check it and decide again.`
            : `Batch ${batch.id} could not be ${verb} (${reason ?? "error"}). Reload and check.`
      );
    } else if (result.data?.batch.pendingLines === 0) {
      const done = result.data.batch;
      setMessage(
        done.approvedLines > 0
          ? `Batch ${batch.id} decided: ${done.approvedLines} approved (${done.approvedTotal}), ${done.declinedLines} declined. The agent can now write the approved lines, once.`
          : `Batch ${batch.id} decided: all ${done.declinedLines} lines declined. Nothing will be written.`
      );
    } else {
      const left = result.data?.batch.pendingLines ?? 0;
      setMessage(
        `Saved. ${left} ${left === 1 ? "line is" : "lines are"} still waiting. The agent can write only after every line has a decision.`
      );
    }
    setReloadToken((value) => value + 1);
  }

  async function approveRequest(request: ManagerRequest) {
    setMessage("");
    setBusy(request.id);
    const result = await portalRequest<{ request: ManagerRequest; alreadyApproved?: boolean }>(`${MANAGER_PATH}/${request.id}/approve`, {
      method: "POST",
      body: { billing: billing[request.id] ?? "owner", version: request.version, summaryHash: request.summaryHash },
    });
    setBusy(null);
    if (!result.ok) {
      const reason = result.error?.reason;
      setMessage(
        reason === "withdrawn"
          ? `Request ${request.id} was withdrawn. Nothing was posted.`
          : reason === "already_decided" || reason === "stale_version"
            ? `Request ${request.id} changed since this page loaded, so nothing was saved. The page was reloaded.`
            : `Request ${request.id} could not be approved (${reason ?? "error"}).`
      );
    } else {
      const choice = billing[request.id] ?? "owner";
      setMessage(
        result.data?.alreadyApproved
          ? `Request ${request.id} was already approved.`
          : choice === "owner"
            ? `Request ${request.id} approved. It is on the manager's payout due list and on the car's expenses.`
            : `Request ${request.id} approved as internal. It is on the manager's payout due list only.`
      );
    }
    setReloadToken((value) => value + 1);
  }

  async function declineRequest(request: ManagerRequest) {
    setMessage("");
    setBusy(request.id);
    const reason = (reasons[request.id] ?? "").trim();
    const result = await portalRequest(`${MANAGER_PATH}/${request.id}/decline`, {
      method: "POST",
      body: { version: request.version, ...(reason ? { reason } : {}) },
    });
    setBusy(null);
    setDeclining(null);
    if (!result.ok) {
      const why = result.error?.reason;
      setMessage(
        why === "withdrawn"
          ? `Request ${request.id} was withdrawn. Nothing was changed.`
          : why === "already_decided" || why === "stale_version"
            ? `Request ${request.id} changed since this page loaded, so nothing was saved. The page was reloaded.`
            : `Request ${request.id} could not be declined (${why ?? result.error?.fields?.reason ?? "error"}).`
      );
    } else {
      setMessage(`Request ${request.id} declined. The manager can submit a new one.`);
    }
    setReloadToken((value) => value + 1);
  }

  if (gate.kind === "signed-out") return <PortalLogin onSuccess={() => setReloadToken((value) => value + 1)} />;
  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;
  if (gate.kind !== "ready") {
    const text =
      gate.kind === "loading"
        ? "Loading."
        : gate.kind === "not-admin"
          ? "This page is for admins."
          : "Could not load the page. Refresh and try again.";
    return (
      <PortalShell eyebrow="Admin" title="Expense approvals">
        <PortalNotice>{text}</PortalNotice>
      </PortalShell>
    );
  }

  const showManagers = tab === "all" || tab === "managers";
  const showAgents = tab === "all" || tab === "agents";
  const nothingWaiting =
    (!showManagers || gate.managerRequests.length === 0) && (!showAgents || gate.batches.length === 0);

  return (
    <PortalShell
      eyebrow="Admin"
      title="Expense approvals"
      lede={
        <>
          Expenses an agent proposes and expense requests from managers wait here. Nothing is saved until you approve.{" "}
          <Link href="/admin/" className="text-gold hover:underline">
            Back to owners and cars
          </Link>
          .
        </>
      }
      actions={<AdminNav current="approvals" refreshToken={reloadToken} onLogout={() => setReloadToken((value) => value + 1)} />}
    >
      <div className="mt-8 flex flex-wrap gap-2" role="tablist" aria-label="Whose requests">
        {(
          [
            ["all", `All (${gate.batches.length + gate.managerRequests.length})`],
            ["agents", `Agents (${gate.batches.length})`],
            ["managers", `Managers (${gate.managerRequests.length})`],
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? tabOn : tabOff} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>
      {gate.migrationPending ? <PortalNotice>Agent expense approvals are not set up yet (migrations 0016 and 0017 pending).</PortalNotice> : null}
      {gate.managerMigrationPending ? <PortalNotice>Manager expense requests are not set up yet (migration 0038 pending).</PortalNotice> : null}
      {message ? <PortalNotice>{message}</PortalNotice> : null}
      {nothingWaiting && !gate.migrationPending ? <PortalNotice>Nothing is waiting for approval.</PortalNotice> : null}

      {showManagers
        ? gate.managerRequests.map((request) => {
            const choice = billing[request.id] ?? request.billingSuggestion ?? "owner";
            return (
              <section key={`m-${request.id}`} className={`mt-10 ${card}`} aria-label={`Request ${request.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <h2 className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
                    Request {request.id} · {formatUsdFromCents(request.amountCents)}
                  </h2>
                  <span className="rounded-full bg-white/10 px-3 py-1 font-heading text-[10px] tracking-[0.14em] text-white uppercase">
                    Manager
                  </span>
                </div>
                <p className="mt-2 text-sm text-white/60">
                  Submitted by {request.managerName}, {when(request.createdAt)}.
                </p>
                <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
                  <div>
                    <dt className={th}>Car</dt>
                    <dd className="text-white">
                      {request.car.year} {request.car.make} {request.car.model} {request.car.licensePlate}
                    </dd>
                  </div>
                  <div>
                    <dt className={th}>Expense date</dt>
                    <dd className="text-white tabular-nums">{request.entryDate}</dd>
                  </div>
                  <div>
                    <dt className={th}>Type</dt>
                    <dd className="text-white">{categoryLabel(request.category)}</dd>
                  </div>
                  <div>
                    <dt className={th}>Amount</dt>
                    <dd className="text-white tabular-nums">{formatUsdFromCents(request.amountCents)}</dd>
                  </div>
                </dl>
                {request.maintenanceItemId ? (
                  <p className="mt-3 text-xs text-white/75" data-linked-maintenance-item={request.maintenanceItemId}>
                    Linked maintenance:{" "}
                    <strong className="text-white">
                      #{request.maintenanceItemId} {request.maintenanceItemTitle ?? ""}
                    </strong>
                    {request.maintenanceApprovedEstimateCents !== null && request.maintenanceApprovedEstimateCents !== undefined
                      ? ` · Approved estimate ${formatUsdFromCents(request.maintenanceApprovedEstimateCents)}`
                      : ""}
                  </p>
                ) : null}
                <ExpenseApprovalWarning request={request} />
                <p className="mt-4 text-sm text-white/80">{request.note ?? "No note"}</p>
                {request.receipt ? (
                  <p className="mt-3 text-sm">
                    Receipt: <FileLink file={request.receipt} />
                  </p>
                ) : (
                  <p className="mt-3 text-sm text-white/55">No receipt.</p>
                )}
                {request.billingSuggestion ? (
                  <p className="mt-3 text-sm text-gold">
                    Suggested: {request.billingSuggestion === "owner" ? "owner expense" : "internal"}. You still choose.
                  </p>
                ) : null}
                <fieldset className="mt-5 grid gap-3">
                  <legend className="font-heading text-xs tracking-[0.14em] text-white/55 uppercase">If you approve, bill this to</legend>
                  <label className="flex gap-3 text-sm text-white/85">
                    <input
                      type="radio"
                      name={`bill-${request.id}`}
                      checked={choice === "owner"}
                      onChange={() => setBilling((current) => ({ ...current, [request.id]: "owner" }))}
                    />
                    <span>
                      <span className="font-medium text-white">The owner.</span> Posts to this car&apos;s expense ledger (the owner sees the receipt) and goes on {request.managerName}&apos;s payout due list.
                    </span>
                  </label>
                  <label className="flex gap-3 text-sm text-white/85">
                    <input
                      type="radio"
                      name={`bill-${request.id}`}
                      checked={choice === "internal"}
                      onChange={() => setBilling((current) => ({ ...current, [request.id]: "internal" }))}
                    />
                    <span>
                      <span className="font-medium text-white">Internal.</span> Goes on the payout due list only. Never on the car&apos;s ledger, and the owner never sees the file.
                    </span>
                  </label>
                </fieldset>
                <div className="mt-5 flex flex-wrap items-center gap-3">
                  <Button type="button" disabled={busy === request.id} onClick={() => void approveRequest(request)}>
                    {busy === request.id ? "Working" : "Approve"}
                  </Button>
                  {declining === request.id ? (
                    <div className="grid w-full gap-3">
                      <label className="grid gap-2 text-sm">
                        <span className="font-heading text-xs tracking-[0.14em] text-white/55 uppercase">Reason for declining (optional, shown to the manager)</span>
                        <textarea
                          className="min-h-20 rounded-lg border border-white/20 bg-transparent px-3 py-2 text-white"
                          maxLength={500}
                          value={reasons[request.id] ?? ""}
                          onChange={(event) => setReasons((current) => ({ ...current, [request.id]: event.target.value }))}
                        />
                      </label>
                      <div className="flex flex-wrap gap-3">
                        <Button type="button" className="bg-red text-white hover:bg-red/90" disabled={busy === request.id} onClick={() => void declineRequest(request)}>
                          Confirm decline
                        </Button>
                        <Button type="button" variant="outline" className={secondaryButton} onClick={() => setDeclining(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button type="button" variant="outline" className={secondaryButton} disabled={busy === request.id} onClick={() => setDeclining(request.id)}>
                      Decline
                    </Button>
                  )}
                </div>
              </section>
            );
          })
        : null}

      {showAgents
        ? gate.batches.map((batch) => (
            <section key={batch.id} className={`mt-10 overflow-x-auto ${card}`} aria-label={`Batch ${batch.id}`}>
              <h2 className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
                Batch {batch.id} · {batch.entryCount} {batch.entryCount === 1 ? "entry" : "entries"} · {batch.total}
              </h2>
              <p className="mt-2 text-sm text-white/60">
                Proposed by {batch.agentName}, {when(batch.createdAt)}. Expires {when(batch.expiresAt)}. Check {batch.summaryHash.slice(0, 12)}.
              </p>
              <table className="mt-4 w-full text-sm">
                <thead>
                  <tr>
                    <th className={th}>Car</th>
                    <th className={th}>Date</th>
                    <th className={th}>Category</th>
                    <th className={th}>Amount</th>
                    <th className={th}>Note</th>
                    <th className={th}>Decision</th>
                  </tr>
                </thead>
                <tbody>
                  {batch.entries.map((entry) => (
                    <tr
                      key={entry.position}
                      className={`border-t border-white/10 ${entry.decision === "declined" ? "opacity-60" : ""}`}
                      aria-label={`Line ${entry.position}, ${entry.decision}`}
                    >
                      <td className={td}>{entry.car}</td>
                      <td className={`${td} tabular-nums`}>{entry.entryDate}</td>
                      <td className={td}>{entry.category}</td>
                      <td className={`${td} tabular-nums ${entry.decision === "declined" ? "line-through" : ""}`}>{entry.amount}</td>
                      <td className={td}>
                        {entry.note ?? <span className="text-white/55">No note</span>}
                        {entry.existingExpenseId !== null ? (
                          <span className="mt-1 block text-xs text-gold">Same entry already exists (expense {entry.existingExpenseId}).</span>
                        ) : null}
                      </td>
                      <td className={`${td} whitespace-nowrap`}>
                        {entry.decision === "pending" ? (
                          <span className="flex gap-2">
                            <Button
                              type="button"
                              size="sm"
                              disabled={busy === batch.id}
                              aria-label={`Approve line ${entry.position}`}
                              onClick={() => void decide(batch, [entry.position], "approved")}
                            >
                              Approve
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={lineDecline}
                              disabled={busy === batch.id}
                              aria-label={`Decline line ${entry.position}`}
                              onClick={() => void decide(batch, [entry.position], "declined")}
                            >
                              Decline
                            </Button>
                          </span>
                        ) : entry.decision === "approved" ? (
                          <span className="font-heading text-xs tracking-[0.14em] text-gold uppercase">Approved</span>
                        ) : (
                          <span className="font-heading text-xs tracking-[0.14em] text-white/60 uppercase">Declined</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-4 text-sm text-white/60">
                {batch.entryCount - batch.pendingLines} of {batch.entryCount} lines decided
                {batch.approvedLines > 0 ? `, ${batch.approvedTotal} approved so far` : ""}. Each decision is final. Nothing is saved until
                every line has one.
              </p>
              <div className="mt-4 flex flex-wrap gap-3">
                <Button
                  type="button"
                  disabled={busy === batch.id || batch.pendingLines === 0}
                  onClick={() => void decide(batch, pendingPositions(batch), "approved")}
                >
                  {busy === batch.id ? "Working" : "Approve all"}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className={secondaryButton}
                  disabled={busy === batch.id || batch.pendingLines === 0}
                  onClick={() => void decide(batch, pendingPositions(batch), "declined")}
                >
                  Decline all
                </Button>
              </div>
            </section>
          ))
        : null}
    </PortalShell>
  );
}
