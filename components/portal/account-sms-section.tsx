"use client";

import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatPhoneDisplay, parsePhone } from "@/lib/portal/phone";
import { SMS_CONSENT_TEXT } from "@/lib/portal/sms-consent";

type SmsJson = {
  available: boolean;
  phone: string | null;
  smsOptIn: boolean;
  smsOptInAt: string | null;
  smsOptOutAt: string | null;
  consentText: string;
};

const primaryButton = "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

/**
 * Account phone and SMS opt-in. Consent starts unchecked and stays disabled until a valid
 * phone is saved. Changing the number turns consent off. Opt-out is one click.
 * Hidden before migration 0055 (the API says available: false).
 */
export function AccountSmsSection({ onSaved }: { onSaved?: () => void }) {
  const [loaded, setLoaded] = useState<"loading" | "ready" | "hidden">("loading");
  const [saved, setSaved] = useState<SmsJson | null>(null);
  const [phone, setPhone] = useState("");
  const [wantOptIn, setWantOptIn] = useState(false);
  const [error, setError] = useState("");
  const [consentError, setConsentError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<SmsJson>("/api/portal/account/sms");
      if (cancelled) return;
      if (!result.ok || !result.data || !result.data.available) {
        setLoaded("hidden");
        return;
      }
      apply(result.data);
      setLoaded("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function apply(data: SmsJson) {
    setSaved(data);
    setPhone(data.phone ? formatPhoneDisplay(data.phone) : "");
    setWantOptIn(data.smsOptIn);
  }

  if (loaded !== "ready" || !saved) return null;

  const savedPhone = saved.phone;
  const phoneDirty = (() => {
    const parsed = parsePhone(phone);
    if (!parsed.ok) return phone.trim() !== "";
    return parsed.value !== savedPhone;
  })();
  const canOptIn = Boolean(savedPhone) && !phoneDirty;
  const consentText = saved.consentText || SMS_CONSENT_TEXT;

  async function savePhone(event: FormEvent) {
    event.preventDefault();
    setNotice("");
    setConsentError("");
    const parsed = parsePhone(phone);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError("");
    setBusy(true);
    const result = await portalRequest<SmsJson>("/api/portal/account/sms", {
      method: "PUT",
      body: { phone: parsed.value },
    });
    setBusy(false);
    if (!result.ok || !result.data) {
      setError(result.error?.fields?.phone ?? "Could not save your phone number. Try again.");
      return;
    }
    apply(result.data);
    setNotice(result.data.phone ? "Phone number saved." : "Phone number removed.");
    onSaved?.();
  }

  async function saveConsent() {
    setNotice("");
    setError("");
    if (!canOptIn) {
      setConsentError("Save a valid phone number before opting in to text messages.");
      return;
    }
    setConsentError("");
    setBusy(true);
    const result = await portalRequest<SmsJson>("/api/portal/account/sms", {
      method: "PUT",
      body: { smsOptIn: wantOptIn },
    });
    setBusy(false);
    if (!result.ok || !result.data) {
      setConsentError(result.error?.fields?.smsOptIn ?? "Could not save SMS consent. Try again.");
      return;
    }
    apply(result.data);
    setNotice(result.data.smsOptIn ? "You are opted in to text messages." : "You are opted out of text messages.");
    onSaved?.();
  }

  async function optOut() {
    setNotice("");
    setConsentError("");
    setBusy(true);
    const result = await portalRequest<SmsJson>("/api/portal/account/sms/opt-out", { method: "POST", body: {} });
    setBusy(false);
    if (!result.ok || !result.data) {
      setConsentError("Could not opt out. Try again.");
      return;
    }
    apply(result.data);
    setNotice("You are opted out of text messages.");
    onSaved?.();
  }

  return (
    <section className="mt-14 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" aria-labelledby="account-sms-title" data-account-sms>
      <h2 id="account-sms-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
        Phone and text messages
      </h2>
      <p className="mt-3 max-w-2xl text-sm leading-relaxed text-white/70">
        Optional. US numbers are saved with country code +1. Text messages stay off until you opt in.
      </p>
      <form data-owner-mutation onSubmit={savePhone} className="mt-5 grid max-w-xl gap-4" noValidate>
        <PortalField id="account-phone" label="Phone number" error={error}>
          <Input
            id="account-phone"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            placeholder="(305) 555-0100"
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "account-phone-error" : undefined}
            className={portalInputClass}
          />
        </PortalField>
        <p className="text-sm text-white/65" data-account-phone-saved>
          {savedPhone ? (
            <>
              Saved: <span className="font-semibold text-white">{formatPhoneDisplay(savedPhone)}</span>
            </>
          ) : (
            "No phone number saved."
          )}
        </p>
        <div>
          <Button type="submit" className={primaryButton} disabled={busy}>
            {busy ? "Saving" : "Save phone"}
          </Button>
        </div>
      </form>

      <div className="mt-8 grid max-w-xl gap-4" data-owner-mutation>
        <label className="flex items-start gap-3 text-sm leading-relaxed text-white/80">
          <input
            id="account-sms-opt-in"
            type="checkbox"
            className="mt-1 size-6 shrink-0"
            checked={wantOptIn}
            disabled={!canOptIn || busy}
            onChange={(event) => setWantOptIn(event.target.checked)}
          />
          <span>{consentText}</span>
        </label>
        {!canOptIn ? (
          <p className="text-sm text-white/60">Save a valid phone number before you can opt in. Changing the number turns text messages off.</p>
        ) : null}
        {consentError ? (
          <p className="text-sm text-white/80" id="account-sms-opt-in-error">
            {consentError}
          </p>
        ) : null}
        <p className="text-sm text-white/65" data-account-sms-status>
          Text messages: <span className="font-semibold text-white">{saved.smsOptIn ? "opted in" : "opted out"}</span>
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" className={primaryButton} disabled={busy || !canOptIn} onClick={() => void saveConsent()}>
            {busy ? "Saving" : "Save SMS preference"}
          </Button>
          <Button type="button" variant="outline" className={secondaryButton} disabled={busy} onClick={() => void optOut()}>
            Opt out of text messages
          </Button>
        </div>
      </div>
      {notice ? (
        <p className="mt-4 text-sm text-white/80" role="status">
          {notice}
        </p>
      ) : null}
    </section>
  );
}

/** Read-only phone and SMS status for admin lists. */
export function AccountSmsAdminFacts({
  phone,
  smsOptIn,
}: {
  phone?: string | null;
  smsOptIn?: boolean;
}) {
  return (
    <p className="mt-2 text-sm leading-relaxed text-white/70" data-admin-sms>
      Phone: {phone ? formatPhoneDisplay(phone) : "none"}
      {" · "}
      SMS: {smsOptIn ? "opted in" : "opted out"}
    </p>
  );
}
