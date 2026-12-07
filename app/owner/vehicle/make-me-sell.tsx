"use client";

import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { ListingCard } from "@/components/marketplace/listing-card";
import { Panel } from "@/components/portal/owner-ui";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { OwnerListingView } from "@/lib/portal/sale-listing";
import {
  askInputToCents,
  centsToAskInput,
  MAKE_ME_SELL_INTRO,
  MAKE_ME_SELL_NAME_NOTE,
  MAKE_ME_SELL_PREVIEW_NOTE,
  MAKE_ME_SELL_PRIVATE,
  PUBLISH_ATTESTATION_TEXT,
  PUBLISH_ATTESTATION_VERSION,
  PUBLISH_BLOCKED_NOTE,
  PUBLISH_NEEDS_NAME_NOTE,
  PUBLISH_UNAVAILABLE_NOTE,
  SALE_ASK_ERROR,
} from "@/lib/portal/sale-listing-ui";

const primaryButton = "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

type Car = { carId: number; year: number | string; make: string; model: string };

/**
 * "Make Me Sell" on the owner vehicle detail page (Chris 2026-12-07 2:00 AM ET). Saving an asking price is
 * PRIVATE until the owner ticks the "Publish my listing" consent checkbox next to the price (Chris 2:07 AM ET).
 * Unchecked by default. Ticking logs the exact wording and version server-side; unticking unpublishes and the price
 * stays saved. The Marketplace page does not exist yet, so nothing is public in this slice. The per-figure
 * opt-ins (gross income, net to owner, utilization) are not shown yet.
 * Hidden until migration 0025 is applied (the API answers available:false), so it is safe to ship first.
 */
