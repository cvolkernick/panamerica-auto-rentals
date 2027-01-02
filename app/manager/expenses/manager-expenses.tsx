"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";

import { portalRequest, portalUpload } from "@/components/portal/api";
import { FileLink } from "@/components/portal/file-link";
import { W9GateBanner } from "@/components/portal/w9-gate-banner";
import { PortalRoleSwitcher } from "@/components/portal/role-switcher";
import { PortalLogin, PortalLogout, PortalNotice, PortalShell, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { sessionRoleFlags } from "@/lib/portal/destinations";
import { EXPENSE_CATEGORY_LABELS, type ExpenseCategory } from "@/lib/portal/expenses";
import { dollarsToCents, formatUsdFromCents, todayEastern } from "@/lib/portal/ledger";
import { RECEIPT_ACCEPT } from "@/lib/portal/receipt-ui";
import { MAINTENANCE_CATEGORIES, type MaintenanceCategory } from "@/lib/portal/maintenance";
import type { MaintenanceItemJson, SessionJson } from "@/lib/portal/types";

const CATEGORIES = [
  "cleaning",
  "maintenance",
  "fuel",
  "parking",
  "tolls",
  "supplies",
  "insurance",
  "registration",
  "other",
] as const satisfies readonly ExpenseCategory[];

const card = "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";
const labelClass = "font-heading text-xs tracking-[0.16em] text-white/55 uppercase";
const selectClass = `${portalInputClass} [&>option]:text-black`;
const primaryButton = "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const tabOn = "h-11 bg-gold px-5 font-heading text-xs tracking-[0.16em] text-navy uppercase hover:bg-gold/90";
const tabOff =
  "h-11 border-white/25 bg-transparent px-5 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

type Window = { startDate: string; endDate: string | null };
type ManagedCar = {
  id: number;
  year: number;
  make: string;
  model: string;
  licensePlate: string;
  windows: Window[];
  current: boolean;
};
type Receipt = { id: number; name: string; type: string; sizeBytes: number };
type ExpenseRequest = {
  id: number;
  version: number;
  status: string;
  createdAt: string;
  decidedAt: string | null;
  declineReason: string | null;
  resubmitOf: number | null;
  resubmittedAs: { id: number; status: string } | null;
  canWithdraw: boolean;
  canResubmit: boolean;
  car: { id: number; year: number; make: string; model: string; licensePlate: string };
  entryDate: string;
  category: string;
  amountCents: number;
  note: string | null;
  billingSuggestion: "owner" | "internal" | null;
  billing: "owner" | "internal" | null;
  receipt: Receipt | null;
};
type ListResponse = { requests: ExpenseRequest[]; receiptsAvailable: boolean };
type SubmitResponse = { request: ExpenseRequest; receiptNotice: string | null; receiptsAvailable: boolean };

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "not-manager"; email: string; owner: boolean }
  | { kind: "error" }
  | { kind: "ready"; session: SessionJson; cars: ManagedCar[]; requests: ExpenseRequest[]; receiptsAvailable: boolean; migrationPending: boolean };

function carLabel(car: { year: number; make: string; model: string; licensePlate: string }): string {
  return `${car.year} ${car.make} ${car.model} · ${car.licensePlate}`;
}

function windowLabel(w: Window): string {
  return w.endDate ? `${w.startDate} to before ${w.endDate}` : `${w.startDate} to today`;
}

function categoryLabel(category: string): string {
  return category in EXPENSE_CATEGORY_LABELS ? EXPENSE_CATEGORY_LABELS[category as ExpenseCategory] : category;
}

function statusLabel(request: ExpenseRequest): string {
  if (request.status === "approved" && request.billing === "owner") return "Approved · billed to owner";
  if (request.status === "approved" && request.billing === "internal") return "Approved · internal";
  if (request.status === "approved") return "Approved";
  if (request.status === "declined") return "Declined";
  if (request.status === "withdrawn") return "Withdrawn";
  return "Pending review";
}

