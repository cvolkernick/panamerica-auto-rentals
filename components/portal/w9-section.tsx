"use client";

import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import { portalRequest, type PortalResult } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  US_STATES,
  W9_CLASSIFICATIONS,
  W9_CLASSIFICATION_LABELS,
  W9_LLC_TAX_CODES,
  type W9Classification,
  type W9SelfJson,
  type W9TinType,
} from "@/lib/portal/w9";

const primaryButton =
  "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";
const selectClass = `${portalInputClass} w-full min-w-0 rounded-lg border border-input bg-navy px-2.5`;
const card = "rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8";

type FormState = {
  legalName: string;
  businessName: string;
  classification: W9Classification | "";
  llcTaxCode: string;
  otherClassification: string;
  address1: string;
  address2: string;
  city: string;
  state: string;
  zip: string;
  tinType: W9TinType;
  tin: string;
  signatureName: string;
  certify: boolean;
};

const EMPTY: FormState = {
  legalName: "",
  businessName: "",
  classification: "",
  llcTaxCode: "",
  otherClassification: "",
  address1: "",
  address2: "",
  city: "",
  state: "",
  zip: "",
  tinType: "ssn",
  tin: "",
  signatureName: "",
  certify: false,
};

/** Prefill from the saved W-9. The tax ID is never sent to the browser, so it is typed again. */
function fromSaved(w9: W9SelfJson): FormState {
  return {
    legalName: w9.legalName,
    businessName: w9.businessName ?? "",
    classification: w9.classification,
    llcTaxCode: w9.llcTaxCode ?? "",
    otherClassification: w9.otherClassification ?? "",
    address1: w9.address1,
    address2: w9.address2 ?? "",
    city: w9.city,
    state: w9.state,
    zip: w9.zip,
    tinType: w9.tinType,
    tin: "",
    signatureName: "",
    certify: false,
  };
}

function errorText(result: PortalResult<unknown>): string {
  if (result.network) return "Could not reach the portal. Check your connection and try again.";
  if (result.error?.error === "w9_unconfigured" || result.error?.reason === "migration_pending") {
    return "W-9 storage is not turned on yet. Nothing was saved. Contact Panamerica.";
  }
  if (result.error?.reason === "csrf") return "Your session expired. Refresh the page and try again.";
  if (result.error?.error === "validation") return "Fix the fields marked below.";
  return "Could not save your W-9. Nothing was changed. Try again.";
}

function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "America/New_York" });
}

export function classificationLabel(w9: Pick<W9SelfJson, "classification" | "llcTaxCode" | "otherClassification">): string {
  if (w9.classification === "llc") return `LLC, taxed as ${w9.llcTaxCode ?? "?"}`;
  if (w9.classification === "other") return `Other: ${w9.otherClassification ?? ""}`;
  return W9_CLASSIFICATION_LABELS[w9.classification];
}

