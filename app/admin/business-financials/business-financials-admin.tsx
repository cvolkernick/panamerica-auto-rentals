"use client";

import { useEffect, useState, type FormEvent } from "react";

import { portalRequest, portalUpload } from "@/components/portal/api";
import { AdminNav } from "@/components/portal/admin-nav";
import { FileLink } from "@/components/portal/file-link";
import { dollarsToCents } from "@/components/portal/my-costs";
import { PortalField, PortalForbidden, PortalLogin, PortalNotice, PortalShell, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import type { BusinessEntryJson, BusinessFinancialsJson, BusinessKind } from "@/lib/portal/business-financials";
import { formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";
import { moneyToneClass } from "@/lib/portal/money-tone";
import { RECEIPT_ACCEPT, RECEIPT_MAX_BYTES, receiptSizeLabel, type ReceiptRef } from "@/lib/portal/receipt-ui";
import type { SessionJson } from "@/lib/portal/types";

/**
 * Admin business financials (migration 0033). The business's own books: operating expenses it pays and keeps
 * (not reimbursed, not passed to an owner, not paid by a manager) and revenue it keeps (management fees rolled up
 * from the portal statements plus manual entries). Admin only; the API answers 403 to owners and managers.
 *
 * Receipts (migration 0040): a business expense can carry one PDF or image receipt (PDF, JPG, PNG or HEIC, up to
 * 10 MB), attached when adding or editing it and opened through the admin-only file route in its own tab.
 */

type State =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "error"; message?: string }
  | { kind: "ready"; data: BusinessFinancialsJson };

type PeriodChoice = { period: "all" | "ytd" | "month"; month: string };

const controlClass = portalInputClass + " w-full min-w-0 [color-scheme:dark]";
const primaryButton = "h-11 bg-red px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-red/90";
const ghostButton = "font-heading text-xs tracking-[0.14em] text-gold uppercase hover:text-white";
const cardButton =
  "h-10 flex-1 rounded-md font-heading text-xs tracking-[0.14em] text-gold uppercase ring-1 ring-white/15 hover:bg-white/10 hover:text-white";

const EXPENSE_CATEGORIES = ["Equipment & Cleaning", "Supplies", "Software", "Marketing", "Insurance", "Fees & Licenses", "Other"];
const REVENUE_CATEGORIES = ["Onboarding", "Partner fees", "Admin fees", "Consulting", "Other"];

const KIND_LABEL: Record<BusinessKind, { title: string; singular: string; empty: string }> = {
  expenses: { title: "Business expenses", singular: "expense", empty: "No business expenses in this period." },
  revenues: { title: "Manual business revenue", singular: "revenue entry", empty: "No manual business revenue in this period." },
};

function todayEasternDate(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

function queryFor(choice: PeriodChoice): string {
  if (choice.period === "month" && /^\d{4}-\d{2}$/.test(choice.month)) return "?month=" + choice.month;
  return "?period=" + (choice.period === "ytd" ? "ytd" : "all");
}

function signedUsd(cents: number): string {
  return cents < 0 ? "−" + formatUsdFromCents(-cents) : formatUsdFromCents(cents);
}

function shortDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function BusinessFinancialsAdmin() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [reload, setReload] = useState(0);
  const [choice, setChoice] = useState<PeriodChoice>({ period: "ytd", month: "" });

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.status === 401) return setState({ kind: "signed-out" });
      if (session.status === 403) return setState({ kind: "forbidden", email: session.error?.email });
      const result = await portalRequest<BusinessFinancialsJson>("/api/portal/admin/business-financials" + queryFor(choice));
      if (cancelled) return;
      if (result.status === 403) return setState({ kind: "forbidden", email: session.data?.email });
      if (result.status === 409) return setState({ kind: "error", message: "Business financials are not set up yet (migration 0033)." });
      if (!result.ok || !result.data) return setState({ kind: "error" });
      setState({ kind: "ready", data: result.data });
    })();
    return () => {
      cancelled = true;
    };
  }, [reload, choice]);

  if (state.kind === "signed-out") return <PortalLogin onSuccess={() => setReload((value) => value + 1)} />;
  if (state.kind === "forbidden") return <PortalForbidden email={state.email} />;
  const refresh = () => setReload((value) => value + 1);

  return (
    <PortalShell
      eyebrow="Admin"
      title="Business financials"
      lede={
        <>
          The business&apos;s own books: management fees from portal trips plus other revenue the business keeps, less
          operating expenses the business pays itself (not reimbursed, not an owner&apos;s, not a manager&apos;s). Admin only.
        </>
      }
      actions={<AdminNav current="business" onLogout={refresh} />}
    >
      <PeriodPicker choice={choice} onChange={setChoice} />
      {state.kind === "loading" ? <PortalNotice>Loading.</PortalNotice> : null}
      {state.kind === "error" ? <PortalNotice>{state.message ?? "Could not load business financials. Refresh and try again."}</PortalNotice> : null}
      {state.kind === "ready" ? (
        <>
          <Summary data={state.data} />
          <EntrySection kind="revenues" entries={state.data.revenues} onSaved={refresh} />
          <EntrySection kind="expenses" entries={state.data.expenses} onSaved={refresh} receiptsEnabled={state.data.receiptsEnabled === true} />
          <PortalTripMonths data={state.data} />
        </>
      ) : null}
    </PortalShell>
  );
}

