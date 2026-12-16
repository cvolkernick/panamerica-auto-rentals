"use client";

import { useState, type FormEvent } from "react";

import { portalRequest, portalUpload } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  LINK_FAILED_MESSAGE,
  MAINTENANCE_DOCUMENT_KINDS,
  MAINTENANCE_RECORD_EXPENSE_ENABLED,
  blankLinkForm,
  canUnlinkMaintenanceLink,
  linkConflictMessage,
  linkTypesForActor,
  maintenanceExpensePrefill,
  maintenanceLinkBody,
  maintenanceWriteFeedback,
  recordExpenseThenLink,
  type MaintenanceLinkFormValues,
} from "@/lib/portal/maintenance-display";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import type { MaintenanceItemJson, MaintenanceLinkJson } from "@/lib/portal/types";

const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

function newIdempotencyKey(itemId: number): string {
  const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`;
  return `maint-${itemId}-${random}`.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
}

export function MaintenanceLinks({
  item,
  links,
  linkedTotalCents,
  today,
  canRecordExpense,
  actor,
  viewerUserId = null,
  apiBase,
  onChanged,
}: {
  item: MaintenanceItemJson;
  links: MaintenanceLinkJson[];
  linkedTotalCents: number;
  today: string;
  canRecordExpense: boolean;
  actor: "admin" | "manager";
  viewerUserId?: number | null;
  apiBase: string;
  onChanged: () => void;
}) {
  const prefill = maintenanceExpensePrefill(item, today);
  const [entryDate, setEntryDate] = useState(prefill.entryDate);
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState(prefill.note);
  const [file, setFile] = useState<File | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => newIdempotencyKey(item.id));
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [linkForm, setLinkForm] = useState<MaintenanceLinkFormValues>(blankLinkForm);
  const [linkErrors, setLinkErrors] = useState<Record<string, string>>({});
  const [linkMessage, setLinkMessage] = useState("");
  const [linkStale, setLinkStale] = useState(false);
  const [linking, setLinking] = useState(false);
  const active = links.filter((link) => !link.unlinkedAt);
  const linkTypes = linkTypesForActor(actor);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    const result = await recordExpenseThenLink(portalRequest, {
      carId: item.carId,
      itemId: item.id,
      entryDate,
      amount,
      note,
      idempotencyKey,
    });
    if (!result.ok) {
      setSaving(false);
      setMessage(result.message);
      return;
    }
    if (file) {
      const form = new FormData();
      form.set("file", file);
      const uploaded = await portalUpload(
        `/api/portal/admin/cars/${item.carId}/expenses/${result.expenseId}/file`,
        form,
        "PUT"
      );
      if (!uploaded.ok) {
        setSaving(false);
        setMessage(LINK_FAILED_MESSAGE);
        return;
      }
    }
    setSaving(false);
    setIdempotencyKey(newIdempotencyKey(item.id));
    setFile(null);
    onChanged();
  }

  async function onLink(event: FormEvent) {
    event.preventDefault();
    const body = maintenanceLinkBody(linkForm);
    if (!body.ok) {
      setLinkErrors(body.fields);
      setLinkMessage(Object.values(body.fields).join(" "));
      setLinkStale(false);
      return;
    }
    setLinking(true);
    setLinkMessage("");
    const saved = await portalRequest(`${apiBase}/maintenance/${item.id}/links`, { method: "POST", body: body.body });
    setLinking(false);
    if (!saved.ok) {
      const feedback = maintenanceWriteFeedback(saved);
      const text = saved.status === 404 ? linkConflictMessage("not_found") : feedback.message;
      setLinkErrors(feedback.fields);
      setLinkMessage(text);
      setLinkStale(feedback.kind === "stale");
      return;
    }
    setLinkForm(blankLinkForm());
    setLinkErrors({});
    setLinkMessage("");
    setLinkStale(false);
    onChanged();
  }

  async function onUnlink(linkId: number) {
    setLinkMessage("");
    const saved = await portalRequest(`${apiBase}/maintenance/${item.id}/links/${linkId}`, { method: "DELETE" });
    if (!saved.ok) {
      const feedback = maintenanceWriteFeedback(saved);
      const text = saved.status === 404 ? "That link is already gone." : feedback.message;
      setLinkMessage(text);
      setLinkStale(feedback.kind === "stale");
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
              {canUnlinkMaintenanceLink(actor, viewerUserId, link) ? (
                <button
                  type="button"
                  className="ml-2 text-gold hover:underline"
                  data-unlink={link.id}
                  onClick={() => onUnlink(link.id)}
                >
                  Unlink
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      <form className="mt-4 grid gap-3" data-link-record onSubmit={onLink}>
        <p className="text-sm text-white/70">Link an existing record. Linking does not approve or pay it.</p>
        <PortalField id={`link-type-${item.id}`} label="Record type" error={linkErrors.linkType}>
          <select
            id={`link-type-${item.id}`}
            className={`${portalInputClass} w-full`}
            value={linkForm.linkType}
            onChange={(event) => setLinkForm({ ...linkForm, linkType: event.target.value as MaintenanceLinkFormValues["linkType"] })}
          >
            {linkTypes.map((type) => (
              <option key={type} value={type}>
                {type.replaceAll("_", " ")}
              </option>
            ))}
          </select>
        </PortalField>
        <PortalField id={`link-kind-${item.id}`} label="Document kind">
          <select
            id={`link-kind-${item.id}`}
            className={`${portalInputClass} w-full`}
            value={linkForm.documentKind}
            onChange={(event) => setLinkForm({ ...linkForm, documentKind: event.target.value as MaintenanceLinkFormValues["documentKind"] })}
          >
            {MAINTENANCE_DOCUMENT_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kind}
              </option>
            ))}
          </select>
        </PortalField>
        <PortalField id={`link-target-${item.id}`} label="Record id" error={linkErrors.targetId}>
          <Input
            id={`link-target-${item.id}`}
            className={portalInputClass}
            inputMode="numeric"
            value={linkForm.targetId}
            onChange={(event) => setLinkForm({ ...linkForm, targetId: event.target.value })}
          />
        </PortalField>
        {linkForm.linkType === "expense_request_entry" ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <PortalField id={`link-request-${item.id}`} label="Request id" error={linkErrors.requestId}>
              <Input
                id={`link-request-${item.id}`}
                className={portalInputClass}
                inputMode="numeric"
                value={linkForm.requestId}
                onChange={(event) => setLinkForm({ ...linkForm, requestId: event.target.value })}
              />
            </PortalField>
            <PortalField id={`link-position-${item.id}`} label="Position" error={linkErrors.position}>
              <Input
                id={`link-position-${item.id}`}
                className={portalInputClass}
                inputMode="numeric"
                value={linkForm.position}
                onChange={(event) => setLinkForm({ ...linkForm, position: event.target.value })}
              />
            </PortalField>
          </div>
        ) : null}
        {linkMessage ? (
          <p className="text-sm text-white/80" data-link-message>
            {linkMessage}
          </p>
        ) : null}
        {linkStale ? (
          <Button className={`${secondaryButton} w-fit`} type="button" data-maintenance-reload onClick={onChanged}>
            Reload
          </Button>
        ) : null}
        <Button className={secondaryButton} type="submit" disabled={linking} data-link-submit>
          {linking ? "Linking" : "Link record"}
        </Button>
      </form>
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
