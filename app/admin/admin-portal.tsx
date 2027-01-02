"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { CarInsuranceBadge, CarInsuranceFields } from "@/components/portal/car-insurance-badge";
import { PortalCarPhoto } from "@/components/portal/car-photo";
import { InviteLinkPanel, useInviteLinks } from "@/components/portal/invite-link";
import { AdminNav, PendingApprovalsCallout } from "@/components/portal/admin-nav";
import { PortalRoleSwitcher } from "@/components/portal/role-switcher";
import { AccountSmsAdminFacts, AccountSmsSection } from "@/components/portal/account-sms-section";
import { ReceiptStorageBanner } from "@/components/portal/storage-banner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  PortalField,
  PortalForbidden,
  PortalLogin,
  PortalLogout,
  PortalNotice,
  PortalShell,
  portalInputClass,
} from "@/components/portal/ui";
import { carAdminHref } from "@/lib/portal/car-path";
import { formatMonthLabel } from "@/lib/portal/ledger";
import { addDays } from "@/lib/portal/statement";


import { sessionRoleFlags, type PortalRoleFlags } from "@/lib/portal/destinations";
import type { StorageStatusJson } from "@/lib/portal/receipts-usage";
import type { UpcomingCarJson } from "@/lib/portal/car-maintenance-page-shared";
import type { AdminAccountJson, CarJson, OwnerJson, PortalErrorJson, SessionJson } from "@/lib/portal/types";
import { parseCarCreate, parseCarPatch, parseOwnerCreate, parseOwnerPatch } from "@/lib/portal/validate";

import { FleetSummary } from "../owner/fleet-summary";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const selectClass = `${portalInputClass} w-full min-w-0 rounded-lg border border-input bg-transparent px-2.5`;

type Gate =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "forbidden"; email?: string }
  | { kind: "not-admin" }
  | { kind: "error" }
  | { kind: "ready" };

type OwnerForm = {
  name: string;
  email: string;
  storedAdmin: string;
  promoStartDate: string;
  /** Legacy 0045 first-month promo (YYYY-MM), kept as stored unless cleared here. */
  promoFirstMonth: string;
  /** The legacy month as stored when Edit was opened ("" for a new owner). */
  legacyPromoFirstMonth: string;
};
type CarForm = {
  ownerId: string;
  year: string;
  make: string;
  model: string;
  color: string;
  licensePlate: string;
  vin: string;
  insuranceStatus: string;
  insuranceType: string;
};

const emptyOwner = (): OwnerForm => ({
  name: "",
  email: "",
  storedAdmin: "0",
  promoStartDate: "",
  promoFirstMonth: "",
  legacyPromoFirstMonth: "",
});
const emptyCar = (): CarForm => ({
  ownerId: "",
  year: "",
  make: "",
  model: "",
  color: "",
  licensePlate: "",
  vin: "",
  insuranceStatus: "",
  insuranceType: "",
});

function fieldsFrom(error: PortalErrorJson | null): Record<string, string> {
  return error?.fields ?? {};
}

/** Accounts without the owner role (today: manager-only logins). Older servers send no roles. */
function hasOwnerRole(account: AdminAccountJson): boolean {
  return account.roles?.owner !== false;
}

function roleLabel(account: AdminAccountJson): string {
  const parts: string[] = [];
  if (account.storedAdmin) parts.push("Admin");
  if (hasOwnerRole(account)) parts.push("Owner");
  if (account.roles?.manager) parts.push("Manager");
  return parts.join(" · ");
}

