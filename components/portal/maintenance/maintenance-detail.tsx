"use client";

import { useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { portalInputClass } from "@/components/portal/ui";
import { MaintenanceActivity } from "@/components/portal/maintenance/maintenance-activity";
import { MaintenanceLinks } from "@/components/portal/maintenance/maintenance-links";
import type { MaintenanceDetailJson } from "@/lib/portal/types";

const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

export function MaintenanceDetail({
  detail,
  today,
  canRecordExpense,
  canReopen,
  apiBase,
  onChanged,
}: {
  detail: MaintenanceDetailJson;
  today: string;
  canRecordExpense: boolean;
  canReopen: boolean;
  apiBase: string;
  onChanged: () => void;
}) {
  const [note, setNote] = useState("");
  const [message, setMessage] = useState("");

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

  return (
    <div className="grid gap-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10" data-maintenance-detail>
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