export function MakeMeSell({ car }: { car: Car }) {
  const [view, setView] = useState<OwnerListingView | null>(null);
  const [amount, setAmount] = useState("");
  const [error, setError] = useState("");
  const [consent, setConsent] = useState(false);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const fieldId = `make-me-sell-${car.carId}`;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<OwnerListingView>(`/api/portal/cars/${car.carId}/listing`);
      if (cancelled || !result.ok || !result.data) return;
      setView(result.data);
      setAmount(result.data.listing ? centsToAskInput(result.data.listing.askCents) : "");
    })();
    return () => {
      cancelled = true;
    };
  }, [car.carId]);

  if (!view || !view.available) return null;
  const listing = view.listing;
  const readOnly = view.readOnly;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    const cents = askInputToCents(amount);
    if (cents === null) {
      setError(SALE_ASK_ERROR);
      return;
    }
    setError("");
    setSaving(true);
    const result = await portalRequest<OwnerListingView>(`/api/portal/cars/${car.carId}/listing`, {
      method: "PUT",
      // A new listing carries the checkbox with it; an existing one changes the box only when it is clicked.
      body: listing
        ? { askCents: cents }
        : { askCents: cents, published: consent, attestationVersion: PUBLISH_ATTESTATION_VERSION },
    });
    setSaving(false);
    if (!result.ok || !result.data) {
      setError(result.error?.fields?.askCents ?? result.error?.fields?.published ?? "Could not save the asking price.");
      return;
    }
    setView(result.data);
    setNotice(listing ? "Asking price updated." : result.data.listing?.published ? "Saved and published." : "Saved privately. Nothing is public.");
  }

  async function onConsent(checked: boolean) {
    setNotice("");
    setError("");
    if (!listing) {
      setConsent(checked);
      return;
    }
    setSaving(true);
    const result = await portalRequest<OwnerListingView>(`/api/portal/cars/${car.carId}/listing`, {
      method: "PUT",
      body: { askCents: listing.askCents, published: checked, attestationVersion: PUBLISH_ATTESTATION_VERSION },
    });
    setSaving(false);
    if (!result.ok || !result.data) {
      setError(result.error?.fields?.published ?? "Could not change publishing.");
      return;
    }
    setView(result.data);
    setNotice(checked ? "Published. Your ad is on the Marketplace when it opens." : "Unpublished. Your price stays saved privately.");
  }

  async function onRemove() {
    setSaving(true);
    setNotice("");
    const result = await portalRequest<{ cleared: boolean }>(`/api/portal/cars/${car.carId}/listing`, { method: "DELETE" });
    setSaving(false);
    if (!result.ok) {
      setError("Could not remove the listing.");
      return;
    }
    setError("");
    setAmount("");
    setConsent(false);
    setView({ ...view!, listing: null, preview: null });
    setNotice("Price removed.");
  }

  const preview = view.preview;
  // Ticking needs a usable public name (set on the Account page, or the default) and migration 0026. Unticking is always
  // possible, so a published ad can be taken down.
  const cannotPublish = !view.publishable && !listing?.published;
  const publishNote =
    view.publishBlock === "no_name"
      ? PUBLISH_NEEDS_NAME_NOTE
      : view.publishBlock === "blocked"
        ? PUBLISH_BLOCKED_NOTE
        : view.publishBlock === "unavailable"
          ? PUBLISH_UNAVAILABLE_NOTE
          : null;
  return (
    <Panel
      id="make-me-sell"
      title="Make Me Sell"
      subtitle="Your private asking price"
      accent="gold"
      className="mt-6"
      aside={
        <span
          data-listing-status
          className="rounded-full bg-gold/15 px-3 py-1 text-xs text-gold ring-1 ring-gold/40"
        >
          {listing ? (listing.published ? "Published · Marketplace not open yet" : "Private · not published") : "No price set"}
        </span>
      }
    >
      <p className="mt-4 max-w-2xl text-sm leading-relaxed text-white/80">{MAKE_ME_SELL_INTRO}</p>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-white/60">{MAKE_ME_SELL_PRIVATE}</p>
      {readOnly ? (
        <p className="mt-4 text-sm text-white/70" role="status">
          This car is no longer on your account, so this is read-only.
        </p>
      ) : (
        <form className="mt-5" onSubmit={onSubmit}>
          <PortalField id={fieldId} label="Asking price" error={error}>
            <div className="flex max-w-xs items-center gap-2">
              <span aria-hidden className="text-white/50">
                $
              </span>
              <Input
                id={fieldId}
                inputMode="numeric"
                autoComplete="off"
                placeholder="17900"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? `${fieldId}-hint ${fieldId}-error` : `${fieldId}-hint`}
                className={`${portalInputClass} w-full min-w-0 [color-scheme:dark]`}
              />
            </div>
          </PortalField>
          <p id={`${fieldId}-hint`} className="mt-2 max-w-xl text-sm leading-relaxed text-white/60">
            Whole dollars, from $1,000 to $2,000,000. Removing the price also unpublishes.
          </p>
          <label className="mt-4 flex max-w-2xl items-start gap-3 rounded-lg border border-white/15 bg-white/[0.03] p-3 text-sm leading-relaxed text-white/85">
            <input
              type="checkbox"
              data-publish-consent
              checked={listing ? listing.published : consent}
              disabled={saving || cannotPublish}
              onChange={(event) => void onConsent(event.target.checked)}
              className="mt-1 size-4 shrink-0 accent-red"
            />
            <span>{PUBLISH_ATTESTATION_TEXT}</span>
          </label>
          {cannotPublish && publishNote ? (
            <p className="mt-2 max-w-2xl text-sm text-white/65" data-publish-needs-name role="status">
              {publishNote}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <Button type="submit" className={primaryButton} disabled={saving}>
              {saving ? "Saving" : listing ? "Update price" : "Save price"}
            </Button>
            {listing ? (
              <Button type="button" variant="outline" className={secondaryButton} disabled={saving} onClick={() => void onRemove()}>
                Remove price
              </Button>
            ) : null}
          </div>
          {notice ? (
            <p className="mt-3 text-sm text-white/70" role="status">
              {notice}
            </p>
          ) : null}
        </form>
      )}

      {preview ? (
        <div className="mt-6 grid gap-5 sm:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]" data-listing-preview>
          <ListingCard
            preview
            listing={{
              ref: preview.publicRef,
              year: preview.year,
              make: preview.make,
              model: preview.model,
              askLabel: preview.askLabel,
              state: preview.state,
              listedBy: view.listedBy,
            }}
          />
          <div className="text-sm leading-relaxed text-white/65">
            <p className="text-white/85">{MAKE_ME_SELL_PREVIEW_NOTE}</p>
            <p className="mt-2" data-public-name-note>
              {MAKE_ME_SELL_NAME_NOTE}{" "}
              <a href="/owner/account/" className="text-gold underline-offset-4 hover:underline">
                Account page
              </a>
            </p>
            <p className="mt-3 font-semibold text-white">Never shown:</p>
            <ul className="mt-1 list-disc pl-5">
              <li>Your email or phone</li>
              <li>Plate, VIN, location or address</li>
              <li>Guest names or trip details</li>
              <li>Your purchase price or ROI</li>
            </ul>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}
