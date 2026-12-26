"use client";

import { useState, type FormEvent } from "react";

import { portalRequest, portalUpload } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { portalInputClass } from "@/components/portal/ui";
import type { MaintenanceItemFileJson } from "@/lib/portal/maintenance-files";

const KINDS = [
  ["quote", "Quote"],
  ["invoice", "Invoice"],
  ["statement", "Statement"],
  ["photo", "Photo"],
  ["other", "Other"],
] as const;

const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

export function maintenanceFileKindLabel(kind: string): string {
  return KINDS.find(([value]) => value === kind)?.[1] ?? kind;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function uploadErrorMessage(status: number, error: { error?: string; reason?: string; fields?: Record<string, string> } | null): string {
  if (status === 413) return "That file is larger than 10 MB.";
  if (status === 503) return "File uploads are not available yet.";
  const fields = error?.fields;
  if (fields) return Object.values(fields).join(" ");
  return "Could not upload that file. Try again.";
}

/** Quotes, invoices and statements attached to one maintenance item (admin and manager portals). */
export function MaintenanceFiles({
  itemId,
  files,
  filesAvailable,
  apiBase,
  onChanged,
}: {
  itemId: number;
  files: MaintenanceItemFileJson[];
  filesAvailable: boolean;
  apiBase: string;
  onChanged: () => void;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<string>("quote");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [inputKey, setInputKey] = useState(0);

  async function upload(event: FormEvent) {
    event.preventDefault();
    if (!file) {
      setMessage("Choose a file to upload.");
      return;
    }
    if (file.size > 10 * 1024 * 1024) {
      setMessage("That file is larger than 10 MB.");
      return;
    }
    const form = new FormData();
    form.set("file", file);
    form.set("documentKind", kind);
    setBusy(true);
    const saved = await portalUpload(`${apiBase}/maintenance/${itemId}/files`, form);
    setBusy(false);
    if (!saved.ok) {
      setMessage(uploadErrorMessage(saved.status, saved.error as never));
      return;
    }
    setFile(null);
    setKind("quote");
    setInputKey((value) => value + 1);
    setMessage("");
    onChanged();
  }

  async function remove(attachmentId: number) {
    setBusy(true);
    const saved = await portalRequest(`${apiBase}/maintenance/${itemId}/files/${attachmentId}`, { method: "DELETE" });
    setBusy(false);
    if (!saved.ok) {
      setMessage(saved.status === 403 ? "You can only remove a file you uploaded." : "Could not remove that file.");
      return;
    }
    setMessage("");
    onChanged();
  }

  return (
    <section className="grid gap-3" data-maintenance-files aria-labelledby={`maintenance-files-${itemId}`}>
      <h3 id={`maintenance-files-${itemId}`} className="font-heading text-xs tracking-[0.16em] text-white/70 uppercase">
        Quotes &amp; documents
      </h3>
      {!filesAvailable ? (
        <p className="text-sm text-white/60" data-maintenance-files-unavailable>
          File uploads are not available yet.
        </p>
      ) : (
        <>
          {files.length === 0 ? (
            <p className="text-sm text-white/60" data-maintenance-files-empty>
              No quotes or documents attached yet.
            </p>
          ) : (
            <ul className="grid gap-2" data-maintenance-files-list>
              {files.map((attached) => (
                <li
                  key={attached.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/5 px-3 py-2 ring-1 ring-white/10"
                  data-maintenance-file={attached.id}
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                    <span className="rounded-full bg-gold/20 px-2 py-0.5 text-xs font-medium text-gold" data-maintenance-file-kind>
                      {maintenanceFileKindLabel(attached.documentKind)}
                    </span>
                    <a
                      className="truncate text-white underline decoration-white/40 hover:decoration-white"
                      href={attached.fileUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {attached.name}
                    </a>
                    <span className="text-xs text-white/50">{formatFileSize(attached.sizeBytes)}</span>
                  </span>
                  {attached.canRemove ? (
                    <button
                      type="button"
                      className="text-xs text-white/70 underline hover:text-white"
                      disabled={busy}
                      data-maintenance-file-remove={attached.id}
                      onClick={() => remove(attached.id)}
                    >
                      Remove
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <form className="grid gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end" onSubmit={upload} data-maintenance-file-upload>
            <label className="grid gap-1 text-xs text-white/70">
              PDF, JPG, PNG or HEIC, up to 10 MB
              <Input
                key={inputKey}
                className={portalInputClass}
                type="file"
                accept="application/pdf,image/jpeg,image/png,image/heic,image/heif,.pdf,.jpg,.jpeg,.png,.heic,.heif"
                data-maintenance-file-input
                onChange={(event) => setFile(event.target.files?.[0] ?? null)}
              />
            </label>
            <label className="grid gap-1 text-xs text-white/70">
              Document kind
              <select
                className={portalInputClass}
                value={kind}
                data-maintenance-file-kind-select
                onChange={(event) => setKind(event.target.value)}
              >
                {KINDS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <Button className={secondaryButton} type="submit" disabled={busy}>
              {busy ? "Uploading…" : "Upload"}
            </Button>
          </form>
        </>
      )}
      {message ? (
        <p className="text-sm text-red-300" role="alert" data-maintenance-file-message>
          {message}
        </p>
      ) : null}
    </section>
  );
}
