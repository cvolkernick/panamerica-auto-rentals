"use client";

import { useRef, useState, type FormEvent } from "react";

import { portalRequest, portalUpload } from "@/components/portal/api";
import { Button } from "@/components/ui/button";
import type { CarJson, PortalErrorJson } from "@/lib/portal/types";

const MAX_BYTES = 5 * 1024 * 1024;
const ACCEPT = "image/jpeg,image/png,image/webp";

type PhotoResponse = { carId: number; photo: CarJson["photo"]; replaced?: boolean };

function errorText(error: PortalErrorJson | null, status: number): string {
  if (status === 413) return "That photo is over 5 MB. Use a smaller JPEG, PNG or WebP.";
  if (error?.fields?.file) return error.fields.file;
  if (status === 503) return "Photo storage is not available right now. Nothing was changed.";
  return "Could not save that photo. Nothing was changed.";
}

/** Admin-only: upload or replace this car's photo without a site deploy (FE-155). */
export function CarPhotoAdmin({ car, onChanged }: { car: CarJson; onChanged: (car: CarJson) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function refresh(photo: CarJson["photo"]) {
    const fresh = await portalRequest<{ car: CarJson }>(`/api/portal/admin/cars/${car.id}`);
    onChanged(fresh.ok && fresh.data?.car ? fresh.data.car : { ...car, photo: photo ?? null });
  }

  async function upload(event: FormEvent) {
    event.preventDefault();
    const file = input.current?.files?.[0];
    setError(null);
    setNote(null);
    if (!file) {
      setError("Choose a JPEG, PNG or WebP photo first.");
      return;
    }
    if (file.size > MAX_BYTES) {
      setError("That photo is over 5 MB. Use a smaller JPEG, PNG or WebP.");
      return;
    }
    const form = new FormData();
    form.set("file", file);
    setBusy(true);
    const result = await portalUpload<PhotoResponse>(`/api/portal/admin/cars/${car.id}/photo`, form, "PUT");
    setBusy(false);
    if (!result.ok || !result.data) {
      setError(errorText(result.error, result.status));
      return;
    }
    if (input.current) input.current.value = "";
    setNote(result.data.replaced ? "Photo replaced." : "Photo uploaded.");
    await refresh(result.data.photo);
  }

  async function remove() {
    setError(null);
    setNote(null);
    setBusy(true);
    const result = await portalRequest<PhotoResponse>(`/api/portal/admin/cars/${car.id}/photo`, { method: "DELETE" });
    setBusy(false);
    if (!result.ok) {
      setError(errorText(result.error, result.status));
      return;
    }
    setNote("Uploaded photo removed. The car shows its fleet-page photo again, if it has one.");
    await refresh(null);
  }

  return (
    <div className="mt-6 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10" data-car-photo-admin="">
      <h3 className="text-lg font-bold text-white">Car photo</h3>
      <p className="mt-2 text-sm leading-relaxed text-white/70">
        {car.photo
          ? "This car shows the uploaded photo below."
          : "No uploaded photo. The car shows its fleet-page photo, if it has one."}{" "}
        JPEG, PNG or WebP, up to 5 MB.
      </p>
      <form onSubmit={upload} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          aria-label="Car photo file"
          className="block w-full text-sm text-white/80 file:mr-3 file:rounded-md file:border-0 file:bg-white/10 file:px-3 file:py-2 file:text-white"
        />
        <Button type="submit" disabled={busy} className="h-11 bg-red px-5 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90">
          {car.photo ? "Replace photo" : "Upload photo"}
        </Button>
        {car.photo ? (
          <Button type="button" variant="outline" disabled={busy} onClick={remove} className="h-11">
            Remove uploaded photo
          </Button>
        ) : null}
      </form>
      {note ? <p className="mt-3 text-sm text-gold" role="status">{note}</p> : null}
      {error ? <p className="mt-3 text-sm text-red" role="alert">{error}</p> : null}
    </div>
  );
}
