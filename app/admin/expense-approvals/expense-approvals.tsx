"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalForbidden, PortalLogin, PortalNotice, PortalShell } from "@/components/portal/ui";
import { AdminNav } from "@/components/portal/admin-nav";
import { Button } from "@/components/ui/button";
import type { SessionJson } from "@/lib/portal/types";

// Approval step for expense batches proposed by a team agent (docs/team-connector.md). Nothing is
// written until an admin approves here. Each line is approved or declined on its own; the commit
// writes only the approved lines. Every decision carries the hash and version of exactly what is shown.
// The page only reads and decides through the admin-session API; it holds no token.

const secondaryButton =
  "h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const lineDecline =
  "border-white/25 bg-transparent text-white hover:bg-white/10 hover:text-white";
const card = "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";
const th = "py-2 pr-4 text-left font-heading text-xs tracking-[0.14em] text-white/55 uppercase";
const td = "py-3 pr-4 align-top text-white/90";

const LIST_PATH = "/api/portal/admin/team-expense-batches";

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

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "not-admin" }
  | { kind: "error" }
  | { kind: "ready"; batches: Batch[]; migrationPending: boolean };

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

export function ExpenseApprovals() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) return setGate({ kind: "signed-out" });
      if (session.status === 403) return setGate({ kind: "forbidden", email: session.error?.email });
      if (session.network || !session.ok || !session.data) return setGate({ kind: "error" });
      if (!session.data.owner.isAdmin) return setGate({ kind: "not-admin" });
      const list = await portalRequest<{ batches: Batch[] }>(LIST_PATH);
      if (cancelled) return;
      if (list.status === 403) return setGate({ kind: "not-admin" });
      if (list.status === 409 && list.error?.reason === "migration_pending") {
        return setGate({ kind: "ready", batches: [], migrationPending: true });
      }
      if (!list.ok || !list.data) return setGate({ kind: "error" });
      setGate({ kind: "ready", batches: list.data.batches, migrationPending: false });
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  // positions: the lines to decide in this request. Approve all / Decline all send every still-pending line.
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

  return (
    <PortalShell
      eyebrow="Admin"
      title="Expense approvals"
      lede={
        <>
          Expenses an agent proposes wait here. Nothing is saved until you approve, and only the lines you approve are saved.{" "}
          <Link href="/admin/" className="text-gold hover:underline">
            Back to owners and cars
          </Link>
          .
        </>
      }
      actions={<AdminNav current="approvals" onLogout={() => setReloadToken((value) => value + 1)} />}
    >
      {gate.migrationPending ? <PortalNotice>Expense approvals are not set up yet (migrations 0016 and 0017 pending).</PortalNotice> : null}
      {message ? <PortalNotice>{message}</PortalNotice> : null}
      {!gate.migrationPending && gate.batches.length === 0 ? (
        <PortalNotice>Nothing is waiting for approval.</PortalNotice>
      ) : null}

      {gate.batches.map((batch) => (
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
      ))}
    </PortalShell>
  );
}
