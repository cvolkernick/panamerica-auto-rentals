"use client";

import { useEffect, useState, type FormEvent } from "react";

import { portalRequest } from "@/components/portal/api";
import { PortalField, portalInputClass } from "@/components/portal/ui";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DISPLAY_NAME_MAX, validateDisplayName } from "@/lib/portal/public-name";

type NameJson = {
  available: boolean;
  name: string | null;
  defaultName: string | null;
  effectiveName: string | null;
  blocked: boolean;
};

const primaryButton = "h-11 bg-red px-6 font-heading tracking-[0.18em] text-white uppercase hover:bg-red/90";
const secondaryButton =
  "h-11 border-white/25 bg-transparent px-5 font-heading tracking-[0.16em] text-white uppercase hover:bg-white/10 hover:text-white";

/**
 * Account page: the owner's public display name (Chris 2026-12-07 3:27 AM ET). The exact string saved here is what
 * shows on their Marketplace cards. Self-service, no approval step. Left blank, the name shown is first name plus last
 * initial ("Mike V."), never the full legal name. The browser runs the same validator as the server.
 * Hidden before migration 0026 (the API says available: false).
 */
export function PublicNameSection() {
  const [loaded, setLoaded] = useState<"loading" | "ready" | "hidden">("loading");
  const [saved, setSaved] = useState<NameJson | null>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<NameJson>("/api/portal/account/public-name");
      if (cancelled) return;
      if (!result.ok || !result.data || !result.data.available) {
        setLoaded("hidden");
        return;
      }
      setSaved(result.data);
      setValue(result.data.name ?? "");
      setLoaded("ready");
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  if (loaded !== "ready" || !saved) return null;

  async function save(next: string | null) {
    setNotice("");
    if (next !== null) {
      const checked = validateDisplayName(next);
      if (!checked.ok) {
        setError(checked.error);
        return;
      }
    }
    setError("");
    setBusy(true);
    const result = await portalRequest<NameJson>("/api/portal/account/public-name", { method: "PUT", body: { name: next } });
    setBusy(false);
    if (!result.ok || !result.data) {
      setError(result.error?.fields?.name ?? "Could not save your public name. Try again.");
      return;
    }
    setSaved(result.data);
    setValue(result.data.name ?? "");
    setNotice(result.data.name ? "Saved. This is the name shown on your listings." : "Saved. Your listings use the default name.");
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void save(value.trim() === "" ? null : value);
  }

  const shownNow = saved.effectiveName;
  return (
    <section className="mt-14 rounded-xl bg-navy-mid p-5 ring-1 ring-white/10 sm:p-8" aria-labelledby="public-name-title" data-public-name>
      <h2 id="public-name-title" className="font-heading text-sm tracking-[0.16em] text-gold uppercase">
        Public name
      </h2>
      <p className="mt-3 max-w-2xl text-sm leading-relaxed text-white/70">
        The name shown to the public on your Marketplace listings, exactly as you type it. Leave it blank to use{" "}
        {saved.defaultName ? <strong className="font-semibold text-white">{saved.defaultName}</strong> : "the default"}, your first name and
        last initial. Do not put an email, phone number or web address in it.
      </p>
      <form onSubmit={onSubmit} className="mt-5 grid max-w-xl gap-4" noValidate>
        <PortalField id="public-name" label="Public display name" error={error}>
          <Input
            id="public-name"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            maxLength={DISPLAY_NAME_MAX + 20}
            autoComplete="off"
            placeholder={saved.defaultName ?? "Your public name"}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "public-name-error" : undefined}
            className={portalInputClass}
          />
        </PortalField>
        <p className="text-sm text-white/65" data-public-name-shown>
          {shownNow ? (
            <>
              Shown now: <span className="font-semibold text-white">{shownNow}</span>
              {saved.name ? "" : " (default)"}
            </>
          ) : (
            "Nothing can be shown for this account yet. Enter a public name."
          )}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" className={primaryButton} disabled={busy}>
            {busy ? "Saving" : "Save name"}
          </Button>
          {saved.name ? (
            <Button type="button" variant="outline" className={secondaryButton} disabled={busy} onClick={() => void save(null)}>
              Use default
            </Button>
          ) : null}
        </div>
        {notice ? (
          <p className="text-sm text-white/80" role="status">
            {notice}
          </p>
        ) : null}
      </form>
    </section>
  );
}