function statusClass(status: string): string {
  if (status === "declined") return "bg-red text-white";
  if (status === "approved") return "bg-gold/20 text-gold ring-1 ring-gold/40";
  if (status === "withdrawn") return "bg-white/10 text-white/70";
  return "bg-white/10 text-white";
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

export function initialExpenseCategory(search: string): ExpenseCategory {
  return new URLSearchParams(search).get("maintenanceItemId") ? "maintenance" : "cleaning";
}

export function ManagerExpenses() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [tab, setTab] = useState<"submit" | "list">("submit");
  const [carId, setCarId] = useState(() =>
    typeof window !== "undefined" ? (new URLSearchParams(window.location.search).get("carId") ?? "") : ""
  );
  const [entryDate, setEntryDate] = useState(todayEastern());
  const [category, setCategory] = useState<ExpenseCategory>(() =>
    initialExpenseCategory(typeof window !== "undefined" ? window.location.search : "")
  );
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [billing, setBilling] = useState<"" | "owner" | "internal">("");
  const [file, setFile] = useState<File | null>(null);
  const [resubmitOf, setResubmitOf] = useState<number | null>(null);
  const [maintMode, setMaintMode] = useState<"linked" | "unplanned">("linked");
  const [maintenanceItemId, setMaintenanceItemId] = useState(() =>
    typeof window !== "undefined" ? (new URLSearchParams(window.location.search).get("maintenanceItemId") ?? "") : ""
  );
  const [approvedItems, setApprovedItems] = useState<MaintenanceItemJson[]>([]);
  const [inlineTitle, setInlineTitle] = useState("");
  const [inlineCategory, setInlineCategory] = useState<MaintenanceCategory>("other");
  const [inlineVendor, setInlineVendor] = useState("");
  const [inlineDescription, setInlineDescription] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) return setGate({ kind: "signed-out" });
      if (session.network || !session.ok || !session.data) return setGate({ kind: "error" });
      const roles = sessionRoleFlags(session.data);
      if (!roles.manager) return setGate({ kind: "not-manager", email: session.data.email, owner: roles.owner === true });
      const [cars, list] = await Promise.all([
        portalRequest<{ cars: ManagedCar[] }>("/api/portal/manager/cars"),
        portalRequest<ListResponse>("/api/portal/manager/expense-requests"),
      ]);
      if (cancelled) return;
      if (!cars.ok || !cars.data) return setGate({ kind: "error" });
      const migrationPending = list.status === 409 && list.error?.reason === "migration_pending";
      if (!migrationPending && (!list.ok || !list.data)) return setGate({ kind: "error" });
      setGate({
        kind: "ready",
        session: session.data,
        cars: cars.data.cars,
        requests: list.data?.requests ?? [],
        receiptsAvailable: list.data?.receiptsAvailable ?? false,
        migrationPending,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (category !== "maintenance" || !carId) {
        if (!cancelled) setApprovedItems([]);
        return;
      }
      const res = await portalRequest<{ items: MaintenanceItemJson[] }>(`/api/portal/manager/cars/${carId}/maintenance`);
      if (cancelled || !res.ok || !res.data) return;
      setApprovedItems(res.data.items.filter((it) => it.approvalRound?.status === "approved"));
    })();
    return () => {
      cancelled = true;
    };
  }, [category, carId]);

  const selected = useMemo(() => {
    if (gate.kind !== "ready") return null;
    return gate.cars.find((car) => String(car.id) === carId) ?? null;
  }, [gate, carId]);

  if (gate.kind === "signed-out") return <PortalLogin onSuccess={() => setReloadToken((value) => value + 1)} />;
  if (gate.kind === "not-manager") {
    return (
      <PortalShell eyebrow="403" title="This login is not a manager">
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-white/70">
          Signed in as {gate.email}. Panamerica has not linked this login to a manager.
          {gate.owner ? (
            <>
              {" "}
              <Link href="/owner/" className="text-gold hover:underline">
                Open your cars
              </Link>
              .
            </>
          ) : null}
        </p>
      </PortalShell>
    );
  }
  if (gate.kind !== "ready") {
    return (
      <PortalShell eyebrow="Manager" title="Expense requests">
        <PortalNotice>{gate.kind === "loading" ? "Loading." : "Could not load expense requests. Refresh and try again."}</PortalNotice>
      </PortalShell>
    );
  }

  const pendingCount = gate.requests.filter((request) => request.status === "pending").length;

  function startResubmit(request: ExpenseRequest) {
    setTab("submit");
    setCarId(String(request.car.id));
    setEntryDate(request.entryDate);
    setCategory((CATEGORIES as readonly string[]).includes(request.category) ? (request.category as ExpenseCategory) : "other");
    setAmount((request.amountCents / 100).toFixed(2));
    setNote(request.note ?? "");
    setBilling(request.billingSuggestion ?? "");
    setFile(null);
    setResubmitOf(request.id);
    setError("");
    setMessage(`This will be a new request linked to declined request ${request.id}.`);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setMessage("");
    const amountCents = dollarsToCents(amount);
    if (!carId) return setError("Choose a car you manage.");
    if (!entryDate) return setError("Enter the date of the expense.");
    if (amountCents === null) return setError("Enter an amount greater than zero, like 62.00.");
    const body: Record<string, unknown> = {
      carId: Number(carId),
      entryDate,
      category,
      amountCents,
      note: note.trim() || null,
    };
    if (billing) body.billing = billing;
    if (resubmitOf) body.resubmitOf = resubmitOf;
    if (category === "maintenance") {
      if (maintMode === "linked") {
        if (!maintenanceItemId) return setError("Choose an approved maintenance item, or switch to Unplanned repair.");
        body.maintenanceItemId = Number(maintenanceItemId);
      } else {
        if (!inlineTitle.trim()) return setError("Enter a title for the unplanned repair.");
        body.inlineMaintenance = {
          title: inlineTitle.trim(),
          category: inlineCategory,
          vendor: inlineVendor.trim() || null,
          description: inlineDescription.trim() || null,
        };
      }
    }
    setBusy(true);
    const result = file
      ? await portalUpload<SubmitResponse>("/api/portal/manager/expense-requests", (() => {
          const form = new FormData();
          form.set("data", JSON.stringify(body));
          form.set("file", file);
          return form;
        })())
      : await portalRequest<SubmitResponse>("/api/portal/manager/expense-requests", { method: "POST", body });
    setBusy(false);
    if (!result.ok) {
      const fields = result.error?.fields;
      const first = fields ? Object.values(fields)[0] : null;
      setError(first ?? (result.error?.reason === "migration_pending" ? "Expense requests are not set up yet." : "The request was not saved. Check the form and try again."));
      return;
    }
    setMessage(result.data?.receiptNotice ?? "Submitted. Panamerica approves or declines it. Nothing is posted until it's approved.");
    setAmount("");
    setNote("");
    setFile(null);
    setResubmitOf(null);
    setBilling("");
    setTab("list");
    setReloadToken((value) => value + 1);
  }

  async function withdraw(request: ExpenseRequest) {
    setError("");
    setMessage("");
    setBusy(true);
    const result = await portalRequest<{ request: ExpenseRequest }>(`/api/portal/manager/expense-requests/${request.id}/withdraw`, {
      method: "POST",
      body: { version: request.version },
    });
    setBusy(false);
    if (!result.ok) {
      setError(
        result.error?.reason === "stale_version" || result.error?.reason === "withdrawn" || result.error?.reason === "already_decided"
          ? "That request changed. The list was reloaded."
          : "The request could not be withdrawn."
      );
    } else {
      setMessage(`Request ${request.id} was withdrawn.`);
    }
    setReloadToken((value) => value + 1);
  }

  return (
    <PortalShell
      eyebrow="Manager"
      title="Expense requests"
      lede={
        <>
          Ask Panamerica to cover something you paid for on a car you manage. Once approved, it goes on your payout due list and is paid with
          your regular payout.{" "}
          <Link href="/manager/" className="text-gold hover:underline">
            Back to managed cars
          </Link>
          .
        </>
      }
      switcher={<PortalRoleSwitcher roles={sessionRoleFlags(gate.session)} current="manager" />}
      actions={<PortalLogout onDone={() => setReloadToken((value) => value + 1)} />}
    >
      <W9GateBanner submitPath="/manager/#w9" />
      {gate.migrationPending ? (
        <PortalNotice>Expense requests are not set up yet (migration 0038 pending).</PortalNotice>
      ) : null}
      {!gate.receiptsAvailable && !gate.migrationPending ? (
        <PortalNotice>Receipt uploads aren&apos;t switched on yet. You can still submit a request without a file.</PortalNotice>
      ) : null}
      {message ? <PortalNotice>{message}</PortalNotice> : null}
      {error ? <PortalNotice>{error}</PortalNotice> : null}

      <div className="mt-8 flex flex-wrap gap-3">
        <Button type="button" className={tab === "submit" ? tabOn : tabOff} onClick={() => setTab("submit")}>
          Submit an expense
        </Button>
        <Button type="button" className={tab === "list" ? tabOn : tabOff} onClick={() => setTab("list")}>
          My requests ({gate.requests.length})
        </Button>
      </div>

      {tab === "submit" ? (
        <form className={`mt-8 grid gap-5 ${card}`} onSubmit={(event) => void onSubmit(event)}>
          {resubmitOf ? (
            <p className="text-sm text-white/70">
              Resubmitting declined request {resubmitOf}. This saves a new request. The declined one stays as it is.
            </p>
          ) : null}
          <label className="grid gap-2">
            <span className={labelClass}>Car</span>
            <select className={selectClass} value={carId} onChange={(event) => setCarId(event.target.value)} required>
              <option value="">Choose a car</option>
              {gate.cars.map((car) => (
                <option key={car.id} value={car.id}>
                  {carLabel(car)}
                  {car.current ? "" : " (managed before)"}
                </option>
              ))}
            </select>
            <span className="text-sm text-white/55">
              {selected ? `Your dates on this car: ${selected.windows.map(windowLabel).join(", ")}.` : "Only a car you manage, and only on a date inside your dates."}
            </span>
          </label>
          <div className="grid gap-5 sm:grid-cols-2">
            <label className="grid gap-2">
              <span className={labelClass}>Date of the expense</span>
              <input className={portalInputClass} type="date" max={todayEastern()} value={entryDate} onChange={(event) => setEntryDate(event.target.value)} required />
              <span className="text-sm text-white/55">Must fall inside your dates on that car, and not after today.</span>
            </label>
            <label className="grid gap-2">
              <span className={labelClass}>Amount (USD)</span>
              <input className={portalInputClass} inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="62.00" required />
            </label>
          </div>
          <label className="grid gap-2">
            <span className={labelClass}>Type</span>
            <select className={selectClass} value={category} onChange={(event) => setCategory(event.target.value as ExpenseCategory)}>
              {CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {EXPENSE_CATEGORY_LABELS[value]}
                </option>
              ))}
            </select>
          </label>
          {category === "maintenance" ? (
            <div className="grid gap-4 rounded-lg bg-navy/70 p-4 ring-1 ring-white/15" data-maintenance-reimbursement-section>
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  className={`rounded-md px-3 py-1.5 font-heading text-xs tracking-[0.14em] uppercase ${maintMode === "linked" ? "bg-gold font-bold text-navy" : "bg-white/10 text-white/80"}`}
                  onClick={() => setMaintMode("linked")}
                >
                  Link approved item
                </button>
                <button
                  type="button"
                  className={`rounded-md px-3 py-1.5 font-heading text-xs tracking-[0.14em] uppercase ${maintMode === "unplanned" ? "bg-gold font-bold text-navy" : "bg-white/10 text-white/80"}`}
                  data-unplanned-repair-toggle
                  onClick={() => setMaintMode("unplanned")}
                >
                  Unplanned repair (create inline)
                </button>
              </div>
              {maintMode === "linked" ? (
                <label className="grid gap-2">
                  <span className={labelClass}>Approved maintenance item</span>
                  <select
                    className={selectClass}
                    value={maintenanceItemId}
                    onChange={(event) => setMaintenanceItemId(event.target.value)}
                  >
                    <option value="">Choose an approved item for this car</option>
                    {approvedItems.map((it) => (
                      <option key={it.id} value={it.id}>
                        #{it.id} · {it.title} (Approved {formatUsdFromCents(it.approvalRound?.estimateCents ?? it.estimateCents ?? 0)})
                      </option>
                    ))}
                  </select>
                  <span className="text-xs text-white/55">
                    Only maintenance expenses need a linked item. Overruns above 15%, $100, or crossing $300 require a revised estimate first.
                  </span>
                </label>
              ) : (
                <div className="grid gap-3" data-inline-maintenance-fields>
                  <p className="text-xs text-amber-200/90">
                    Unplanned repairs at $300 or under go to admin like a normal expense. Unplanned repairs over $300 are flagged for admin review and notify the car owner by email.
                  </p>
                  <label className="grid gap-1">
                    <span className={labelClass}>Repair title</span>
                    <input
                      className={portalInputClass}
                      value={inlineTitle}
                      onChange={(e) => setInlineTitle(e.target.value)}
                      placeholder="Emergency alternator replacement"
                      maxLength={120}
                    />
                  </label>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="grid gap-1">
                      <span className={labelClass}>Maintenance category</span>
                      <select
                        className={selectClass}
                        value={inlineCategory}
                        onChange={(e) => setInlineCategory(e.target.value as MaintenanceCategory)}
                      >
                        {MAINTENANCE_CATEGORIES.map((c) => (
                          <option key={c} value={c}>
                            {c.replace(/_/g, " ")}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1">
                      <span className={labelClass}>Vendor (optional)</span>
                      <input
                        className={portalInputClass}
                        value={inlineVendor}
                        onChange={(e) => setInlineVendor(e.target.value)}
                        placeholder="Shop or roadside provider"
                        maxLength={120}
                      />
                    </label>
                  </div>
                  <label className="grid gap-1">
                    <span className={labelClass}>Details (optional)</span>
                    <textarea
                      className={`${portalInputClass} min-h-20 py-2`}
                      value={inlineDescription}
                      onChange={(e) => setInlineDescription(e.target.value)}
                      placeholder="Why the repair couldn't wait for pre-approval"
                      maxLength={1000}
                    />
                  </label>
                </div>
              )}
            </div>
          ) : null}
          <fieldset className="grid gap-2">
            <legend className={labelClass}>Who should this be billed to? (optional)</legend>
            <p className="text-sm text-white/55">A suggestion only. Panamerica decides when it reviews the request.</p>
            <div className="flex flex-wrap gap-4 text-sm text-white/80">
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="billing" checked={billing === ""} onChange={() => setBilling("")} />
                No preference
              </label>
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="billing" checked={billing === "owner"} onChange={() => setBilling("owner")} />
                Owner expense
              </label>
              <label className="inline-flex items-center gap-2">
                <input type="radio" name="billing" checked={billing === "internal"} onChange={() => setBilling("internal")} />
                Internal expense
              </label>
            </div>
          </fieldset>
          <label className="grid gap-2">
            <span className={labelClass}>Notes (optional)</span>
            <textarea
              className={`${portalInputClass} min-h-28 py-3`}
              maxLength={200}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="What the expense was"
            />
            <span className="text-sm text-white/55">Up to 200 characters. No guest names, emails or phone numbers.</span>
          </label>
          <label className="grid gap-2">
            <span className={labelClass}>Receipt or invoice</span>
            <input
              className="text-sm text-white/80 file:mr-3 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:py-2 file:font-heading file:text-xs file:tracking-[0.14em] file:text-white file:uppercase"
              type="file"
              accept={RECEIPT_ACCEPT}
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
            <span className="text-sm text-white/55">
              One file, PDF, JPG, PNG or HEIC, up to 10 MB. It is stored for reference only and is not read or scanned.
              {resubmitOf ? " Leave this empty to keep the receipt already on the declined request." : ""}
            </span>
          </label>
          <div className="flex flex-wrap items-center gap-4">
            <Button type="submit" className={primaryButton} disabled={busy || gate.migrationPending}>
              {busy ? "Working" : "Submit for review"}
            </Button>
            <p className="text-sm text-white/60">Panamerica approves or declines. Nothing is posted until it&apos;s approved.</p>
          </div>
        </form>
      ) : (
        <section className={`mt-8 ${card}`} aria-labelledby="my-requests-title">
          <h2 id="my-requests-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
            My expense requests
          </h2>
          <p className="mt-2 text-sm text-white/60">
            {pendingCount === 0 ? "Nothing is waiting for review." : `${pendingCount} waiting for review.`} Newest first.
          </p>
          {gate.requests.length === 0 ? <p className="mt-6 text-white/70">You have not submitted a request.</p> : null}
          <ul className="mt-6 grid gap-6">
            {gate.requests.map((request) => (
              <li key={request.id} className="border-t border-white/10 pt-6">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-xl font-bold text-white">
                      {formatUsdFromCents(request.amountCents)} · {categoryLabel(request.category)}
                    </p>
                    <p className="mt-1 text-sm text-white/70">
                      {carLabel(request.car)} · expense date {request.entryDate} · request #{request.id}
                    </p>
                  </div>
                  <span className={`rounded-full px-3 py-1 font-heading text-[10px] tracking-[0.14em] uppercase ${statusClass(request.status)}`}>
                    {statusLabel(request)}
                  </span>
                </div>
                {request.note ? <p className="mt-3 text-sm text-white/80">{request.note}</p> : null}
                {request.receipt ? (
                  <p className="mt-3 text-sm">
                    <FileLink file={request.receipt} label={request.receipt.name} />
                  </p>
                ) : null}
                {request.resubmittedAs ? (
                  <p className="mt-3 text-sm text-white/60">Resubmitted as #{request.resubmittedAs.id}.</p>
                ) : null}
                {request.status === "declined" && request.declineReason ? (
                  <p className="mt-3 rounded-lg bg-white/5 p-3 text-sm text-white/80">
                    <span className="font-heading text-xs tracking-[0.14em] text-white/55 uppercase">Reason from Panamerica. </span>
                    {request.declineReason}
                  </p>
                ) : null}
                {request.status === "approved" ? (
                  <p className="mt-3 text-sm text-white/60">
                    {request.billing === "internal"
                      ? "On your payout due list. Not charged to the car or its owner."
                      : "On your payout due list and posted to the car's expense ledger."}
                  </p>
                ) : null}
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  {request.canWithdraw ? (
                    <>
                      <Button type="button" variant="outline" className={secondaryButton} disabled={busy} onClick={() => void withdraw(request)}>
                        Withdraw request
                      </Button>
                      <span className="text-sm text-white/55">Submitted {when(request.createdAt)}. You can withdraw until Panamerica decides.</span>
                    </>
                  ) : null}
                  {request.canResubmit ? (
                    <>
                      <Button type="button" className={primaryButton} disabled={busy} onClick={() => startResubmit(request)}>
                        Resubmit as new
                      </Button>
                      <span className="text-sm text-white/55">A declined request can&apos;t be edited. The new one is linked to it.</span>
                    </>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </PortalShell>
  );
}