export function W9Facts({ w9, tin }: { w9: W9SelfJson; tin: ReactNode }) {
  const rows: [string, ReactNode][] = [
    ["Name", w9.legalName],
    ["Business name", w9.businessName ?? "Same as name"],
    ["Federal tax classification", classificationLabel(w9)],
    ["Address", [w9.address1, w9.address2].filter(Boolean).join(", ")],
    ["City, state, ZIP", `${w9.city}, ${w9.state} ${w9.zip}`],
    [w9.tinType === "ssn" ? "SSN" : "EIN", tin],
    ["Signed", `${w9.signatureName} on ${when(w9.certifiedAt)}`],
    ["First submitted", when(w9.submittedAt)],
    ["Last updated", when(w9.updatedAt)],
  ];
  return (
    <dl className="mt-4 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-[max-content_1fr]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="font-heading text-xs tracking-[0.14em] text-white/55 uppercase">{label}</dt>
          <dd className="text-white/90 break-words tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * The signed-in account's own W-9 (owners and managers). Phase 1: submit, view (tax ID masked to
 * the last 4), and replace. No PDF, no 1099s, and nothing else in the portal is locked by it.
 */
export function W9Section() {
  const [loaded, setLoaded] = useState<"loading" | "ready" | "error" | "unconfigured">("loading");
  const [saved, setSaved] = useState<W9SelfJson | null>(null);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<{ w9: W9SelfJson | null }>("/api/portal/w9");
      if (cancelled) return;
      if (result.status === 503 || result.error?.reason === "migration_pending") return setLoaded("unconfigured");
      if (!result.ok || !result.data) return setLoaded("error");
      setSaved(result.data.w9);
      setEditing(result.data.w9 === null);
      setLoaded("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (loaded === "loading") return;
    if (window.location.hash !== "#w9") return;
    document.getElementById("w9")?.scrollIntoView({ block: "start" });
  }, [loaded]);

  function set<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
    setNotice("");
    const result = await portalRequest<{ w9: W9SelfJson }>("/api/portal/w9", {
      method: "PUT",
      body: {
        ...form,
        llcTaxCode: form.classification === "llc" ? form.llcTaxCode : null,
        otherClassification: form.classification === "other" ? form.otherClassification : null,
      },
    });
    setSaving(false);
    if (!result.ok || !result.data) {
      setFields(result.error?.fields ?? {});
      setMessage(errorText(result));
      return;
    }
    setFields({});
    setForm(EMPTY);
    setSaved(result.data.w9);
    setEditing(false);
    setNotice("W-9 saved. Your tax ID is stored encrypted.");
  }

  const field = (id: keyof FormState) => `w9-${id}`;
  const err = (id: keyof FormState) => fields[id];

  return (
    <section id="w9" className={`mt-14 ${card}`} aria-labelledby="w9-title">
      <h2 id="w9-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
        W-9 tax information
      </h2>
      <p className="mt-3 max-w-2xl text-sm leading-relaxed text-white/70">
        Panamerica needs a W-9 from each owner and fleet manager to issue your 1099. Your SSN or
        EIN is stored encrypted, and only Panamerica admins can see it in full.
      </p>

      {loaded === "loading" ? <p className="mt-4 text-sm text-white/60">Loading your W-9.</p> : null}
      {loaded === "error" ? (
        <p className="mt-4 text-sm text-white/80">Could not load your W-9. Refresh and try again.</p>
      ) : null}
      {loaded === "unconfigured" ? (
        <p className="mt-4 text-sm text-white/80">W-9 submission is not turned on yet. Check back soon.</p>
      ) : null}

      {loaded === "ready" && saved && !editing ? (
        <div className="mt-6">
          <p className="font-heading text-xs tracking-[0.16em] text-white uppercase">On file</p>
          <W9Facts w9={saved} tin={saved.tinMasked} />
          <div className="mt-6">
            <Button
              type="button"
              variant="outline"
              className={secondaryButton}
              onClick={() => {
                setForm(fromSaved(saved));
                setFields({});
                setMessage("");
                setNotice("");
                setEditing(true);
              }}
            >
              Update W-9
            </Button>
          </div>
        </div>
      ) : null}

      {loaded === "ready" && editing ? (
        <form data-owner-mutation className="mt-6 grid max-w-2xl gap-5" onSubmit={onSubmit} noValidate>
          <PortalField id={field("legalName")} label="Name (as shown on your income tax return)" error={err("legalName")}>
            <Input id={field("legalName")} autoComplete="name" value={form.legalName} onChange={(e) => set("legalName", e.target.value)} className={portalInputClass} />
          </PortalField>
          <PortalField id={field("businessName")} label="Business name, if different (optional)" error={err("businessName")}>
            <Input id={field("businessName")} autoComplete="organization" value={form.businessName} onChange={(e) => set("businessName", e.target.value)} className={portalInputClass} />
          </PortalField>
          <PortalField id={field("classification")} label="Federal tax classification" error={err("classification")}>
            <select id={field("classification")} className={selectClass} value={form.classification} onChange={(e) => set("classification", e.target.value as W9Classification | "")}>
              <option value="">Choose one</option>
              {W9_CLASSIFICATIONS.map((value) => (
                <option key={value} value={value}>
                  {W9_CLASSIFICATION_LABELS[value]}
                </option>
              ))}
            </select>
          </PortalField>
          {form.classification === "llc" ? (
            <PortalField id={field("llcTaxCode")} label="LLC tax classification" error={err("llcTaxCode")}>
              <select id={field("llcTaxCode")} className={selectClass} value={form.llcTaxCode} onChange={(e) => set("llcTaxCode", e.target.value)}>
                <option value="">Choose one</option>
                {W9_LLC_TAX_CODES.map((code) => (
                  <option key={code} value={code}>
                    {code === "C" ? "C: C corporation" : code === "S" ? "S: S corporation" : "P: Partnership"}
                  </option>
                ))}
              </select>
            </PortalField>
          ) : null}
          {form.classification === "other" ? (
            <PortalField id={field("otherClassification")} label="Other classification" error={err("otherClassification")}>
              <Input id={field("otherClassification")} value={form.otherClassification} onChange={(e) => set("otherClassification", e.target.value)} className={portalInputClass} />
            </PortalField>
          ) : null}
          <PortalField id={field("address1")} label="Address (number, street, and apt. or suite)" error={err("address1")}>
            <Input id={field("address1")} autoComplete="address-line1" value={form.address1} onChange={(e) => set("address1", e.target.value)} className={portalInputClass} />
          </PortalField>
          <PortalField id={field("address2")} label="Address line 2 (optional)" error={err("address2")}>
            <Input id={field("address2")} autoComplete="address-line2" value={form.address2} onChange={(e) => set("address2", e.target.value)} className={portalInputClass} />
          </PortalField>
          <div className="grid gap-5 sm:grid-cols-[2fr_1fr_1fr]">
            <PortalField id={field("city")} label="City" error={err("city")}>
              <Input id={field("city")} autoComplete="address-level2" value={form.city} onChange={(e) => set("city", e.target.value)} className={portalInputClass} />
            </PortalField>
            <PortalField id={field("state")} label="State" error={err("state")}>
              <select id={field("state")} autoComplete="address-level1" className={selectClass} value={form.state} onChange={(e) => set("state", e.target.value)}>
                <option value="">State</option>
                {US_STATES.map((code) => (
                  <option key={code} value={code}>
                    {code}
                  </option>
                ))}
              </select>
            </PortalField>
            <PortalField id={field("zip")} label="ZIP" error={err("zip")}>
              <Input id={field("zip")} inputMode="numeric" autoComplete="postal-code" value={form.zip} onChange={(e) => set("zip", e.target.value)} className={portalInputClass} />
            </PortalField>
          </div>
          <fieldset className="grid gap-3">
            <legend className="font-heading text-sm tracking-[0.12em] text-white/80 uppercase">Taxpayer identification number</legend>
            <div className="flex flex-wrap gap-6 text-sm text-white/85">
              {(["ssn", "ein"] as const).map((type) => (
                <label key={type} className="flex items-center gap-2">
                  <input type="radio" name="w9-tin-type" value={type} checked={form.tinType === type} onChange={() => set("tinType", type)} />
                  {type === "ssn" ? "Social Security number (SSN)" : "Employer identification number (EIN)"}
                </label>
              ))}
            </div>
            {err("tinType") ? <p className="text-sm text-white/80">{err("tinType")}</p> : null}
          </fieldset>
          <PortalField id={field("tin")} label={form.tinType === "ssn" ? "SSN" : "EIN"} error={err("tin")}>
            <Input
              id={field("tin")}
              type="password"
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
              placeholder={form.tinType === "ssn" ? "123-45-6789" : "12-3456789"}
              value={form.tin}
              onChange={(e) => set("tin", e.target.value)}
              className={`${portalInputClass} max-w-xs`}
            />
          </PortalField>
          {saved ? (
            <p className="-mt-3 text-sm text-white/60">Type the full tax ID again to replace your W-9. On file now: {saved.tinMasked}.</p>
          ) : null}
          <div className="grid gap-3 rounded-lg bg-white/5 p-4 text-sm leading-relaxed text-white/75">
            <p>
              Under penalties of perjury, I certify that: (1) the number shown on this form is my correct taxpayer
              identification number; (2) I am not subject to backup withholding because I am exempt, I have not been
              notified by the IRS that I am subject to backup withholding as a result of a failure to report all
              interest or dividends, or the IRS has notified me that I am no longer subject to backup withholding;
              (3) I am a U.S. citizen or other U.S. person; and (4) any FATCA code entered on this form is correct.
            </p>
            <label className="flex items-start gap-3 text-white/90">
              <input type="checkbox" checked={form.certify} onChange={(e) => set("certify", e.target.checked)} />
              I certify the statements above.
            </label>
            {err("certify") ? <p className="text-white/80">{err("certify")}</p> : null}
          </div>
          <PortalField id={field("signatureName")} label="Signature (type your full name)" error={err("signatureName")}>
            <Input id={field("signatureName")} autoComplete="name" value={form.signatureName} onChange={(e) => set("signatureName", e.target.value)} className={portalInputClass} />
          </PortalField>
          {message ? (
            <p className="text-sm text-white/90" role="alert">
              {message}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" className={primaryButton} disabled={saving}>
              {saving ? "Saving" : saved ? "Replace W-9" : "Submit W-9"}
            </Button>
            {saved ? (
              <Button
                type="button"
                variant="outline"
                className={secondaryButton}
                disabled={saving}
                onClick={() => {
                  setForm(EMPTY);
                  setFields({});
                  setMessage("");
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}

      {notice ? (
        <p className="mt-4 text-sm text-white/70" role="status">
          {notice}
        </p>
      ) : null}
    </section>
  );
}
