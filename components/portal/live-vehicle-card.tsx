"use client";

import { useEffect, useId, useRef, useState } from "react";
import { portalRequest } from "@/components/portal/api";
import { LiveVehicleMap } from "@/components/portal/live-vehicle-map";
import type {
  TelemetryFreshness,
  TelemetryStoredCodes,
  TelemetryValue,
  VehicleTelemetryPayload,
} from "@/lib/portal/integrations/types";

type LiveVehicleCardProps = {
  carId: number;
  mode: "admin" | "owner";
};

const DATE_TIME_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

const SHORT_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  year: "numeric",
});

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return DATE_TIME_FMT.format(new Date(ms));
}

function formatCodeDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  return SHORT_DATE_FMT.format(new Date(ms));
}

function freshnessLabel(freshness: TelemetryFreshness): string {
  if (freshness === "offline") return "Offline (>7d)";
  if (freshness === "stale") return "Stale (>24h)";
  return "";
}

function freshnessPillClass(freshness: TelemetryFreshness): string {
  if (freshness === "offline") {
    return "bg-red-500/15 text-red-300 ring-1 ring-red-400/35";
  }
  if (freshness === "stale") {
    return "bg-amber-500/15 text-amber-200 ring-1 ring-amber-400/35";
  }
  return "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/30";
}

function freshnessCardClass(freshness: TelemetryFreshness | null): string {
  if (freshness === "offline") return "ring-red-400/35 bg-red-950/20";
  if (freshness === "stale") return "ring-amber-400/35 bg-amber-950/15";
  return "ring-white/10 bg-navy/60";
}

function freshnessValueClass(freshness: TelemetryFreshness | null): string {
  if (freshness === "offline") return "text-red-200/80";
  if (freshness === "stale") return "text-amber-100";
  return "text-white";
}

function freshnessTimeClass(freshness: TelemetryFreshness | null): string {
  if (freshness === "offline") return "text-red-300/85";
  if (freshness === "stale") return "text-amber-300/85";
  return "text-white/55";
}

function formatMiles(n: number): string {
  return `${Math.round(n).toLocaleString("en-US")} mi`;
}

function formatMilesExact(n: number): string {
  return `${n.toLocaleString("en-US", { maximumFractionDigits: 1 })} mi`;
}

function SignalTile({
  label,
  valueText,
  timestamp,
  freshness,
  testId,
}: {
  label: string;
  valueText: string;
  timestamp: string | null;
  freshness: TelemetryFreshness | null;
  testId: string;
}) {
  const tag = freshness ? freshnessLabel(freshness) : "";
  return (
    <div
      className={`rounded-lg p-3.5 ring-1 ${freshnessCardClass(freshness)}`}
      data-signal={testId}
      data-freshness={freshness ?? "none"}
    >
      <p className="text-xs text-white/60">{label}</p>
      <p className={`mt-1 font-heading text-lg font-bold tabular-nums ${freshnessValueClass(freshness)}`}>
        {valueText}
      </p>
      <p className={`mt-1 text-[11px] tabular-nums ${freshnessTimeClass(freshness)}`}>
        {timestamp ? formatTimestamp(timestamp) : "No reading"}
        {tag ? ` · ${tag}` : ""}
      </p>
    </div>
  );
}

function numericTile(
  label: string,
  sig: TelemetryValue<number> | null,
  fmt: (v: number) => string,
  testId: string
) {
  return (
    <SignalTile
      key={testId}
      label={label}
      valueText={sig ? fmt(sig.value) : "—"}
      timestamp={sig ? sig.timestamp : null}
      freshness={sig ? sig.freshness : null}
      testId={testId}
    />
  );
}

const STORED_CODES_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function isRecentCode(reportedAt: string, now?: Date): boolean {
  const reported = Date.parse(reportedAt);
  return Number.isFinite(reported) && (now ?? new Date()).getTime() - reported <= STORED_CODES_WINDOW_MS;
}

export function StoredCodesHistory({ codes, now }: { codes: TelemetryStoredCodes | null; now?: Date }) {
  const list = codes?.codes ?? [];
  if (!codes || list.length === 0) {
    return <p className="mt-4 text-sm text-white/75">No codes reported.</p>;
  }
  const older = !isRecentCode(codes.reportedAt, now);
  return (
    <ul className="mt-4 divide-y divide-white/10" data-stored-codes-history>
      {list.map((code, index) => (
        <li key={`${code}-${index}`} className="flex flex-wrap items-center justify-between gap-2 py-3" data-code-age={older ? "older" : "recent"}>
          <span className="font-mono text-base font-bold text-white">{code}</span>
          <span className="flex flex-wrap items-center gap-2 text-sm text-white/75">
            <time dateTime={codes.reportedAt}>Reported {formatCodeDate(codes.reportedAt)}</time>
            <span className="rounded-full px-2 py-0.5 text-xs text-white/80 ring-1 ring-white/20">
              {older ? "Older than 7 days" : "Last 7 days"}
            </span>
          </span>
        </li>
      ))}
    </ul>
  );
}

