"use client";

import { useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { portalInputClass } from "@/components/portal/ui";
import { MaintenanceActivity } from "@/components/portal/maintenance/maintenance-activity";
import { MaintenanceEditForm } from "@/components/portal/maintenance/maintenance-form";
import { MaintenanceLinks } from "@/components/portal/maintenance/maintenance-links";
import {
  editValuesFromItem,
  submitMaintenanceEdit,
  type MaintenanceEditValues,
} from "@/lib/portal/maintenance-display";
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
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-white/60">Version {detail.item.version}</p>
        <Button className={secondaryButton} type="button" data-maintenance-edit-toggle onClick={() => setEditing((open) => !open)}>
          {editing ? "Close edit" : "Edit item"}
        </Button>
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
      <MaintenanceActivity events={detail.events} />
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
    </div>
  );
}
