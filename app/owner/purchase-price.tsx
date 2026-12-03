"use client";

import { useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { centsToDollarInput, dollarsToCents, formatUsdFromCents } from "@/lib/portal/ledger";
import type { OwnerCarJson } from "@/lib/portal/types";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

export function PurchasePrice({
  car,
  onSaved,
}: {
  car: OwnerCarJson;
  onSaved: (car: OwnerCarJson) => void;
}) {
  const stored = car.purchasePriceCents;
  const [amount, setAmount] = useState(stored === null ? "" : centsToDollarInput(stored));
  const [seenPrice, setSeenPrice] = useState(stored);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const fieldId = `purchase-price-${car.id}`;

  if (stored !== seenPrice) {
    setSeenPrice(stored);
    setAmount(stored === null ? "" : centsToDollarInput(stored));
  }

  async function save(cents: number | null) {
    setSaving(true);
    setNotice("");
    const result = await portalRequest<{ car: OwnerCarJson }>(`/api/portal/cars/${car.id}`, {
      method: "PATCH",
      body: { purchasePriceCents: cents },
    });
    setSaving(false);
    if (!result.ok || !result.data) {
      setAmount(stored === null ? "" : centsToDollarInput(stored));
      setError(result.error?.fields?.purchasePriceCents ?? "Could not save the purchase price.");
      return;
    }
    setError("");
    setNotice(cents === null ? "Purchase price cleared." : "Purchase price saved.");
    onSaved(result.data.car);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    const text = amount.trim();
    if (!text) {
      setError("");
      await save(null);
      return;
    }
    const cents = dollarsToCents(text);
    if (cents === null) {
      setError("Enter a purchase price greater than zero, such as 25000.00, or leave it blank.");
      return;
    }
    setError("");
    await save(cents);
  }

  return (
    <form className="mt-6 border-t border-white/10 pt-6" onSubmit={onSubmit}>
      <PortalField id={fieldId} label="Purchase price" error={error}>
        <Input
          id={fieldId}
          inputMode="decimal"
          autoComplete="off"
          placeholder="25000.00"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${fieldId}-hint ${fieldId}-error` : `${fieldId}-hint`}
          className={`${portalInputClass} w-full min-w-0 max-w-xs [color-scheme:dark]`}
        />
      </PortalField>
      <p id={`${fieldId}-hint`} className="mt-2 max-w-xl text-sm leading-relaxed text-white/60">
        Optional. Enter what you paid for this car, in dollars. Leave it blank and no ROI is shown.
      </p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button type="submit" className={primaryButton} disabled={saving}>
          {saving ? "Saving" : "Save purchase price"}
        </Button>
        {stored !== null ? (
          <Button
            type="button"
            variant="outline"
            className={secondaryButton}
            disabled={saving}
            onClick={() => {
              setAmount("");
              void save(null);
            }}
          >
            Clear purchase price
          </Button>
        ) : null}
      </div>
      {notice ? (
        <p className="mt-3 text-sm text-white/70" role="status">
          {notice}
        </p>
      ) : null}
      {car.roi ? (
        <div id={`car-${car.id}-roi`} className="mt-6">
          <h3 className="font-heading text-xs tracking-[0.16em] text-gold uppercase">ROI</h3>
          <p className="mt-2 text-3xl font-bold text-white tabular-nums">{car.roi.percentLabel}</p>
          <p className="mt-2 text-sm text-white/80 tabular-nums">
            Lifetime net {formatUsdFromCents(car.roi.lifetimeNetCents)} divided by purchase price{" "}
            {formatUsdFromCents(car.roi.purchasePriceCents)}.
          </p>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-white/60">{car.roi.label}</p>
        </div>
      ) : null}
    </form>
  );
}
