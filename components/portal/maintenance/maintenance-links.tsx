"use client";

import { useState, type FormEvent } from "react";

import { portalRequest, portalUpload } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  LINK_FAILED_MESSAGE,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  maintenanceExpensePrefill,
  recordExpenseThenLink,
} from "@/lib/portal/maintenance-display";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import type { MaintenanceItemJson, MaintenanceLinkJson } from "@/lib/portal/types";

const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

export function MaintenanceLinks({
  item,
  links,
  linkedTotalCents,
  today,
  canRecordExpense,
  onChanged,
}: {
  item: MaintenanceItemJson;
  links: MaintenanceLinkJson[];
  linkedTotalCents: number;
  today: string;
  canRecordExpense: boolean;
  onChanged: () => void;
}) {
  const prefill = maintenanceExpensePrefill(item, today);
  const [entryDate, setEntryDate] = useState(prefill.entryDate);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState(prefill.note);
  const [file, setFile] = useState<File | null>(null);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const active = links.filter((link) => !link.unlinkedAt);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    if (file) {
      const form = new FormData();
      form.set("entryDate", entryDate);
      form.set("category", "maintenance");
      form.set("amount", amount);
      form.set("note", note);
      form.set("file", file);
      const saved = await portalUpload<{ expense?: { id: number }; id?: number }>(
        `/api/portal/admin/cars/${item.carId}/expenses`,
        form
      );
      const expenseId = saved.data?.expense?.id ?? saved.data?.id;
      if (!saved.ok || !expenseId) {
        setSaving(false);
        setMessage("Could not save the expense.");
        return;
      }
      const linked = await portalRequest(`/api/portal/admin/maintenance/${item.id}/links`, {
        method: "POST",
        body: { linkType: "expense", targetId: expenseId, documentKind: "receipt" },
      });
      setSaving(false);
      if (!linked.ok) {
        setMessage(LINK_FAILED_MESSAGE);
        return;
      }
      setMessage("");
      onChanged();
      return;
    }
    const result = await recordExpenseThenLink(portalRequest, {
      carId: item.carId,
      itemId: item.id,
      entryDate,
      amount,
      note,
    });
    setSaving(false);
    if (!result.ok) {
      setMessage(result.message);
      return;
    }
    onChanged();
  }

  return (
    <section aria-labelledby="maintenance-links-title" data-linked-records>
      <h3 id="maintenance-links-title" className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
        Linked records
      </h3>
      <p className="mt-2 text-sm text-white/70">
        Quote {item.estimateCents === null ? "—" : formatUsdFromCents(item.estimateCents)} · Actual{" "}
        {item.actualCents === null ? "—" : formatUsdFromCents(item.actualCents)} · Linked{" "}
        {formatUsdFromCents(linkedTotalCents)}
      </p>
      {item.needsRecord ? (
        <p className="mt-2 text-sm text-gold" data-needs-record>
          Needs a record. This completed item has a cost and no linked expense.
        </p>
      ) : null}
      {active.length === 0 ? (
        <p className="mt-3 text-sm text-white/70">No linked records.</p>
      ) : (
        <ul className="mt-3 grid gap-2">
          {active.map((link) => (
            <li key={link.id} className="text-sm text-white/80">
              {link.linkType.replaceAll("_", " ")} · {link.documentKind} ·{" "}
              {link.missing ? "removed" : link.amountCents === null ? "—" : formatUsdFromCents(link.amountCents)} ·{" "}
              {link.date ?? link.snapshotDate}
              {link.status ? ` · ${link.status}` : ""}
              {link.requestStatus ? ` · ${link.requestStatus}` : ""}
              {link.decision ? ` · ${link.decision}` : ""}
              {link.hasFile ? (
                link.fileUrl ? (
                  <>
                    {" "}
                    · <a className="text-gold hover:underline" href={link.fileUrl}>receipt on file</a>
                  </>
                ) : (
                  " · receipt on file"
                )
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {canRecordExpense && MAINTENANCE_RECORD_EXPENSE_ENABLED ? (
        <form className="mt-4 grid gap-3" data-record-expense onSubmit={onSubmit}>
          <p className="text-sm text-white/70">Record expense for this item. Category is maintenance. Linking does not approve or pay it.</p>
          <PortalField id={`expense-date-${item.id}`} label="Date">
            <Input id={`expense-date-${item.id}`} className={portalInputClass} type="date" value={entryDate} onChange={(event) => setEntryDate(event.target.value)} />
          </PortalField>
          <PortalField id={`expense-amount-${item.id}`} label="Amount">
            <Input id={`expense-amount-${item.id}`} className={portalInputClass} inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
          </PortalField>
          <PortalField id={`expense-note-${item.id}`} label="Note">
            <Input id={`expense-note-${item.id}`} className={portalInputClass} value={note} onChange={(event) => setNote(event.target.value)} />
          </PortalField>
          <PortalField id={`expense-file-${item.id}`} label="Receipt (optional)">
            <Input id={`expense-file-${item.id}`} className={portalInputClass} type="file" onChange={(event) => setFile(event.target.files?.[0] ?? null)} />
          </PortalField>
          {message ? <p className="text-sm text-white/80" data-record-expense-message>{message}</p> : null}
          <Button className={secondaryButton} type="submit" disabled={saving}>
            {saving ? "Saving" : "Record expense"}
          </Button>
        </form>
      ) : null}
    </section>
  );
}