export function StoredCodesTile({
  codes,
  now,
  defaultOpen = false,
}: {
  codes: TelemetryStoredCodes | null;
  now?: Date;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const recent = codes !== null && isRecentCode(codes.reportedAt, now);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (open && dialog && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
  }, [open]);

  return (
    <div className="h-full" data-signal="stored-codes">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
        className="h-full w-full cursor-pointer rounded-lg bg-navy/60 p-3.5 text-left ring-1 ring-white/10 hover:ring-white/30 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold"
      >
        <span className="block text-xs text-white/60">Stored codes</span>
        <span className={`mt-1 block font-heading font-bold tabular-nums text-white ${recent ? "text-lg" : "text-base"}`}>
          {recent && codes ? `Codes reported ${formatCodeDate(codes.reportedAt)}` : "No codes reported in the last 7 days."}
        </span>
        <span className="mt-2 block text-xs text-gold">View code history</span>
      </button>
      {open ? (
        <dialog
          ref={dialogRef}
          aria-labelledby={titleId}
          onClose={() => setOpen(false)}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
          {...(defaultOpen ? { open: true } : {})}
          className="m-auto max-h-[80vh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl bg-navy-mid p-5 text-left text-white ring-1 ring-white/15 backdrop:bg-black/70 sm:p-6"
        >
          <div className="flex items-center justify-between gap-4">
            <h3 id={titleId} className="font-heading text-lg font-bold text-white">Code history</h3>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-lg px-3 py-1.5 text-sm text-white ring-1 ring-white/20 hover:bg-white/10"
            >
              Close
            </button>
          </div>
          <p className="mt-2 text-sm text-white/60">Codes in the latest stored list reported by the vehicle.</p>
          <StoredCodesHistory codes={codes} now={now} />
        </dialog>
      ) : null}
    </div>
  );
}

export function LiveVehicleCard({ carId, mode }: LiveVehicleCardProps) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "hidden" }
    | { kind: "ready"; payload: VehicleTelemetryPayload }
    | { kind: "error" }
  >({ kind: "loading" });

  useEffect(() => {
    let active = true;
    const path =
      mode === "admin"
        ? `/api/portal/admin/cars/${carId}/telemetry`
        : `/api/portal/cars/${carId}/telemetry`;

    void portalRequest<VehicleTelemetryPayload>(path).then((res) => {
      if (!active) return;
      if (res.status === 403 || res.status === 404) {
        setState({ kind: "hidden" });
        return;
      }
      if (!res.ok || !res.data) {
        setState({ kind: "error" });
        return;
      }
      setState({ kind: "ready", payload: res.data });
    });

    return () => {
      active = false;
    };
  }, [carId, mode]);

  if (state.kind === "hidden") return null;

  return <LiveVehicleView carId={carId} mode={mode} payload={state.kind === "ready" ? state.payload : state.kind === "error" ? "error" : null} />;
}

/** Shared presentation for the admin and owner cards. */
export function LiveVehicleView({
  carId,
  mode,
  payload,
  now,
  defaultCodeHistoryOpen = false,
}: LiveVehicleCardProps & {
  payload: VehicleTelemetryPayload | "error" | null;
  now?: Date;
  defaultCodeHistoryOpen?: boolean;
}) {
  const state = payload === null
    ? ({ kind: "loading" } as const)
    : payload === "error"
      ? ({ kind: "error" } as const)
      : ({ kind: "ready", payload } as const);

  return (
    <section
      className={mode === "admin" ? "mt-10" : "mt-6"}
      aria-labelledby={`live-vehicle-title-${carId}`}
      data-live-vehicle-card
      data-live-vehicle-mode={mode}
    >
      <div className="rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2
            id={`live-vehicle-title-${carId}`}
            className="font-heading text-lg font-bold tracking-[0.04em] text-white"
          >
            Live vehicle
          </h2>
          {state.kind === "ready" && state.payload.status === "ok" && state.payload.lastSeen ? (
            <span
              className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs tabular-nums ${freshnessPillClass(state.payload.lastSeen.freshness)}`}
              data-live-vehicle-last-seen
            >
              Last seen {formatTimestamp(state.payload.lastSeen.timestamp)}
              {freshnessLabel(state.payload.lastSeen.freshness)
                ? ` · ${freshnessLabel(state.payload.lastSeen.freshness)}`
                : ""}
            </span>
          ) : null}
        </div>

        {state.kind === "loading" ? (
          <p className="mt-4 text-sm text-white/55">Loading live vehicle data…</p>
        ) : state.kind === "error" ? (
          <p className="mt-4 text-sm text-white/65">Live vehicle data is temporarily unavailable.</p>
        ) : state.payload.status === "not_available" ? (
          <p className="mt-4 text-sm text-white/75" data-live-vehicle-not-available>
            {state.payload.message}
          </p>
        ) : state.payload.status === "unavailable" ? (
          <p className="mt-4 text-sm text-white/70" data-live-vehicle-unavailable>
            {state.payload.message}
          </p>
        ) : (
          <>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {numericTile("Odometer", state.payload.signals.odometerMiles, formatMiles, "odometer")}
              {numericTile("Fuel", state.payload.signals.fuelPercent, (v) => `${Math.round(v)}%`, "fuel")}
              {numericTile("12V battery", state.payload.signals.batteryVolts, (v) => `${v.toFixed(1)} V`, "battery")}
              {numericTile("Coolant temp", state.payload.signals.coolantTempF, (v) => `${Math.round(v)} °F`, "coolant")}
              {numericTile(
                "Distance with check-engine light",
                state.payload.signals.distanceWithMilMiles,
                formatMilesExact,
                "mil-distance"
              )}
              {numericTile(
                "Distance since codes cleared",
                state.payload.signals.distanceSinceDtcClearMiles,
                formatMilesExact,
                "dtc-clear-distance"
              )}
              <StoredCodesTile key={carId} codes={state.payload.signals.storedCodes} now={now} defaultOpen={defaultCodeHistoryOpen} />
            </div>

            {mode === "admin" && state.payload.location ? (
              <LiveVehicleMap
                location={state.payload.location}
                formattedTimestamp={formatTimestamp(state.payload.location.timestamp)}
                freshnessLabel={freshnessLabel(state.payload.location.freshness)}
                freshnessClass={freshnessTimeClass(state.payload.location.freshness)}
              />
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
