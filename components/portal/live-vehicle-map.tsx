"use client";

import { useEffect, useRef } from "react";
import type { TelemetryLocation } from "@/lib/portal/integrations/types";

type LiveVehicleMapProps = {
  location: TelemetryLocation;
  formattedTimestamp: string;
  freshnessLabel: string;
  freshnessClass: string;
};

export function LiveVehicleMap({
  location,
  formattedTimestamp,
  freshnessLabel,
  freshnessClass,
}: LiveVehicleMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    let cancelled = false;
    let mapInstance: import("leaflet").Map | null = null;

    void import("leaflet").then((L) => {
      if (cancelled || !el) return;

      const map = L.map(el, {
        center: [location.latitude, location.longitude],
        zoom: 14,
        zoomControl: true,
        attributionControl: true,
        scrollWheelZoom: false,
      });
      mapInstance = map;

      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "&copy; OpenStreetMap contributors",
      }).addTo(map);

      const pinIcon = L.divIcon({
        className: "live-vehicle-pin",
        html: '<div style="width:18px;height:18px;border-radius:9999px;background:#d4af37;border:3px solid #0b1426;box-shadow:0 0 0 3px rgba(212,175,55,0.35);"></div>',
        iconSize: [18, 18],
        iconAnchor: [9, 9],
      });

      L.marker([location.latitude, location.longitude], { icon: pinIcon }).addTo(map);
    });

    return () => {
      cancelled = true;
      if (mapInstance) {
        mapInstance.remove();
        mapInstance = null;
      }
    };
  }, [location.latitude, location.longitude]);

  return (
    <div className="mt-5" data-live-vehicle-map>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-heading tracking-[0.12em] text-white/70 uppercase">
          Last GPS fix
        </span>
        <span className={`tabular-nums ${freshnessClass}`}>
          {formattedTimestamp}
          {freshnessLabel ? ` · ${freshnessLabel}` : ""}
        </span>
      </div>
      <div
        ref={containerRef}
        className="h-56 w-full overflow-hidden rounded-lg bg-navy ring-1 ring-white/10"
        aria-label="Last known vehicle location map"
      />
    </div>
  );
}
