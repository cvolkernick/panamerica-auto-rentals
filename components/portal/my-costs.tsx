"use client";

import { useEffect, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";

import { portalRequest } from "@/components/portal/api";
import { formatMonthLabel, formatUsdFromCents } from "@/lib/portal/ledger";
import {
  COST_NAME_MAX,
  INSURANCE_OVERLAP_NOTE,
  LOAN_NOTE,
  looksLikeLoanPayment,
  netAfterCostsCents,
  type CostCategory,
  type CostFrequency,
} from "@/lib/portal/owner-costs";
import type { OwnerCostEntryJson, OwnerCostsJson } from "@/lib/portal/owner-costs-store";

/**
 * FE-81 "My costs" on the owner's vehicle page. Only the signed-in owner of the car sees it; the API
 * answers 404 for anyone else. These costs never change the statement, payouts or anything admins see:
 * the page adds a separate "Net after your costs" line under the owner share, and the lifetime P&L and
 * ROI shown here are labeled as after-your-costs figures.
 */

const FREQUENCY_LABEL: Record<CostFrequency, string> = { once: "One-time", monthly: "Monthly", yearly: "Yearly" };
const CATEGORY_LABEL: Record<CostCategory, string> = { insurance: "Insurance", loan: "Loan / car payment", other: "Other" };

const inputClass =
  "h-11 w-full rounded-md border border-white/20 bg-navy px-3 text-sm text-white placeholder:text-white/35 focus:border-gold focus:outline-none";
const primaryButton = "h-10 rounded-md bg-red px-5 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-red/90 disabled:opacity-60";
const ghostButton = "h-9 rounded-md px-3 font-heading text-[0.7rem] tracking-[0.14em] text-gold uppercase ring-1 ring-white/15 hover:bg-white/10";

function usd(cents: number): string {
  return cents < 0 ? "(" + formatUsdFromCents(-cents) + ")" : formatUsdFromCents(cents);
}

function longDate(iso: string | null): string {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, d)));
}

