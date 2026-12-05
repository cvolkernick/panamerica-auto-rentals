"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalForbidden, PortalLogin, PortalLogout, PortalNotice, PortalShell } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import type { SessionJson } from "@/lib/portal/types";

// Approval step for expense batches proposed by a team agent (docs/team-connector.md). Nothing is
// written until an admin approves here, and the approval carries the hash of exactly what is shown.
// The page only reads and decides through the admin-session API; it holds no token.

const secondaryButton =
  "h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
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
  existingExpenseId: number | null;
};

type Batch = {
  id: number;
  status: string;
  agentName: string;
  createdAt: string;
  expiresAt: string;
  total: string;
  entryCount: number;
  summaryHash: string;
  entries: BatchEntry[];
};

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "not-admin" }
  | { kind: "error" }
  | { kind: "ready"; batches: Batch[]; migrationPending: boolean };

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

  async function decide(batch: Batch, approve: boolean) {
    setMessage("");
    setBusy(batch.id);
    const result = await portalRequest<{ batch: Batch }>(`${LIST_PATH}/${batch.id}/${approve ? "approve" : "reject"}`, {
      method: "POST",
      body: approve ? { summaryHash: batch.summaryHash } : {},
    });
    setBusy(null);
    if (!result.ok) {
      const reason = result.error?.reason;
      setMessage(
        reason === "batch_expired"
          ? `Batch ${batch.id} expired. Ask for a new proposal.`
          : `Batch ${batch.id} could not be ${approve ? "approved" : "rejected"} (${reason ?? "error"}). Reload and check.`
      );
    } else {
      setMessage(approve ? `Batch ${batch.id} approved. The agent can now write exactly these entries, once.` : `Batch ${batch.id} rejected.`);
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
          Expenses an agent proposes wait here. Nothing is saved until you approve the exact list below.{" "}
          <Link href="/admin/" className="text-gold hover:underline">
            Back to owners and cars
          </Link>
          .
        </>
      }
      actions={<PortalLogout onDone={() => setReloadToken((value) => value + 1)} />}
    >
      {gate.migrationPending ? <PortalNotice>Expense approvals are not set up yet (migration 0016 pending).</PortalNotice> : null}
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
              </tr>
            </thead>
            <tbody>
              {batch.entries.map((entry) => (
                <tr key={entry.position} className="border-t border-white/10">
                  <td className={td}>{entry.car}</td>
                  <td className={`${td} tabular-nums`}>{entry.entryDate}</td>
                  <td className={td}>{entry.category}</td>
                  <td className={`${td} tabular-nums`}>{entry.amount}</td>
                  <td className={td}>
                    {entry.note ?? <span className="text-white/55">No note</span>}
                    {entry.existingExpenseId !== null ? (
                      <span className="mt-1 block text-xs text-gold">Same entry already exists (expense {entry.existingExpenseId}).</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-6 flex flex-wrap gap-3">
            <Button type="button" disabled={busy === batch.id} onClick={() => void decide(batch, true)}>
              {busy === batch.id ? "Working" : "Approve these entries"}
            </Button>
            <Button
              type="button"
              variant="outline"
              className={secondaryButton}
              disabled={busy === batch.id}
              onClick={() => void decide(batch, false)}
            >
              Reject
            </Button>
          </div>
        </section>
      ))}
    </PortalShell>
  );
}