function PeriodPicker({ choice, onChange }: { choice: PeriodChoice; onChange: (next: PeriodChoice) => void }) {
  const [month, setMonth] = useState(choice.month);
  const tab = (period: PeriodChoice["period"], label: string) => (
    <button
      type="button"
      aria-pressed={choice.period === period}
      className={
        "h-10 rounded-md px-4 font-heading text-xs tracking-[0.14em] uppercase ring-1 " +
        (choice.period === period ? "bg-gold/15 text-gold ring-gold/40" : "text-white/75 ring-white/15 hover:bg-white/10")
      }
      onClick={() => {
        if (period === "month") {
          const next = month || todayEasternDate().slice(0, 7);
          setMonth(next);
          onChange({ period, month: next });
        } else onChange({ period, month });
      }}
    >
      {label}
    </button>
  );
  return (
    <section className="mt-8 flex flex-wrap items-end gap-3 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10" aria-label="Period">
      {tab("ytd", "Year to date")}
      {tab("all", "All time")}
      {tab("month", "Month")}
      {choice.period === "month" ? (
        <label className="flex items-center gap-2 text-sm text-white/70">
          <span className="sr-only">Month</span>
          <input
            type="month"
            className={portalInputClass + " h-10 w-44 [color-scheme:dark]"}
            value={month}
            onChange={(event) => {
              setMonth(event.target.value);
              if (/^\d{4}-\d{2}$/.test(event.target.value)) onChange({ period: "month", month: event.target.value });
            }}
          />
        </label>
      ) : null}
    </section>
  );
}