/** "$12.50" or "12.5" to cents, or null. */
export function dollarsToCents(raw: string): number | null {
  const text = raw.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  const cents = Number(whole) * 100 + Number((frac + "00").slice(0, 2));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

function centsToDollars(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function Note({ tone, children, testId }: { tone: "info" | "hint"; children: ReactNode; testId?: string }) {
  return (
    <p
      data-testid={testId}
      role={tone === "info" ? "note" : undefined}
      className={
        tone === "info"
          ? "mt-4 rounded-md border border-gold/40 bg-gold/10 px-3 py-2 text-sm leading-relaxed text-white/85"
          : "mt-3 text-xs leading-relaxed text-white/60"
      }
    >
      {children}
    </p>
  );
}

export type CostFormValues = {
  name: string;
  category: CostCategory | "";
  amount: string;
  frequency: CostFrequency;
  startDate: string;
  endDate: string;
};

export function emptyCostForm(today: string): CostFormValues {
  return { name: "", category: "", amount: "", frequency: "monthly", startDate: today, endDate: "" };
}

export function formFromEntry(entry: OwnerCostEntryJson): CostFormValues {
  return {
    name: entry.name,
    category: entry.category ?? "",
    amount: centsToDollars(entry.amountCents),
    frequency: entry.frequency,
    startDate: entry.startDate,
    endDate: entry.endDate ?? "",
  };
}

export function CostForm({
  mode,
  initial,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  mode: "add" | "correct";
  initial: CostFormValues;
  busy?: boolean;
  error?: string;
  onSubmit?: (values: CostFormValues) => void;
  onCancel?: () => void;
}) {
  const [v, setV] = useState<CostFormValues>(initial);
  const set = <K extends keyof CostFormValues>(key: K, value: CostFormValues[K]) => setV((cur) => ({ ...cur, [key]: value }));
  const loanLike = looksLikeLoanPayment({ name: v.name, category: v.category || null });
  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit?.(v);
  }
  return (
    <form data-owner-mutation data-my-costs-form={mode} onSubmit={submit} className="mt-4 rounded-md bg-navy p-4 ring-1 ring-white/10" noValidate>
      <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">{mode === "add" ? "Add a cost" : "Correct this entry"}</p>
      {mode === "correct" ? (
        <p className="mt-1 text-xs text-white/55">This rewrites the entry for every month it covers. To change a recurring amount from a date forward, use Change amount instead.</p>
      ) : null}
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-xs text-white/70">
          Name
          <input className={inputClass} value={v.name} maxLength={COST_NAME_MAX} placeholder="GPS tracker" onChange={(e) => set("name", e.target.value)} />
        </label>
        <label className="grid gap-1 text-xs text-white/70">
          Type (optional)
          <select className={inputClass} value={v.category} onChange={(e) => set("category", e.target.value as CostCategory | "")}>
            <option value="">—</option>
            {(Object.keys(CATEGORY_LABEL) as CostCategory[]).map((key) => (
              <option key={key} value={key}>
                {CATEGORY_LABEL[key]}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs text-white/70">
          Amount ($)
          <input className={inputClass} inputMode="decimal" value={v.amount} placeholder="20.00" onChange={(e) => set("amount", e.target.value)} />
        </label>
        <label className="grid gap-1 text-xs text-white/70">
          How often
          <select className={inputClass} value={v.frequency} onChange={(e) => set("frequency", e.target.value as CostFrequency)}>
            {(Object.keys(FREQUENCY_LABEL) as CostFrequency[]).map((key) => (
              <option key={key} value={key}>
                {FREQUENCY_LABEL[key]}
              </option>
            ))}
          </select>
        </label>
        <label className="grid gap-1 text-xs text-white/70">
          {v.frequency === "once" ? "Date" : "Start date"}
          <input type="date" className={inputClass} value={v.startDate} onChange={(e) => set("startDate", e.target.value)} />
        </label>
        {v.frequency === "once" ? null : (
          <label className="grid gap-1 text-xs text-white/70">
            End date (optional)
            <input type="date" className={inputClass} value={v.endDate} onChange={(e) => set("endDate", e.target.value)} />
          </label>
        )}
      </div>
      <Note tone={loanLike ? "info" : "hint"} testId="loan-note">
        {loanLike ? LOAN_NOTE : "Tip for car or loan payments: " + LOAN_NOTE.charAt(0).toLowerCase() + LOAN_NOTE.slice(1)}
      </Note>
      {error ? <p className="mt-3 text-sm text-red">{error}</p> : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="submit" className={primaryButton} disabled={busy}>
          {busy ? "Saving" : mode === "add" ? "Add cost" : "Save correction"}
        </button>
        <button type="button" className={ghostButton} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

export function ChangeAmountForm({
  entry,
  today,
  busy,
  error,
  onSubmit,
  onCancel,
}: {
  entry: OwnerCostEntryJson;
  today: string;
  busy?: boolean;
  error?: string;
  onSubmit?: (amount: string, effectiveDate: string) => void;
  onCancel?: () => void;
}) {
  const [amount, setAmount] = useState(centsToDollars(entry.amountCents));
  const [date, setDate] = useState(today > entry.startDate ? today.slice(0, 8) + "01" : "");
  return (
    <form
      data-owner-mutation
      data-my-costs-form="change"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit?.(amount, date);
      }}
      className="mt-4 rounded-md bg-navy p-4 ring-1 ring-white/10"
      noValidate
    >
      <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">Change amount · {entry.name}</p>
      <p className="mt-1 text-xs text-white/55">
        Months before the new date keep {usd(entry.amountCents)}. This entry ends the day before, and a new one starts on that date.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-xs text-white/70">
          New amount ($)
          <input className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label className="grid gap-1 text-xs text-white/70">
          Starting on
          <input type="date" className={inputClass} value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
      </div>
      {error ? <p className="mt-3 text-sm text-red">{error}</p> : null}
      <div className="mt-4 flex flex-wrap gap-2">
        <button type="submit" className={primaryButton} disabled={busy}>
          {busy ? "Saving" : "Change amount"}
        </button>
        <button type="button" className={ghostButton} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

// ---------- ROI before / after your costs (Chris 2026-12-09 6:09 AM ET) ----------

export type RoiMode = "standard" | "costs";

/** The ROI choice lives in the URL (?roi=standard | ?roi=costs), never on the server. */
export const ROI_PARAM = "roi";

export function parseRoiMode(value: string | null | undefined): RoiMode | null {
  return value === "standard" || value === "costs" ? value : null;
}

/** Default: after costs when the owner has entered costs on this car, otherwise Standard. */
export function defaultRoiMode(hasEntries: boolean): RoiMode {
  return hasEntries ? "costs" : "standard";
}

export function resolveRoiMode(urlValue: string | null | undefined, hasEntries: boolean): RoiMode {
  return parseRoiMode(urlValue) ?? defaultRoiMode(hasEntries);
}

const roiListeners = new Set<() => void>();

function subscribeRoi(listener: () => void): () => void {
  roiListeners.add(listener);
  window.addEventListener("popstate", listener);
  return () => {
    roiListeners.delete(listener);
    window.removeEventListener("popstate", listener);
  };
}

function readRoiParam(): string | null {
  return new URLSearchParams(window.location.search).get(ROI_PARAM);
}

/** The ROI choice from the URL, shared by every ROI on the page (car page and Account page). */
export function useRoiMode(hasEntries: boolean): [RoiMode, (next: RoiMode) => void] {
  const raw = useSyncExternalStore(subscribeRoi, readRoiParam, () => null);
  const setMode = (next: RoiMode) => {
    const url = new URL(window.location.href);
    url.searchParams.set(ROI_PARAM, next);
    window.history.replaceState(window.history.state, "", url.toString());
    for (const listener of roiListeners) listener();
  };
  return [resolveRoiMode(raw, hasEntries), setMode];
}

const roiToggleBase = "h-9 rounded-md px-3 font-heading text-[0.7rem] tracking-[0.14em] uppercase ring-1";

/** Same pattern and labels as the owner statement toggle: Standard / Including my costs. */
export function RoiModeToggle({ mode, onChange }: { mode: RoiMode; onChange?: (next: RoiMode) => void }) {
  return (
    <div role="radiogroup" aria-label="ROI view" data-roi-toggle className="flex flex-wrap gap-1.5">
      {(
        [
          ["standard", "Standard"],
          ["costs", "Including my costs"],
        ] as const
      ).map(([key, text]) => (
        <button
          key={key}
          type="button"
          role="radio"
          aria-checked={mode === key}
          onClick={() => onChange?.(key)}
          className={roiToggleBase + " " + (mode === key ? "bg-gold text-navy ring-gold" : "bg-transparent text-white ring-white/25 hover:bg-white/10")}
        >
          {text}
        </button>
      ))}
    </div>
  );
}

export type Editing = { kind: "none" } | { kind: "add" } | { kind: "correct"; entryId: number } | { kind: "change"; entryId: number };

function EntryActions({
  entry,
  ended,
  readOnly,
  className,
  onEdit,
  onRemove,
}: {
  entry: OwnerCostEntryJson;
  ended: boolean;
  /** Past owner: corrections and amount changes stay available for entries inside their ownership period; add and remove do not. */
  readOnly: boolean;
  className: string;
  onEdit?: (next: Editing) => void;
  onRemove?: (entryId: number) => void;
}) {
  const canCorrect = !readOnly || entry.correctable;
  if (!canCorrect) return null;
  return (
    <span className={className} data-owner-mutation>
      {entry.frequency !== "once" && !ended ? (
        <button type="button" className={ghostButton} onClick={() => onEdit?.({ kind: "change", entryId: entry.id })}>
          Change amount
        </button>
      ) : null}
      <button type="button" className={ghostButton} onClick={() => onEdit?.({ kind: "correct", entryId: entry.id })}>
        Correct
      </button>
      {readOnly ? null : (
        <button type="button" className={ghostButton} onClick={() => onRemove?.(entry.id)}>
          Remove
        </button>
      )}
    </span>
  );
}

function Line({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: "neg" | "pos" }) {
  return (
    <div className={"flex items-baseline justify-between gap-3 border-b border-white/5 " + (strong ? "pt-3 pb-1" : "py-2")}>
      <dt className={"text-sm " + (strong ? "text-white" : "text-white/70")}>{label}</dt>
      <dd className={(strong ? "font-heading text-2xl font-bold " : "text-sm ") + "tabular-nums " + (tone === "neg" ? "text-red" : strong ? "text-green" : "text-white")}>{value}</dd>
    </div>
  );
}

/** The section itself (pure, so tests and screenshots can render it from fixture data). */
export function MyCostsView({
  data,
  ownerShareCents,
  editing = { kind: "none" },
  busy,
  error,
  onEdit,
  onAdd,
  onCorrect,
  onChangeAmount,
  onRemove,
  roiMode,
  onRoiMode,
}: {
  data: OwnerCostsJson;
  ownerShareCents: number;
  /** ROI view; defaults to after costs when the owner has entries. */
  roiMode?: RoiMode;
  onRoiMode?: (next: RoiMode) => void;
  editing?: Editing;
  busy?: boolean;
  error?: string;
  onEdit?: (next: Editing) => void;
  onAdd?: (values: CostFormValues) => void;
  onCorrect?: (entryId: number, values: CostFormValues) => void;
  onChangeAmount?: (entryId: number, amount: string, effectiveDate: string) => void;
  onRemove?: (entryId: number) => void;
}) {
  const monthName = formatMonthLabel(data.month);
  const monthNet = netAfterCostsCents(ownerShareCents, data.monthCosts.totalCents);
  const life = data.lifetime;
  const roiView = roiMode ?? defaultRoiMode(data.entries.length > 0);
  const after = roiView === "costs";
  const shownRoi = after ? life.roiAfterCosts : life.roiBeforeCosts;
  const cancel = () => onEdit?.({ kind: "none" });
  return (
    <section data-my-costs aria-labelledby="my-costs-title" className="mt-6 min-w-0 rounded-lg bg-navy-mid p-4 ring-1 ring-white/10 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <span aria-hidden className="mb-3 block h-0.5 w-8 bg-gold" />
          <h2 id="my-costs-title" className="font-heading text-sm tracking-[0.16em] text-white uppercase">
            My costs
          </h2>
          <p className="mt-1 max-w-2xl text-xs text-white/55">
            Your own costs on this car, like a GPS tracker, your insurance or a car payment. Only you see these. They don&apos;t change your
            statement or what we pay you.
          </p>
        </div>
        {data.readOnly || editing.kind === "add" ? null : (
          <button type="button" className={ghostButton} onClick={() => onEdit?.({ kind: "add" })} data-my-costs-add data-owner-mutation>
            Add a cost
          </button>
        )}
      </div>

      {data.readOnly ? (
        <Note tone="hint" testId="past-owner-note">
          This car is no longer yours. You can still correct costs from your ownership period, or change their amount. You can&apos;t add or
          remove costs here. Only you see these costs.
        </Note>
      ) : null}

      {data.notes.insuranceOverlap ? (
        <Note tone="info" testId="insurance-overlap-note">
          {INSURANCE_OVERLAP_NOTE}
        </Note>
      ) : null}

      {editing.kind === "add" ? (
        <CostForm mode="add" initial={emptyCostForm(data.today)} busy={busy} error={error} onSubmit={onAdd} onCancel={cancel} />
      ) : null}

      {data.entries.length === 0 ? (
        <p className="mt-4 text-sm text-white/60">No costs entered yet.</p>
      ) : (
        <>
        <ul className="mt-4 divide-y divide-white/5 sm:hidden" data-my-costs-list>
          {data.entries.map((entry) => {
            const ended = entry.endDate !== null && entry.endDate < data.today;
            return (
              <li key={entry.id} data-my-cost-row className="py-3 text-sm text-white/85">
                <div className="flex items-baseline justify-between gap-3">
                  <span>
                    {entry.name}
                    {entry.category ? <span className="ml-2 rounded bg-white/10 px-1.5 py-0.5 text-[0.7rem] text-white/60">{CATEGORY_LABEL[entry.category]}</span> : null}
                  </span>
                  <span className="tabular-nums">{usd(entry.amountCents)}</span>
                </div>
                <p className="mt-1 text-xs text-white/60">
                  {FREQUENCY_LABEL[entry.frequency]} ·{" "}
                  {entry.frequency === "once" ? longDate(entry.startDate) : longDate(entry.startDate) + " – " + (entry.endDate ? longDate(entry.endDate) : "ongoing")}
                </p>
                <EntryActions entry={entry} ended={ended} readOnly={data.readOnly} className="mt-2 flex flex-wrap gap-1.5" onEdit={onEdit} onRemove={onRemove} />
              </li>
            );
          })}
        </ul>
        <div className="mt-4 hidden overflow-x-auto sm:block">
          <table className="w-full min-w-[36rem] text-left text-sm">
            <thead className="text-xs text-white/50">
              <tr>
                <th scope="col" className="py-2 pr-3 font-normal">Name</th>
                <th scope="col" className="px-3 py-2 text-right font-normal">Amount</th>
                <th scope="col" className="px-3 py-2 font-normal">How often</th>
                <th scope="col" className="px-3 py-2 font-normal">Dates</th>
                <th scope="col" className="py-2 pl-3 font-normal">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {data.entries.map((entry) => {
                const ended = entry.endDate !== null && entry.endDate < data.today;
                return (
                  <tr key={entry.id} data-my-cost-row className="border-t border-white/5 align-top text-white/85">
                    <td className="py-2.5 pr-3">
                      {entry.name}
                      {entry.category ? <span className="ml-2 rounded bg-white/10 px-1.5 py-0.5 text-[0.7rem] text-white/60">{CATEGORY_LABEL[entry.category]}</span> : null}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums">{usd(entry.amountCents)}</td>
                    <td className="px-3 py-2.5 text-white/70">{FREQUENCY_LABEL[entry.frequency]}</td>
                    <td className="px-3 py-2.5 whitespace-nowrap text-white/70">
                      {entry.frequency === "once"
                        ? longDate(entry.startDate)
                        : longDate(entry.startDate) + " – " + (entry.endDate ? longDate(entry.endDate) : "ongoing")}
                    </td>
                    <td className="py-2 pl-3">
                      <EntryActions entry={entry} ended={ended} readOnly={data.readOnly} className="flex flex-wrap justify-end gap-1.5" onEdit={onEdit} onRemove={onRemove} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </>
      )}

      {editing.kind === "correct"
        ? (() => {
            const entry = data.entries.find((e) => e.id === editing.entryId);
            return entry ? (
              <CostForm key={entry.id} mode="correct" initial={formFromEntry(entry)} busy={busy} error={error} onSubmit={(v) => onCorrect?.(entry.id, v)} onCancel={cancel} />
            ) : null;
          })()
        : null}
      {editing.kind === "change"
        ? (() => {
            const entry = data.entries.find((e) => e.id === editing.entryId);
            return entry ? (
              <ChangeAmountForm key={entry.id} entry={entry} today={data.today} busy={busy} error={error} onSubmit={(a, d) => onChangeAmount?.(entry.id, a, d)} onCancel={cancel} />
            ) : null;
          })()
        : null}

      {data.notes.loan && editing.kind === "none" ? <Note tone="hint" testId="loan-note">{LOAN_NOTE}</Note> : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <div data-net-after-costs>
          <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">{monthName}</p>
          <dl className="mt-2">
            <Line label="Owner share (from your statement)" value={usd(ownerShareCents)} />
            <Line label="Your costs this month" value={"(" + formatUsdFromCents(data.monthCosts.totalCents) + ")"} />
            <Line label="Net after your costs" value={usd(monthNet)} strong tone={monthNet < 0 ? "neg" : "pos"} />
          </dl>
        </div>
        <div data-roi-after-costs>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
              {after ? "Lifetime P&L after your costs" : "Lifetime P&L before your costs"}
            </p>
            <RoiModeToggle mode={roiView} onChange={onRoiMode} />
          </div>
          <dl className="mt-2">
            <Line label={"Lifetime net since " + longDate(life.fromDate)} value={usd(life.statementNetCents)} />
            {after ? <Line label="Your costs" value={"(" + formatUsdFromCents(life.costCents) + ")"} /> : null}
            {after ? (
              <Line label="Net after your costs" value={usd(life.netAfterCostsCents)} strong tone={life.netAfterCostsCents < 0 ? "neg" : "pos"} />
            ) : null}
            {shownRoi ? (
              <Line label={after ? "ROI after your costs" : "ROI before your costs"} value={shownRoi.percentLabel} strong tone={shownRoi.ratio < 0 ? "neg" : "pos"} />
            ) : null}
          </dl>
          <p className="mt-2 text-xs leading-relaxed text-white/55">
            {shownRoi ? shownRoi.label : "Add a purchase price on your Account page to see ROI."}
          </p>
        </div>
      </div>
    </section>
  );
}

function errorText(result: { error?: { fields?: Record<string, string>; reason?: string } | null }, fallback: string): string {
  const fields = result.error?.fields;
  if (fields) return Object.values(fields)[0] ?? fallback;
  if (result.error?.reason === "read_only") return "This car is no longer yours, so its costs are read-only.";
  return fallback;
}

function payload(values: CostFormValues): Record<string, unknown> | string {
  const amountCents = dollarsToCents(values.amount);
  if (amountCents === null) return "Enter an amount in dollars, like 20 or 20.50.";
  if (!values.name.trim()) return "Enter a name, like GPS tracker.";
  return {
    name: values.name,
    category: values.category || null,
    amountCents,
    frequency: values.frequency,
    startDate: values.startDate,
    endDate: values.frequency === "once" ? null : values.endDate || null,
  };
}

/** Loads and edits the owner's costs for one car. Hidden when the API is not available yet (before 0029). */
export function MyCosts({ carId, month, ownerShareCents }: { carId: number; month: string; ownerShareCents: number }) {
  const [data, setData] = useState<OwnerCostsJson | null>(null);
  const [editing, setEditing] = useState<Editing>({ kind: "none" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const base = "/api/portal/cars/" + carId + "/my-costs";

  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<OwnerCostsJson | { available: false }>(base + "?month=" + month);
      if (cancelled) return;
      setData(result.ok && result.data && result.data.available ? result.data : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [base, month, reload]);

  const [roiMode, setRoiMode] = useRoiMode(data ? data.entries.length > 0 : false);

  if (!data) return null;

  async function send(path: string, method: string, body?: unknown) {
    setBusy(true);
    setError("");
    const result = await portalRequest<unknown>(path, { method, body });
    setBusy(false);
    if (!result.ok) {
      setError(errorText(result as never, "Could not save. Try again."));
      return;
    }
    setEditing({ kind: "none" });
    setReload((value) => value + 1);
  }

  return (
    <MyCostsView
      data={data}
      ownerShareCents={ownerShareCents}
      roiMode={roiMode}
      onRoiMode={setRoiMode}
      editing={editing}
      busy={busy}
      error={error}
      onEdit={(next) => {
        setError("");
        setEditing(next);
      }}
      onAdd={(values) => {
        const body = payload(values);
        if (typeof body === "string") return setError(body);
        void send(base, "POST", body);
      }}
      onCorrect={(id, values) => {
        const body = payload(values);
        if (typeof body === "string") return setError(body);
        void send(base + "/" + id, "PATCH", body);
      }}
      onChangeAmount={(id, amount, effectiveDate) => {
        const amountCents = dollarsToCents(amount);
        if (amountCents === null) return setError("Enter an amount in dollars, like 20 or 20.50.");
        void send(base + "/" + id + "/change-amount", "POST", { amountCents, effectiveDate });
      }}
      onRemove={(id) => {
        if (typeof window !== "undefined" && !window.confirm("Remove this cost? It disappears from every month it covered.")) return;
        void send(base + "/" + id, "DELETE");
      }}
    />
  );
}

/** "Including my costs" on the owner statement: a clearly separate owner-only section below the statement. */
export function StatementOwnerCosts({ data, monthNetCents }: { data: OwnerCostsJson; monthNetCents: number }) {
  const after = netAfterCostsCents(monthNetCents, data.monthCosts.totalCents);
  return (
    <section data-statement-my-costs className="mt-6 rounded-sm border-2 border-dashed border-gold bg-white p-6 text-neutral-900 sm:p-8 print:mt-8 print:break-inside-avoid print:border-neutral-500">
      <h3 className="font-heading text-sm tracking-[0.16em] uppercase">Your own costs · owner-only</h3>
      <p className="mt-1 text-xs text-neutral-600">
        Costs you entered under My costs. Not part of the Panamerica statement above, and they don&apos;t change what we pay you.
      </p>
      {data.monthCosts.lines.length === 0 ? (
        <p className="mt-3 text-sm text-neutral-700">No costs of yours fall in {formatMonthLabel(data.month)}.</p>
      ) : (
        <dl className="mt-3 text-sm">
          {data.monthCosts.lines.map((line) => (
            <div key={line.entryId + line.date} className="flex justify-between gap-3 border-b border-neutral-200 py-1.5">
              <dt>
                {line.name} · {line.date}
              </dt>
              <dd className="tabular-nums">({formatUsdFromCents(line.amountCents)})</dd>
            </div>
          ))}
        </dl>
      )}
      <dl className="mt-3 text-sm">
        <div className="flex justify-between gap-3 border-b border-neutral-200 py-1.5">
          <dt>This month&apos;s car net (rental income − expenses − management fee)</dt>
          <dd className="tabular-nums">{usd(monthNetCents)}</dd>
        </div>
        <div className="flex justify-between gap-3 border-b border-neutral-200 py-1.5">
          <dt>Your costs this month</dt>
          <dd className="tabular-nums">({formatUsdFromCents(data.monthCosts.totalCents)})</dd>
        </div>
        <div className="flex justify-between gap-3 py-2 font-semibold">
          <dt>Net after your costs</dt>
          <dd className="tabular-nums">{usd(after)}</dd>
        </div>
      </dl>
    </section>
  );
}