export function AdminPortal() {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [email, setEmail] = useState("");
  const [roles, setRoles] = useState<PortalRoleFlags | null>(null);
  const [owners, setOwners] = useState<AdminAccountJson[]>([]);
  const [cars, setCars] = useState<CarJson[]>([]);
  const [ownerForm, setOwnerForm] = useState<OwnerForm>(emptyOwner);
  const [ownerId, setOwnerId] = useState<number | null>(null);
  const [ownerErrors, setOwnerErrors] = useState<Record<string, string>>({});
  const [carForm, setCarForm] = useState<CarForm>(emptyCar);
  const [carId, setCarId] = useState<number | null>(null);
  const [carErrors, setCarErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  const inviteLinks = useInviteLinks();
  const [fleetOwnerId, setFleetOwnerId] = useState<number | null>(null);
  const [ownerMode, setOwnerMode] = useState<"new" | "existing">("new");
  const [existingForm, setExistingForm] = useState({ accountId: "", confirm: false });
  const [existingErrors, setExistingErrors] = useState<Record<string, string>>({});
  const [storageStatus, setStorageStatus] = useState<StorageStatusJson | null>(null);
  const [upcomingByCar, setUpcomingByCar] = useState<Record<number, UpcomingCarJson>>({});

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const session = await portalRequest<SessionJson>("/api/portal/session");
      if (cancelled) return;
      if (session.network || (!session.ok && session.status !== 401 && session.status !== 403)) {
        setGate({ kind: "error" });
        return;
      }
      if (session.status === 401) {
        setGate({ kind: "signed-out" });
        return;
      }
      if (session.status === 403) {
        setGate({ kind: "forbidden", email: session.error?.email });
        return;
      }
      if (!session.data?.owner.isAdmin) {
        setEmail(session.data?.email ?? "");
        setGate({ kind: "not-admin" });
        return;
      }
      const [ownerResult, carResult] = await Promise.all([
        portalRequest<{ owners: AdminAccountJson[] }>("/api/portal/admin/owners"),
        portalRequest<{ cars: CarJson[] }>("/api/portal/admin/cars"),
      ]);
      if (cancelled) return;
      if (ownerResult.status === 403 || carResult.status === 403) {
        setGate({ kind: "not-admin" });
        return;
      }
      if (!ownerResult.ok || !ownerResult.data || !carResult.ok || !carResult.data) {
        setGate({ kind: "error" });
        return;
      }
      setEmail(session.data.email);
      setRoles(sessionRoleFlags(session.data));
      setOwners(ownerResult.data.owners);
      setCars(carResult.data.cars);
      setGate({ kind: "ready" });
      // Receipt storage level for the banner. Best effort: any failure just shows no banner.
      const storage = await portalRequest<{ storage: StorageStatusJson | null }>("/api/portal/admin/receipts-storage");
      if (!cancelled) setStorageStatus(storage.ok ? (storage.data?.storage ?? null) : null);
      const upcoming = await portalRequest<{ cars: UpcomingCarJson[] }>("/api/portal/admin/maintenance/upcoming");
      if (!cancelled && upcoming.ok && upcoming.data) {
        const next: Record<number, UpcomingCarJson> = {};
        for (const row of upcoming.data.cars) next[row.carId] = row;
        setUpcomingByCar(next);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadToken]);

  async function saveOwner(event: FormEvent) {
    event.preventDefault();
    const startTrimmed = ownerForm.promoStartDate.trim();
    const legacyTrimmed = ownerForm.promoFirstMonth.trim();
    const body: Record<string, unknown> = {
      name: ownerForm.name,
      email: ownerForm.email,
      storedAdmin: ownerForm.storedAdmin,
      // Blank by default: no promo unless a start date is chosen (never today's date or the current month).
      promoStartDate: startTrimmed === "" ? null : startTrimmed,
    };
    // New owners never get a legacy calendar-month promo. On edit, the legacy month is sent only when changed
    // (for example cleared), so saving an owner never alters it by accident.
    if (!ownerId) body.promoFirstMonth = null;
    else if (legacyTrimmed !== ownerForm.legacyPromoFirstMonth) body.promoFirstMonth = legacyTrimmed === "" ? null : legacyTrimmed;
    const parsed = ownerId ? parseOwnerPatch(body) : parseOwnerCreate(body);
    if (!parsed.ok) {
      setOwnerErrors(parsed.fields);
      return;
    }
    setSaving(true);
    setMessage("");
    const result = await portalRequest<{ owner: OwnerJson }>(
      ownerId ? `/api/portal/admin/owners/${ownerId}` : "/api/portal/admin/owners",
      { method: ownerId ? "PATCH" : "POST", body }
    );
    setSaving(false);
    if (!result.ok) {
      setOwnerErrors(fieldsFrom(result.error));
      setMessage(result.network ? "Could not save the owner." : "Could not save the owner.");
      return;
    }
    setOwnerForm(emptyOwner());
    setOwnerId(null);
    setOwnerErrors({});
    setMessage("Owner saved.");
    setReloadToken((value) => value + 1);
  }

  async function saveCar(event: FormEvent) {
    event.preventDefault();
    const body = { ...carForm };
    const parsed = carId ? parseCarPatch(body) : parseCarCreate(body);
    if (!parsed.ok) {
      setCarErrors(parsed.fields);
      return;
    }
    setSaving(true);
    setMessage("");
    const result = await portalRequest<{ car: CarJson }>(
      carId ? `/api/portal/admin/cars/${carId}` : "/api/portal/admin/cars",
      { method: carId ? "PATCH" : "POST", body }
    );
    setSaving(false);
    if (!result.ok) {
      setCarErrors(fieldsFrom(result.error));
      setMessage("Could not save the car.");
      return;
    }
    setCarForm(emptyCar());
    setCarId(null);
    setCarErrors({});
    setMessage("Car saved.");
    setReloadToken((value) => value + 1);
  }

  async function createInvite(id: number) {
    setMessage("");
    const path = `/api/portal/admin/owners/${id}/invite`;
    let result = await inviteLinks.create(id, path);
    if (!result.ok && result.error?.reason === "account_has_password") {
      // Also a manager with a password set: a new link would replace it, so ask first.
      if (
        !window.confirm(
          "This login is also a manager and already has a password. Make a new invite link anyway? Once used, it replaces their current password."
        )
      ) {
        setMessage("No link made. They sign in as usual.");
        return;
      }
      result = await inviteLinks.create(id, path, { reset: true });
    }
    if (!result.ok || !result.data?.url) setMessage("Could not create an invite link.");
  }

  async function copyInvite(id: number) {
    if (!(await inviteLinks.copy(id))) setMessage("Select the link and copy it.");
  }

  /** Existing account: the admin picks the exact account and confirms it. No email matching. */
  async function addOwnerRole(event: FormEvent) {
    event.preventDefault();
    if (!/^[1-9]\d*$/.test(existingForm.accountId) || !existingForm.confirm) {
      setExistingErrors({
        accountId: /^[1-9]\d*$/.test(existingForm.accountId) ? "" : "Choose the account.",
        confirm: existingForm.confirm ? "" : "Confirm this exact account before adding the owner role.",
      });
      return;
    }
    setSaving(true);
    setMessage("");
    const accountId = existingForm.accountId;
    const result = await portalRequest<{ owner: AdminAccountJson }>(
      `/api/portal/admin/owners/${accountId}/owner-role`,
      { method: "POST", body: { confirm: true } }
    );
    setSaving(false);
    if (!result.ok) {
      setExistingErrors(fieldsFrom(result.error));
      setMessage(
        result.error?.reason === "migration_pending"
          ? "The owner role cannot be added yet (database update pending). Add their car below instead; owning a car makes them an owner."
          : "Could not add the owner role."
      );
      return;
    }
    setExistingForm({ accountId: "", confirm: false });
    setExistingErrors({});
    setOwnerMode("new");
    setCarId(null);
    setCarForm({ ...emptyCar(), ownerId: accountId });
    setMessage("Owner role added. They keep their current login. Their car can be added below.");
    setReloadToken((value) => value + 1);
  }

  async function removeCar(id: number) {
    if (!window.confirm("Delete this car?")) return;
    setSaving(true);
    setMessage("");
    const result = await portalRequest<{ ok: boolean }>(`/api/portal/admin/cars/${id}`, {
      method: "DELETE",
    });
    setSaving(false);
    if (!result.ok) {
      const reason = result.error?.reason;
      setMessage(
        reason === "car_has_trips"
          ? "This car has imported trips, so it stays."
          : reason === "car_has_expenses"
            ? "This car has expenses. Delete those expenses first."
            : reason === "car_has_ledger"
              ? "This car has ledger entries. Delete those entries first."
              : "Could not delete the car."
      );
      return;
    }
    if (carId === id) {
      setCarId(null);
      setCarForm(emptyCar());
    }
    setMessage("Car deleted.");
    setReloadToken((value) => value + 1);
  }

  if (gate.kind === "signed-out") {
    return <PortalLogin onSuccess={() => setReloadToken((value) => value + 1)} />;
  }
  if (gate.kind === "forbidden") return <PortalForbidden email={gate.email} />;
  if (gate.kind === "not-admin") {
    return (
      <PortalShell eyebrow="403" title="Admin only">
        <p className="mt-4 max-w-2xl text-base leading-relaxed text-white/70">
          {email ? <>Signed in as {email}. </> : null}
          This login is not an admin.
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-4">
          <Link
            href="/owner/"
            className="font-heading text-sm tracking-[0.16em] text-gold uppercase hover:text-white"
          >
            Your cars
          </Link>
          <PortalLogout onDone={() => setReloadToken((value) => value + 1)} />
        </div>
      </PortalShell>
    );
  }
  if (gate.kind === "loading") {
    return (
      <PortalShell eyebrow="Admin" title="Owners and cars">
        <PortalNotice>Loading.</PortalNotice>
      </PortalShell>
    );
  }
  if (gate.kind === "error") {
    return (
      <PortalShell eyebrow="Admin" title="Owners and cars">
        <PortalNotice>Could not load the portal. Refresh and try again.</PortalNotice>
      </PortalShell>
    );
  }

  return (
    <PortalShell
      eyebrow="Admin"
      title="Owners and cars"
      lede={
        <>
          Signed in as {email}. Add an owner, then assign each car to an owner. Create an
          invite link so that owner can set a password. Open a car for its details and
          ledger.
        </>
      }
      switcher={<PortalRoleSwitcher roles={roles} current="admin" />}
      actions={<AdminNav current="home" onLogout={() => setReloadToken((value) => value + 1)} />}
    >
      {message ? <PortalNotice>{message}</PortalNotice> : null}
      <PendingApprovalsCallout />
      <ReceiptStorageBanner status={storageStatus} />
      <AccountSmsSection onSaved={() => setReloadToken((value) => value + 1)} />

      <section className="mt-14">
        <h2 className="text-2xl font-bold text-white">Owners</h2>
        {ownerId ? null : (
          <div className="mt-6 flex flex-wrap gap-3" role="group" aria-label="Add owner from">
            <Button
              type="button"
              variant="outline"
              aria-pressed={ownerMode === "new"}
              className={`${secondaryButton} ${ownerMode === "new" ? "bg-white/10" : ""}`}
              onClick={() => setOwnerMode("new")}
            >
              New account
            </Button>
            <Button
              type="button"
              variant="outline"
              aria-pressed={ownerMode === "existing"}
              className={`${secondaryButton} ${ownerMode === "existing" ? "bg-white/10" : ""}`}
              onClick={() => setOwnerMode("existing")}
            >
              Existing account
            </Button>
          </div>
        )}
        {ownerMode === "existing" && !ownerId ? (
          <form
            className="mt-8 grid gap-5 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8"
            onSubmit={addOwnerRole}
          >
            <p className="text-sm leading-relaxed text-white/70">
              For someone who already signs in (for example, a manager who buys a car). Choose that
              exact account and confirm it. They keep their login and password. An email match never
              adds a role.
            </p>
            <PortalField id="existing-account" label="Account" error={existingErrors.accountId}>
              <select
                id="existing-account"
                value={existingForm.accountId}
                onChange={(event) => setExistingForm({ accountId: event.target.value, confirm: false })}
                className={selectClass}
              >
                <option value="">Choose an account</option>
                {owners
                  .filter((account) => !hasOwnerRole(account))
                  .map((account) => (
                    <option key={account.id} value={String(account.id)}>
                      {account.name} · {account.email} (#{account.id}) · {roleLabel(account)}
                    </option>
                  ))}
              </select>
            </PortalField>
            <label className="flex items-start gap-3 text-sm text-white/80">
              <input
                type="checkbox"
                disabled={!existingForm.accountId}
                checked={existingForm.confirm}
                onChange={(event) => setExistingForm({ ...existingForm, confirm: event.target.checked })}
              />
              <span>
                {(() => {
                  const chosen = owners.find((account) => String(account.id) === existingForm.accountId);
                  return chosen
                    ? `I confirm ${chosen.name} (${chosen.email}, #${chosen.id}) is this owner.`
                    : "Choose an account, then confirm it.";
                })()}
              </span>
            </label>
            {existingErrors.confirm ? <p className="text-sm text-white/80">{existingErrors.confirm}</p> : null}
            <div>
              <Button type="submit" className={primaryButton} disabled={saving}>
                Add owner role
              </Button>
            </div>
          </form>
        ) : (
        <form
          className="mt-8 grid gap-5 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8"
          onSubmit={saveOwner}
        >
          <PortalField id="owner-name" label="Name" error={ownerErrors.name}>
            <Input
              id="owner-name"
              value={ownerForm.name}
              onChange={(event) => setOwnerForm({ ...ownerForm, name: event.target.value })}
              className={portalInputClass}
              aria-invalid={ownerErrors.name ? true : undefined}
              aria-describedby={ownerErrors.name ? "owner-name-error" : undefined}
            />
          </PortalField>
          <PortalField id="owner-email" label="Email" error={ownerErrors.email}>
            <Input
              id="owner-email"
              type="email"
              autoComplete="off"
              value={ownerForm.email}
              onChange={(event) => setOwnerForm({ ...ownerForm, email: event.target.value })}
              className={portalInputClass}
              aria-invalid={ownerErrors.email ? true : undefined}
              aria-describedby={ownerErrors.email ? "owner-email-error" : undefined}
            />
          </PortalField>
          <PortalField id="owner-admin" label="Admin" error={ownerErrors.storedAdmin}>
            <select
              id="owner-admin"
              value={ownerForm.storedAdmin}
              onChange={(event) =>
                setOwnerForm({ ...ownerForm, storedAdmin: event.target.value })
              }
              className={selectClass}
            >
              <option value="0">No</option>
              <option value="1">Yes</option>
            </select>
          </PortalField>
          <PortalField
            id="owner-promo-start"
            label="50% off first 30 days — start date (optional)"
            error={ownerErrors.promoStartDate}
          >
            <p className="mb-1.5 text-xs text-white/60">
              One-time 50% off management fees (10% / 7.5% / 5%) on trip days in the 30 days starting on this date,
              across all of this owner&apos;s cars. A trip that crosses the start date or day 30 is prorated by day.
              Leave blank for no promo. Set it to the day the car is ready to rent if onboarding is delayed.
            </p>
            <Input
              id="owner-promo-start"
              type="date"
              value={ownerForm.promoStartDate}
              onChange={(event) => setOwnerForm({ ...ownerForm, promoStartDate: event.target.value })}
              className={portalInputClass}
              aria-invalid={ownerErrors.promoStartDate ? true : undefined}
              aria-describedby={ownerErrors.promoStartDate ? "owner-promo-start-error" : undefined}
            />
          </PortalField>
          {ownerId && ownerForm.legacyPromoFirstMonth ? (
            <PortalField
              id="owner-promo-month"
              label="Legacy first-month promo (YYYY-MM)"
              error={ownerErrors.promoFirstMonth}
            >
              <p className="mb-1.5 text-xs text-white/60">
                This owner has the earlier calendar-month promo. It still applies while the 30-day start date above is
                blank. Clear it to remove it.
              </p>
              <Input
                id="owner-promo-month"
                placeholder="YYYY-MM (leave blank for none)"
                value={ownerForm.promoFirstMonth}
                onChange={(event) => setOwnerForm({ ...ownerForm, promoFirstMonth: event.target.value })}
                className={portalInputClass}
                aria-invalid={ownerErrors.promoFirstMonth ? true : undefined}
              />
            </PortalField>
          ) : null}
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <Button type="submit" className={primaryButton} disabled={saving}>
              {ownerId ? "Save owner" : "Add owner"}
            </Button>
            {ownerId ? (
              <Button
                type="button"
                variant="outline"
                className={secondaryButton}
                onClick={() => {
                  setOwnerId(null);
                  setOwnerForm(emptyOwner());
                  setOwnerErrors({});
                }}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
        )}
        <ul className="mt-10 grid gap-6 sm:grid-cols-2">
          {owners.filter(hasOwnerRole).map((owner) => {
            const invite = inviteLinks.invites[owner.id];
            return (
              <li key={owner.id} className="min-w-0 rounded-xl bg-navy-mid p-6 ring-1 ring-white/10">
                <h3 className="text-2xl font-bold text-white">{owner.name}</h3>
                <p className="mt-3 text-base leading-relaxed text-white/80">{owner.email}</p>
                <AccountSmsAdminFacts phone={owner.phone} smsOptIn={owner.smsOptIn} />
                <p className="mt-2 text-sm leading-relaxed text-white/70">
                  {roleLabel(owner)}
                  {owner.isAdmin && !owner.storedAdmin ? " (also set on the server)" : ""}
                </p>
                {owner.promoStartDate ? (
                  <p className="mt-2 text-sm leading-relaxed text-gold">
                    50% off first 30 days: {owner.promoStartDate} to {addDays(owner.promoStartDate, 29)}
                  </p>
                ) : owner.promoFirstMonth ? (
                  <p className="mt-2 text-sm leading-relaxed text-gold">
                    Legacy 50% first-month fee promo: {formatMonthLabel(owner.promoFirstMonth)} ({owner.promoFirstMonth})
                  </p>
                ) : null}
                <div className="mt-6 flex flex-wrap gap-x-4 gap-y-2">
                  <Button
                    type="button"
                    variant="outline"
                    className={secondaryButton}
                    onClick={() => {
                      setOwnerId(owner.id);
                      setOwnerForm({
                        name: owner.name,
                        email: owner.email,
                        storedAdmin: owner.storedAdmin ? "1" : "0",
                        promoStartDate: owner.promoStartDate ?? "",
                        promoFirstMonth: owner.promoFirstMonth ?? "",
                        legacyPromoFirstMonth: owner.promoFirstMonth ?? "",
                      });
                      setOwnerErrors({});
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className={secondaryButton}
                    disabled={inviteLinks.pendingId === owner.id}
                    onClick={() => createInvite(owner.id)}
                  >
                    {inviteLinks.pendingId === owner.id ? "Creating link" : "Create invite link"}
                  </Button>
                  <a
                    href={"/owner/?ownerId=" + owner.id}
                    data-view-as-owner={owner.id}
                    className={secondaryButton + " inline-flex h-11 items-center rounded-md px-4 font-heading text-xs tracking-[0.16em] uppercase ring-1"}
                  >
                    View as owner
                  </a>
                  <Button
                    type="button"
                    variant="outline"
                    className={secondaryButton}
                    aria-expanded={fleetOwnerId === owner.id}
                    onClick={() => setFleetOwnerId(fleetOwnerId === owner.id ? null : owner.id)}
                  >
                    {fleetOwnerId === owner.id ? "Hide fleet summary" : "Fleet summary"}
                  </Button>
                </div>
                {fleetOwnerId === owner.id ? (
                  <div className="mt-6 border-t border-white/10 pt-6">
                    <FleetSummary ownerId={owner.id} />
                  </div>
                ) : null}
                {invite ? (
                  <InviteLinkPanel url={invite.url} copied={invite.copied} onCopy={() => copyInvite(owner.id)} />
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="mt-14">
        <h2 className="text-2xl font-bold text-white">Cars</h2>
        <form
          className="mt-8 grid gap-5 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8"
          onSubmit={saveCar}
        >
          <PortalField id="car-owner" label="Owner" error={carErrors.ownerId}>
            <select
              id="car-owner"
              value={carForm.ownerId}
              onChange={(event) => setCarForm({ ...carForm, ownerId: event.target.value })}
              className={selectClass}
            >
              <option value="">Choose an owner</option>
              {owners
                .filter((owner) => hasOwnerRole(owner) || String(owner.id) === carForm.ownerId)
                .map((owner) => (
                <option key={owner.id} value={owner.id}>
                  {owner.name}
                </option>
              ))}
            </select>
          </PortalField>
          <PortalField id="car-year" label="Year" error={carErrors.year}>
            <Input
              id="car-year"
              inputMode="numeric"
              value={carForm.year}
              onChange={(event) => setCarForm({ ...carForm, year: event.target.value })}
              className={portalInputClass}
              aria-invalid={carErrors.year ? true : undefined}
              aria-describedby={carErrors.year ? "car-year-error" : undefined}
            />
          </PortalField>
          <PortalField id="car-make" label="Make" error={carErrors.make}>
            <Input
              id="car-make"
              value={carForm.make}
              onChange={(event) => setCarForm({ ...carForm, make: event.target.value })}
              className={portalInputClass}
            />
          </PortalField>
          <PortalField id="car-model" label="Model" error={carErrors.model}>
            <Input
              id="car-model"
              value={carForm.model}
              onChange={(event) => setCarForm({ ...carForm, model: event.target.value })}
              className={portalInputClass}
            />
          </PortalField>
          <PortalField id="car-color" label="Color" error={carErrors.color}>
            <Input
              id="car-color"
              value={carForm.color}
              onChange={(event) => setCarForm({ ...carForm, color: event.target.value })}
              className={portalInputClass}
            />
          </PortalField>
          <PortalField id="car-plate" label="Plate" error={carErrors.licensePlate}>
            <Input
              id="car-plate"
              autoComplete="off"
              value={carForm.licensePlate}
              onChange={(event) =>
                setCarForm({ ...carForm, licensePlate: event.target.value })
              }
              className={portalInputClass}
            />
          </PortalField>
          <PortalField id="car-vin" label="VIN" error={carErrors.vin}>
            <Input
              id="car-vin"
              autoComplete="off"
              value={carForm.vin}
              onChange={(event) => setCarForm({ ...carForm, vin: event.target.value })}
              className={portalInputClass}
              aria-invalid={carErrors.vin ? true : undefined}
              aria-describedby={carErrors.vin ? "car-vin-error" : undefined}
            />
          </PortalField>
          <CarInsuranceFields
            idPrefix="car"
            status={carForm.insuranceStatus}
            type={carForm.insuranceType}
            errors={carErrors}
            selectClassName={selectClass}
            onChange={(next) => setCarForm({ ...carForm, ...next })}
          />
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            <Button type="submit" className={primaryButton} disabled={saving}>
              {carId ? "Save car" : "Add car"}
            </Button>
            {carId ? (
              <Button
                type="button"
                variant="outline"
                className={secondaryButton}
                onClick={() => {
                  setCarId(null);
                  setCarForm(emptyCar());
                  setCarErrors({});
                }}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
        {cars.length === 0 ? (
          <p className="mt-10 text-base leading-relaxed text-white/70">No cars yet.</p>
        ) : (
          <ul className="mt-10 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {cars.map((car) => {
              const href = carAdminHref(car);
              return (
              <li
                key={car.id}
                className="min-w-0 overflow-hidden rounded-xl bg-navy-mid ring-1 ring-white/10"
              >
                <PortalCarPhoto year={car.year} make={car.make} model={car.model} size="card" photo={car.photo} />
                <div className="p-6">
                <p className="font-heading text-xs tracking-[0.28em] text-gold uppercase">
                  {car.year}
                </p>
                <h3 className="mt-2 text-2xl font-bold wrap-anywhere text-white">
                  <a href={href} className="hover:text-gold hover:underline">
                    {car.make} {car.model}
                  </a>
                </h3>
                <p className="mt-3 min-w-0 text-base leading-relaxed wrap-anywhere text-white/80">
                  {car.ownerName ?? "Owner"} · {car.color}
                </p>
                <p className="mt-2 text-sm leading-relaxed text-white/70">
                  Plate{" "}
                  <a href={href} className="text-white hover:text-gold hover:underline">
                    {car.licensePlate.trim() ? car.licensePlate : "No plate"}
                  </a>
                </p>
                <p className="mt-2 min-w-0 text-sm leading-relaxed wrap-anywhere text-white/70">
                  VIN {car.vin}
                </p>
                <p className="mt-3">
                  <CarInsuranceBadge insuranceStatus={car.insuranceStatus} insuranceType={car.insuranceType} />
                </p>
                {upcomingByCar[car.id]?.upcoming ? (
                  <p className="mt-3">
                    <span
                      className="rounded-full bg-gold/20 px-3 py-1 text-xs text-gold"
                      data-upcoming-maintenance={car.id}
                    >
                      {upcomingByCar[car.id].overdue ? "Maintenance overdue" : "Upcoming maintenance"}
                    </span>
                  </p>
                ) : null}
                <div className="mt-6 flex flex-wrap gap-x-4 gap-y-2">
                  <Button variant="outline" className={secondaryButton} asChild>
                    <a href={href}>Ledger</a>
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className={secondaryButton}
                    onClick={() => {
                      setCarId(car.id);
                      setCarForm({
                        ownerId: String(car.ownerId),
                        year: String(car.year),
                        make: car.make,
                        model: car.model,
                        color: car.color,
                        licensePlate: car.licensePlate,
                        vin: car.vin,
                        insuranceStatus: car.insuranceStatus ?? "",
                        insuranceType: car.insuranceType ?? "",
                      });
                      setCarErrors({});
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    className={secondaryButton}
                    disabled={saving}
                    onClick={() => removeCar(car.id)}
                  >
                    Delete
                  </Button>
                </div>
                </div>
              </li>
              );
            })}
          </ul>
        )}
      </section>
      <p className="mt-16 text-xs text-white/40">
        <Link href="/admin/connector/" className="hover:text-white/70 hover:underline">
          Team connector (MCP): what it can and can&apos;t do
        </Link>
        {" · "}
        <Link href="/admin/expense-approvals/" className="hover:text-white/70 hover:underline">
          Expense approvals
        </Link>
      </p>
    </PortalShell>
  );
}
