"use client";

import Link from "next/link";
import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { W9Facts } from "@/components/portal/w9-section";
import { PortalForbidden, PortalLogin, PortalNotice, PortalShell } from "@/components/portal/ui";
import { AdminNav } from "@/components/portal/admin-nav";
import { Button } from "@/components/ui/button";
import { maskTin, type W9AdminDetailJson, type W9AdminListRow } from "@/lib/portal/w9";
import type { SessionJson } from "@/lib/portal/types";

// Admin W-9 status (docs/w9.md). The list never carries a full tax ID. The full record is fetched
// only when an admin opens one account, and is dropped from memory when it is closed.

const secondaryButton =
  "h-10 border-white/25 bg-transparent px-4 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const card = "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";
const th = "py-2 pr-4 text-left font-heading text-xs tracking-[0.14em] text-white/55 uppercase";
const td = "py-3 pr-4 align-top text-white/90";

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "not-admin" }
  | { kind: "error" }
  | { kind: "ready"; accounts: W9AdminListRow[]; migrationPending: boolean };

function roleText(row: W9AdminListRow): string {
  const roles = [row.roles.owner ? "Owner" : null, row.roles.manager ? "Manager" : null, row.roles.admin ? "Admin" : null];
  return roles.filter(Boolean).join(", ");
}

function day(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "America/New_York" });
}

export function W9Admin() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [open, setOpen] = useState<{ accountId: number; w9: W9AdminDetailJson; showTin: boolean } | null>(null);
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
      const list = await portalRequest<{ accounts: W9AdminListRow[]; migrationPending: boolean }>("/api/portal/admin/w9");
      if (cancelled) return;
      if (list.status === 403) return setGate({ kind: "not-admin" });
      if (!list.ok || !list.data) return setGate({ kind: "error" });
      setGate({ kind: "ready", accounts: list.data.accounts, migrationPending: list.data.migrationPending });
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  async function openDetail(accountId: number) {
    setMessage("");
    setBusy(accountId);
    const result = await portalRequest<{ w9: W9AdminDetailJson }>(`/api/portal/admin/w9/${accountId}`);
    setBusy(null);
    if (!result.ok || !result.data) {
      setOpen(null);
      setMessage(
        result.error?.error === "w9_unconfigured"
          ? "The W-9 encryption key is not set, so W-9s cannot be opened."
          : result.error?.error === "w9_unreadable"
            ? "This W-9 could not be decrypted. Ask the person to submit it again."
            : "Could not open this W-9."
      );
      return;
    }
    setOpen({ accountId, w9: result.data.w9, showTin: false });
  }

  if (gate.kind === "signed-out") return <PortalLogin onSuccess={() => setReloadToken((v) => v + 1)} />;
  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;
  if (gate.kind !== "ready") {
    const text =
      gate.kind === "loading" ? "Loading." : gate.kind === "not-admin" ? "This page is for admins." : "Could not load the page. Refresh and try again.";
    return (
      <PortalShell eyebrow="Admin" title="W-9s">
        <PortalNotice>{text}</PortalNotice>
      </PortalShell>
    );
  }

  const onFile = gate.accounts.filter((row) => row.onFile).length;

  return (
    <PortalShell
      eyebrow="Admin"
      title="W-9s"
      lede={
        <>
          {onFile} of {gate.accounts.length} portal accounts have a W-9 on file. Owners and managers submit theirs
          from their own portal page. Open one to see the full record.{" "}
          <Link href="/admin/" className="text-gold hover:underline">
            Back to owners and cars
          </Link>
          .
        </>
      }
      actions={<AdminNav current="w9" onLogout={() => setReloadToken((v) => v + 1)} />}
    >
      {gate.migrationPending ? <PortalNotice>W-9 storage is not set up yet (migration 0015 pending).</PortalNotice> : null}
      {message ? <PortalNotice>{message}</PortalNotice> : null}

      <section className={`mt-10 overflow-x-auto ${card}`} aria-label="W-9 status by account">
        <table className="w-full text-sm">
          <thead>
            <tr>
              <th className={th}>Account</th>
              <th className={th}>Role</th>
              <th className={th}>W-9</th>
              <th className={th}>Tax ID</th>
              <th className={th}>Updated</th>
              <th className={th}>
                <span className="sr-only">Open</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {gate.accounts.map((row) => (
              <tr key={row.accountId} className="border-t border-white/10">
                <td className={td}>
                  <span className="block text-white">{row.name}</span>
                  <span className="block text-white/60 wrap-anywhere">{row.email}</span>
                </td>
                <td className={td}>{roleText(row)}</td>
                <td className={td}>{row.onFile ? "On file" : <span className="text-white/55">Missing</span>}</td>
                <td className={`${td} tabular-nums`}>
                  {row.onFile && row.tinType && row.tinLast4 ? `${row.tinType.toUpperCase()} ${maskTin(row.tinType, row.tinLast4)}` : ""}
                </td>
                <td className={td}>{day(row.updatedAt)}</td>
                <td className={td}>
                  {row.onFile ? (
                    open?.accountId === row.accountId ? (
                      <Button type="button" variant="outline" className={secondaryButton} onClick={() => setOpen(null)}>
                        Close
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="outline"
                        className={secondaryButton}
                        disabled={busy === row.accountId}
                        onClick={() => void openDetail(row.accountId)}
                      >
                        {busy === row.accountId ? "Opening" : "Open"}
                      </Button>
                    )
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {open ? (
        <section className={`mt-10 ${card}`} aria-labelledby="w9-detail-title">
          <h2 id="w9-detail-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
            W-9 for {gate.accounts.find((row) => row.accountId === open.accountId)?.name ?? `account ${open.accountId}`}
          </h2>
          <W9Facts
            w9={open.w9}
            tin={
              <span className="inline-flex flex-wrap items-center gap-3">
                <span>{open.showTin ? open.w9.tinFormatted : open.w9.tinMasked}</span>
                <button
                  type="button"
                  className="font-heading text-xs tracking-[0.14em] text-gold uppercase hover:text-white"
                  onClick={() => setOpen({ ...open, showTin: !open.showTin })}
                >
                  {open.showTin ? "Hide" : "Show full"}
                </button>
              </span>
            }
          />
          <div className="mt-6">
            <Button type="button" variant="outline" className={secondaryButton} onClick={() => setOpen(null)}>
              Close
            </Button>
          </div>
        </section>
      ) : null}
    </PortalShell>
  );
}
