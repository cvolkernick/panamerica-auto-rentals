"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { RoiModeToggle, useRoiMode, type RoiMode } from "@/components/portal/my-costs";
import { formatUsdFromCents } from "@/lib/portal/ledger";
import type { OwnerCostsJson } from "@/lib/portal/owner-costs-store";
import type { CarRoi } from "@/lib/portal/roi";

/**
 * Account page ROI (Chris 2026-12-09 6:07 and 6:09 AM ET): the same Standard / Including my costs toggle as the
 * car page and the owner statement, between ROI before the owner's own costs (the figure shown before) and ROI
 * after them. The choice is in the URL (?roi=...), shared with the car page; nothing is stored on the server.
 * Without My costs (before migration 0029, or no purchase price) this is exactly the old ROI block.
 */

export function AccountRoiView({
  standardRoi,
  costs,
  mode,
  onMode,
  carId,
}: {
  standardRoi: CarRoi;
  costs: OwnerCostsJson | null;
  mode: RoiMode;
  onMode?: (next: RoiMode) => void;
  carId: number;
}) {
  const after = costs !== null && mode === "costs";
  const roi = after ? (costs.lifetime.roiAfterCosts ?? standardRoi) : standardRoi;
  const net = after ? costs.lifetime.netAfterCostsCents : standardRoi.lifetimeNetCents;
  return (
    <div id={`car-${carId}-roi`} className="mt-6" data-account-roi={after ? "costs" : "standard"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-heading text-xs tracking-[0.16em] text-gold uppercase">
          {costs === null ? "ROI" : after ? "ROI after your costs" : "ROI before your costs"}
        </h3>
        {costs === null ? null : <RoiModeToggle mode={mode} onChange={onMode} />}
      </div>
      <p className="mt-2 text-3xl font-bold text-white tabular-nums">{roi.percentLabel}</p>
      <p className="mt-2 text-sm text-white/80 tabular-nums">
        {after ? "Lifetime net after your costs " : "Lifetime net "}
        {formatUsdFromCents(net)} divided by purchase price {formatUsdFromCents(standardRoi.purchasePriceCents)}.
      </p>
      <p className="mt-2 max-w-xl text-sm leading-relaxed text-white/60">{after ? roi.label : standardRoi.label}</p>
    </div>
  );
}

export function AccountRoi({ carId, standardRoi }: { carId: number; standardRoi: CarRoi }) {
  const [costs, setCosts] = useState<OwnerCostsJson | null>(null);
  const [mode, setMode] = useRoiMode(costs ? costs.entries.length > 0 : false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<OwnerCostsJson | { available: false }>("/api/portal/cars/" + carId + "/my-costs");
      if (cancelled) return;
      setCosts(result.ok && result.data && result.data.available ? result.data : null);
    })();
    return () => {
      cancelled = true;
    };
  }, [carId]);

  return <AccountRoiView carId={carId} standardRoi={standardRoi} costs={costs} mode={mode} onMode={setMode} />;
}