function Summary({ data }: { data: BusinessFinancialsJson }) {
  const s = data.summary;
  return (
    <section className="mt-6 grid gap-4 md:grid-cols-3" aria-label={"Summary, " + data.period.label}>
      <div className="min-w-0 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10">
        <p className="font-heading text-xs tracking-[0.16em] text-white/65 uppercase">Gross business revenue</p>
        <p className="mt-2 text-2xl font-bold text-white tabular-nums" data-testid="bf-gross">{formatUsdFromCents(s.grossRevenueCents)}</p>
        <dl className="mt-2 space-y-1 text-xs text-white/60">
          <div className="flex justify-between gap-3">
            <dt>{data.managementFees.label}</dt>
            <dd className="tabular-nums">{formatUsdFromCents(s.managementFeeCents)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="min-w-0">{data.retainedExtras.label}</dt>
            <dd className="tabular-nums" data-testid="bf-retained-extras">{formatUsdFromCents(s.retainedExtrasCents)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt className="min-w-0">{data.renterReimbursements.label}</dt>
            <dd className="tabular-nums" data-testid="bf-renter-reimbursements">{formatUsdFromCents(s.renterReimbursementsCents)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt>Manual business revenue</dt>
            <dd className="tabular-nums">{formatUsdFromCents(s.manualRevenueCents)}</dd>
          </div>
        </dl>
      </div>
      <div className="min-w-0 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10">
        <p className="font-heading text-xs tracking-[0.16em] text-white/65 uppercase">Business expenses</p>
        <p className="mt-2 text-2xl font-bold text-white tabular-nums" data-testid="bf-expenses">{formatUsdFromCents(s.totalExpensesCents)}</p>
        <dl className="mt-2 space-y-1 text-xs text-white/60">
          <div className="flex justify-between gap-3">
            <dt>{data.managerPay.label}</dt>
            <dd className="tabular-nums" data-testid="bf-manager-pay">{formatUsdFromCents(s.managerPayCents)}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt>
              Operating expenses · {data.expenses.length} {data.expenses.length === 1 ? "entry" : "entries"}
            </dt>
            <dd className="tabular-nums">{formatUsdFromCents(s.operatingExpensesCents)}</dd>
          </div>
        </dl>
      </div>
      <div className="min-w-0 rounded-xl bg-navy-mid p-5 ring-1 ring-gold/30">
        <p className="font-heading text-xs tracking-[0.16em] text-white/65 uppercase">Net profit</p>
        <p className={"mt-2 text-2xl font-bold tabular-nums " + moneyToneClass(s.netProfitCents)} data-testid="bf-net">
          {signedUsd(s.netProfitCents)}
        </p>
        <p className="mt-2 text-xs text-white/60">
          {data.period.label} · gross business revenue minus business expenses (manager pay and operating expenses)
        </p>
      </div>
    </section>
  );
}

type Draft = { name: string; category: string; amount: string; entryDate: string; note: string };

function emptyDraft(): Draft {
  return { name: "", category: "", amount: "", entryDate: todayEasternDate(), note: "" };
}

function draftFrom(entry: BusinessEntryJson): Draft {
  return {
    name: entry.name,
    category: entry.category,
    amount: (entry.amountCents / 100).toFixed(2),
    entryDate: entry.entryDate,
    note: entry.note ?? "",
  };
}

function EntrySection({
  kind,
  entries,
  onSaved,
  receiptsEnabled = false,
}: {
  kind: BusinessKind;
  entries: BusinessEntryJson[];
  onSaved: () => void;
  receiptsEnabled?: boolean;
}) {
  const labels = KIND_LABEL[kind];
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<number | null>(null);
  const total = entries.reduce((sum, entry) => sum + entry.amountCents, 0);

  const remove = async (entry: BusinessEntryJson) => {
    if (!window.confirm("Delete " + entry.name + "?")) return;
    const result = await portalRequest("/api/portal/admin/business-financials/" + kind + "/" + entry.id, { method: "DELETE" });
    if (result.ok) onSaved();
  };

  const startEdit = (id: number) => {
    setEditing(id);
    setAdding(false);
  };

  const editForm = (entry: BusinessEntryJson) => (
    <EntryForm
      kind={kind}
      id={entry.id}
      initial={draftFrom(entry)}
      receipt={entry.receipt ?? null}
      receiptsEnabled={receiptsEnabled}
      submitLabel="Save"
      onCancel={() => setEditing(null)}
      onSaved={() => {
        setEditing(null);
        onSaved();
      }}
    />
  );

  return (
    <section className="mt-6 min-w-0 rounded-xl bg-navy-mid p-4 ring-1 ring-white/10 sm:p-6" aria-label={labels.title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-heading text-sm tracking-[0.16em] text-gold uppercase">{labels.title}</h2>
        {!adding ? (
          <button type="button" className={ghostButton} onClick={() => { setAdding(true); setEditing(null); }}>
            Add {labels.singular}
          </button>
        ) : null}
      </div>
      {adding ? (
        <EntryForm
          kind={kind}
          initial={emptyDraft()}
          receiptsEnabled={receiptsEnabled}
          submitLabel={"Add " + labels.singular}
          onCancel={() => setAdding(false)}
          onSaved={() => { setAdding(false); onSaved(); }}
        />
      ) : null}
      {entries.length === 0 ? (
        <p className="mt-4 text-sm text-white/60">{labels.empty}</p>
      ) : (
        <>
          <div className="mt-4 hidden md:block">
            <table className="w-full text-left text-sm text-white">
              <thead className="text-white/65">
                <tr>
                  <th className="py-1 pr-2 font-normal">Date</th>
                  <th className="py-1 pr-2 font-normal">Name</th>
                  <th className="py-1 pr-2 font-normal">Category</th>
                  <th className="py-1 pr-2 text-right font-normal">Amount</th>
                  <th className="py-1 font-normal" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) =>
                  editing === entry.id ? (
                    <tr key={entry.id} className="border-t border-white/10">
                      <td colSpan={5} className="py-2">
                        {editForm(entry)}
                      </td>
                    </tr>
                  ) : (
                    <tr key={entry.id} className="border-t border-white/10 align-top">
                      <td className="py-2 pr-2 whitespace-nowrap text-white/80">{shortDate(entry.entryDate)}</td>
                      <td className="py-2 pr-2">
                        {entry.name}
                        {entry.note ? <span className="block max-w-[260px] text-xs text-white/60">{entry.note}</span> : null}
                        {entry.receipt ? (
                          <span className="mt-1 block text-xs" data-testid="bf-receipt-link">
                            <FileLink file={entry.receipt} label="Receipt" detail={false} />
                          </span>
                        ) : null}
                      </td>
                      <td className="py-2 pr-2 text-white/80">{entry.category}</td>
                      <td className="py-2 pr-2 text-right tabular-nums">{formatUsdFromCents(entry.amountCents)}</td>
                      <td className="py-2 text-right whitespace-nowrap">
                        <button type="button" className={ghostButton} onClick={() => startEdit(entry.id)}>
                          Edit
                        </button>
                        <button type="button" className={ghostButton + " ml-3"} onClick={() => remove(entry)}>
                          Delete
                        </button>
                      </td>
                    </tr>
                  )
                )}
              </tbody>
              <tfoot>
                <tr className="border-t border-white/20 font-bold">
                  <td className="py-2 pr-2" colSpan={3}>Total</td>
                  <td className="py-2 pr-2 text-right tabular-nums">{formatUsdFromCents(total)}</td>
                  <td />
                </tr>
              </tfoot>
            </table>
          </div>
          <ul className="mt-4 space-y-3 md:hidden" aria-label={labels.title + " list"}>
            {entries.map((entry) =>
              editing === entry.id ? (
                <li key={entry.id} className="min-w-0">{editForm(entry)}</li>
              ) : (
                <li key={entry.id} className="min-w-0 rounded-lg bg-navy p-4 ring-1 ring-white/10" data-testid={"bf-card-" + kind}>
                  <div className="flex items-start justify-between gap-3">
                    <p className="min-w-0 font-semibold break-words text-white">{entry.name}</p>
                    <p className="shrink-0 text-right font-semibold text-white tabular-nums">{formatUsdFromCents(entry.amountCents)}</p>
                  </div>
                  {entry.note ? <p className="mt-1 text-xs break-words text-white/60">{entry.note}</p> : null}
                  {entry.receipt ? (
                    <p className="mt-1 text-xs">
                      <FileLink file={entry.receipt} label="Receipt" detail={false} />
                    </p>
                  ) : null}
                  <p className="mt-2 flex flex-wrap gap-x-2 text-xs text-white/70">
                    <span>{shortDate(entry.entryDate)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="break-words">{entry.category}</span>
                  </p>
                  <div className="mt-3 flex gap-2">
                    <button type="button" className={cardButton} onClick={() => startEdit(entry.id)}>
                      Edit
                    </button>
                    <button type="button" className={cardButton} onClick={() => remove(entry)}>
                      Delete
                    </button>
                  </div>
                </li>
              )
            )}
            <li className="flex items-center justify-between border-t border-white/20 px-1 pt-3 font-bold text-white">
              <span>Total</span>
              <span className="tabular-nums">{formatUsdFromCents(total)}</span>
            </li>
          </ul>
        </>
      )}
    </section>
  );
}

function EntryForm({
  kind,
  id,
  initial,
  receipt = null,
  receiptsEnabled = false,
  submitLabel,
  onCancel,
  onSaved,
}: {
  kind: BusinessKind;
  id?: number;
  initial: Draft;
  receipt?: ReceiptRef | null;
  receiptsEnabled?: boolean;
  submitLabel: string;
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const prefix = "bf-" + kind + "-" + (id ?? "new");
  const takesReceipt = kind === "expenses";
  const fileError = (result: { status: number; error: unknown }) => {
    const code = (result.error as { error?: string } | null)?.error;
    if (code === "receipts_unavailable") return "Receipt upload is not switched on yet. Remove the file to save without it.";
    if (result.status === 413) return "That file is over 10 MB.";
    const fields = (result.error as { fields?: Record<string, string> } | null)?.fields;
    return fields ? Object.values(fields)[0] : "Could not save the receipt. Try again.";
  };

  const removeReceipt = async () => {
    if (!id || !window.confirm("Remove this receipt from the expense? The expense stays.")) return;
    setBusy(true);
    const result = await portalRequest("/api/portal/admin/business-financials/expenses/" + id + "/file", { method: "DELETE" });
    setBusy(false);
    if (!result.ok) return setError("Could not remove the receipt.");
    onSaved();
  };
  const categories = kind === "expenses" ? EXPENSE_CATEGORIES : REVENUE_CATEGORIES;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const amountCents = dollarsToCents(draft.amount);
    if (!draft.name.trim()) return setError("Enter a name.");
    if (!draft.category.trim()) return setError("Enter a category.");
    if (amountCents === null) return setError("Enter an amount greater than zero, like 49.99.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.entryDate)) return setError("Pick a date.");
    if (file && file.size > RECEIPT_MAX_BYTES) return setError("That file is over 10 MB.");
    setBusy(true);
    setError(null);
    const body = { name: draft.name, category: draft.category, amountCents, entryDate: draft.entryDate, note: draft.note.trim() || null };
    const path = "/api/portal/admin/business-financials/" + kind + (id ? "/" + id : "");
    if (takesReceipt && file && !id) {
      // New expense with a receipt: one multipart request, so nothing is saved if the file is refused.
      const upload = new FormData();
      upload.set("data", JSON.stringify(body));
      upload.set("file", file);
      const created = await portalUpload(path, upload);
      setBusy(false);
      if (!created.ok) return setError(fileError(created));
      return onSaved();
    }
    const result = await portalRequest(path, { method: id ? "PATCH" : "POST", body });
    if (!result.ok) {
      setBusy(false);
      const fields = (result.error as { fields?: Record<string, string> } | null)?.fields;
      return setError(fields ? Object.values(fields)[0] : "Could not save. Try again.");
    }
    if (takesReceipt && file && id) {
      const upload = new FormData();
      upload.set("file", file);
      const attached = await portalUpload(path + "/file", upload, "PUT");
      if (!attached.ok) {
        setBusy(false);
        return setError("Saved the expense, but not the receipt: " + fileError(attached));
      }
    }
    setBusy(false);
    onSaved();
  };

  return (
    <form onSubmit={submit} className="mt-4 grid min-w-0 gap-4 rounded-lg bg-navy p-4 ring-1 ring-white/10 sm:grid-cols-6" aria-label={submitLabel}>
      <div className="sm:col-span-2">
        <PortalField id={prefix + "-name"} label="Name">
          <input id={prefix + "-name"} className={controlClass} value={draft.name} maxLength={120} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </PortalField>
      </div>
      <div className="sm:col-span-2">
        <PortalField id={prefix + "-category"} label="Category">
          <input
            id={prefix + "-category"}
            className={controlClass}
            list={prefix + "-categories"}
            value={draft.category}
            maxLength={60}
            onChange={(e) => setDraft({ ...draft, category: e.target.value })}
          />
          <datalist id={prefix + "-categories"}>
            {categories.map((category) => (
              <option key={category} value={category} />
            ))}
          </datalist>
        </PortalField>
      </div>
      <PortalField id={prefix + "-amount"} label="Amount ($)">
        <input id={prefix + "-amount"} className={controlClass} inputMode="decimal" value={draft.amount} placeholder="0.00" onChange={(e) => setDraft({ ...draft, amount: e.target.value })} />
      </PortalField>
      <PortalField id={prefix + "-date"} label="Date">
        <input id={prefix + "-date"} type="date" className={controlClass} value={draft.entryDate} onChange={(e) => setDraft({ ...draft, entryDate: e.target.value })} />
      </PortalField>
      <div className="sm:col-span-4">
        <PortalField id={prefix + "-note"} label="Note (optional)">
          <input id={prefix + "-note"} className={controlClass} value={draft.note} maxLength={500} onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
        </PortalField>
      </div>
      {takesReceipt ? (
        <div className="min-w-0 sm:col-span-6" data-testid={prefix + "-receipt"}>
          <PortalField id={prefix + "-file"} label="Receipt (optional)">
            {receiptsEnabled ? (
              <div className="space-y-2 text-sm text-white/75">
                {id && receipt ? (
                  <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span>Current file:</span>
                    <FileLink file={receipt} detail={false} />
                    <button type="button" className={ghostButton} disabled={busy} onClick={removeReceipt}>
                      Remove receipt
                    </button>
                  </p>
                ) : null}
                <input
                  id={prefix + "-file"}
                  type="file"
                  accept={RECEIPT_ACCEPT}
                  className="block w-full min-w-0 text-sm text-white/75 file:mr-3 file:rounded-md file:border-0 file:bg-white/10 file:px-3 file:py-2 file:font-heading file:text-xs file:tracking-[0.14em] file:text-gold file:uppercase"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
                <p className="text-xs text-white/55">
                  {file ? file.name + " · " + receiptSizeLabel(file.size) + (receipt ? " (replaces the current file)" : "") + ". " : ""}
                  One file. PDF, JPG, PNG or HEIC, up to 10 MB. Admins only; opens in its own tab.
                </p>
              </div>
            ) : (
              <p className="text-sm text-white/60">Receipt upload is not switched on yet. Expenses save without a file until it is.</p>
            )}
          </PortalField>
        </div>
      ) : null}
      <div className="flex items-end gap-3 sm:col-span-2">
        <Button type="submit" disabled={busy} className={primaryButton}>
          {busy ? "Saving" : submitLabel}
        </Button>
        <Button
          type="button"
          variant="outline"
          className="h-11 border-white/25 bg-transparent px-4 font-heading tracking-[0.14em] text-white uppercase hover:bg-white/10 hover:text-white"
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
      {error ? <p className="text-sm text-red-200 sm:col-span-6" role="alert">{error}</p> : null}
    </form>
  );
}

function MonthList({
  label,
  note,
  empty,
  rows,
  testId,
}: {
  label: string;
  note: string;
  empty: string;
  rows: { month: string; cents: number }[];
  testId: string;
}) {
  const total = rows.reduce((sum, row) => sum + row.cents, 0);
  return (
    <section className="min-w-0 rounded-xl bg-navy-mid p-4 ring-1 ring-white/10 sm:p-6" aria-label={label} data-testid={testId}>
      <h2 className="font-heading text-sm tracking-[0.16em] text-gold uppercase">{label}</h2>
      <p className="mt-2 text-xs text-white/60">{note}</p>
      {rows.length === 0 ? (
        <p className="mt-4 text-sm text-white/60">{empty}</p>
      ) : (
        <table className="mt-4 w-full text-left text-sm text-white">
          <tbody>
            {[...rows].reverse().map((row) => (
              <tr key={row.month} className="border-t border-white/10">
                <td className="py-2 pr-2 text-white/80">{formatMonthLabel(row.month)}</td>
                <td className="py-2 text-right tabular-nums">{formatUsdFromCents(row.cents)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-white/20 font-bold">
              <td className="py-2 pr-2">Total</td>
              <td className="py-2 text-right tabular-nums">{formatUsdFromCents(total)}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </section>
  );
}

function PortalTripMonths({ data }: { data: BusinessFinancialsJson }) {
  return (
    <div className="mt-6 grid gap-4 md:grid-cols-2">
      <MonthList
        label={data.managementFees.label}
        note="Revenue. Rolled up from every car's monthly statement (the same management fee the statements book, before manager pay). Read only."
        empty="No management fees in this period."
        rows={data.managementFees.months.map((row) => ({ month: row.month, cents: row.feeCents }))}
        testId="bf-fee-months"
      />
      <MonthList
        label={data.managerPay.label}
        note="Business expense. Each manager's accrued share, figured exactly as on the manager pages, totaled per month. Read only."
        empty="No manager pay in this period."
        rows={data.managerPay.months.map((row) => ({ month: row.month, cents: row.payCents }))}
        testId="bf-pay-months"
      />
      <MonthList
        label={data.retainedExtras.label}
        note="Revenue. Turo Extras and Wheelbase add-ons (after toll and fuel renter charges) kept by Panamerica, never owner income. Read only."
        empty="No retained extras in this period."
        rows={data.retainedExtras.months.map((row) => ({ month: row.month, cents: row.extrasCents }))}
        testId="bf-extras-months"
      />
      <MonthList
        label={data.renterReimbursements.label}
        note="Revenue. Tolls, gas and EV charging renters paid back (Turo trip reimbursements and matched Wheelbase toll and fuel charges), never owner income. Log the toll and fuel outlays as operating expenses so they net out. Read only."
        empty="No renter reimbursements in this period."
        rows={data.renterReimbursements.months.map((row) => ({ month: row.month, cents: row.reimbursementCents }))}
        testId="bf-reimbursement-months"
      />
    </div>
  );
}
