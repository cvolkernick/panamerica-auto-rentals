"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { CarInsuranceBadge } from "@/components/portal/car-insurance-badge";
import { PortalCarPhoto } from "@/components/portal/car-photo";
import { OwnerAppShell } from "@/components/portal/owner-app-shell";
import {
  PortalForbidden,
  PortalLogout,
  PortalNotice,
} from "@/components/portal/ui";
import { PortalRoleSwitcher } from "@/components/portal/role-switcher";
import { AccountSmsSection } from "@/components/portal/account-sms-section";
import { PublicNameSection } from "@/components/portal/public-name-section";
import { W9Section } from "@/components/portal/w9-section";
import { sessionRoleFlags } from "@/lib/portal/destinations";
import { currentSignInHref } from "@/lib/portal/sign-in-next";
import { utilizationDetail } from "@/lib/portal/utilization";
import type { OwnerCarJson, SessionJson } from "@/lib/portal/types";

import { CarMoney } from "../admin/car-money";
import { FleetSummary } from "./fleet-summary";
import { PurchasePrice } from "./purchase-price";

type Gate =
  | { kind: "loading" }
  | { kind: "forbidden"; email?: string }
  | { kind: "error" }
  | { kind: "ready"; session: SessionJson; cars: OwnerCarJson[] };

function CarFacts({ car, onSaved }: { car: OwnerCarJson; onSaved: (car: OwnerCarJson) => void }) {
  const facts = [
    ["Color", car.color],
    ["Plate", car.licensePlate],
    ["VIN", car.vin],
  ] as const;
  return (
    <article id={`car-${car.id}`} className="@container w-full min-w-0 scroll-mt-6 overflow-hidden rounded-xl bg-navy-mid ring-1 ring-white/10">
      <PortalCarPhoto year={car.year} make={car.make} model={car.model} size="card" photo={car.photo} />
      <div className="p-6">
      <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">
        {car.year}
      </p>
      <h2 className="mt-2 text-2xl font-bold break-words text-white">
        {car.make} {car.model}
      </h2>
      <p className="mt-3">
        <CarInsuranceBadge insuranceStatus={car.insuranceStatus} insuranceType={car.insuranceType} />
      </p>
      <dl className="mt-6 divide-y divide-white/10">
        {facts.map(([term, value]) => (
          <div
            key={term}
            className="grid min-w-0 grid-cols-1 gap-1 py-4 @md:grid-cols-[minmax(0,9rem)_minmax(0,1fr)] @md:items-baseline"
          >
            <dt className="font-heading text-xs tracking-[0.16em] text-white/55 uppercase">
              {term}
            </dt>
            <dd className="min-w-0 text-base text-white wrap-anywhere">{value}</dd>
          </div>
        ))}
        <div
          data-car-utilization
          className="grid min-w-0 grid-cols-1 gap-1 py-4 @md:grid-cols-[minmax(0,9rem)_minmax(0,1fr)] @md:items-baseline"
        >
          <dt className="font-heading text-xs tracking-[0.16em] text-white/55 uppercase">Utilization</dt>
          <dd className="min-w-0 text-base text-white wrap-anywhere">
            <span className="font-bold tabular-nums">{car.utilization.percentLabel}</span>
            <span className="block text-sm text-white/65">
              Lifetime since {car.utilization.windowStart} · {utilizationDetail(car.utilization)}
            </span>
          </dd>
        </div>
      </dl>
      <PurchasePrice car={car} onSaved={onSaved} />
      </div>
    </article>
  );
}

/** Classic owner tools, now at /owner/account/ so /owner/ can be the dashboard. */
export function OwnerPortal() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [reloadToken, setReloadToken] = useState(0);
  const [view, setView] = useState<"fleet" | "cars">("fleet");

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.network) {
        setGate({ kind: "error" });
        return;
      }
      if (session.status === 401) {
        window.location.replace(currentSignInHref());
        return;
      }
      if (session.status === 403) {
        setGate({ kind: "forbidden", email: session.error?.email });
        return;
      }
      if (!session.ok || !session.data) {
        setGate({ kind: "error" });
        return;
      }
      const cars = await portalRequest<{ cars: OwnerCarJson[] }>("/api/portal/cars");
      if (cancelled) return;
      if (cars.status === 403) {
        setGate({ kind: "forbidden", email: session.data.email });
        return;
      }
      if (!cars.ok || !cars.data) {
        setGate({ kind: "error" });
        return;
      }
      setGate({ kind: "ready", session: session.data, cars: cars.data.cars });
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;
  if (gate.kind === "loading") {
    return (
      <OwnerAppShell active="account" title="Account" ownerName="Owner">
        <PortalNotice>Loading your cars.</PortalNotice>
      </OwnerAppShell>
    );
  }
  if (gate.kind === "error") {
    return (
      <OwnerAppShell active="account" title="Account" ownerName="Owner">
        <PortalNotice>Could not load your cars. Refresh and try again.</PortalNotice>
      </OwnerAppShell>
    );
  }

  return (
    <OwnerAppShell
      active="account"
      title="Account"
      ownerName={gate.session.viewAs?.name || gate.session.owner.name || gate.session.email}
      crumbs={[]}
      toolbar={<PortalRoleSwitcher roles={sessionRoleFlags(gate.session)} current="owner" />}
      footer={<PortalLogout onDone={() => setReloadToken((value) => value + 1)} />}
    >
      <p className="mt-6 text-sm text-white/70">
        Signed in as {gate.session.email}. Phone, text messages, public name, W-9, purchase price, VIN, lifetime utilization and monthly statement history.
      </p>
      {gate.cars.length === 0 ? (
        <p className="mt-10 text-base leading-relaxed text-white/70">No cars yet.</p>
      ) : (
        <>
          <div role="tablist" aria-label="Owner views" className="mt-10 flex gap-2">
            {(
              [
                ["fleet", "Fleet summary"],
                ["cars", "Each car"],
              ] as const
            ).map(([key, text]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={view === key}
                onClick={() => setView(key)}
                className={`h-11 rounded-md px-5 font-heading text-xs tracking-[0.16em] uppercase ring-1 ${
                  view === key ? "bg-gold text-navy ring-gold" : "bg-transparent text-white ring-white/25 hover:bg-white/10"
                }`}
              >
                {text}
              </button>
            ))}
          </div>
          {view === "fleet" ? (
            <div className="mt-8">
              <FleetSummary
                ownerId={null}
                onOpenCar={(carId) => {
                  setView("cars");
                  setTimeout(() => document.getElementById(`car-${carId}`)?.scrollIntoView(), 0);
                }}
              />
            </div>
          ) : (
            <ul className="mt-10 grid gap-10">
              {gate.cars.map((car) => (
                <li key={car.id} className="min-w-0">
                  <CarFacts
                    car={car}
                    onSaved={(next) => {
                      setGate((current) =>
                        current.kind === "ready"
                          ? { ...current, cars: current.cars.map((item) => (item.id === next.id ? next : item)) }
                          : current
                      );
                    }}
                  />
                  <CarMoney carId={car.id} mode="owner" />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <AccountSmsSection />
      <PublicNameSection />
      <W9Section />
    </OwnerAppShell>
  );
}

export const OwnerAccount = OwnerPortal;
