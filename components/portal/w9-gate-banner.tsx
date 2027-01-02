"use client";

import { useEffect, useState } from "react";

import { portalRequest } from "@/components/portal/api";
import { W9_BANNER_HEADS_UP, W9_BANNER_REQUIRED, W9_GATE_PATH, type W9BannerKind } from "@/lib/portal/w9-gate-copy";

export type W9GateBannerStatus = {
  banner: W9BannerKind;
  submitPath: string;
  ytdPayoutsCents: number;
  year: number;
};

const HEADS_UP_KEY = "panamerica-w9-heads-up-dismissed";

/** Presentational banner. The required notice has no close control. */
export function W9GateBannerView({
  status,
  headsUpDismissed = false,
  onDismissHeadsUp,
}: {
  status: W9GateBannerStatus;
  headsUpDismissed?: boolean;
  onDismissHeadsUp?: () => void;
}) {
  if (status.banner === "none") return null;
  if (status.banner === "heads_up" && headsUpDismissed) return null;

  const required = status.banner === "required";
  return (
    <div
      role="status"
      data-w9-gate-banner={status.banner}
      className={
        required
          ? "mb-6 rounded-xl border border-gold/50 bg-gold/10 px-4 py-4 text-sm text-white"
          : "mb-6 rounded-xl border border-white/15 bg-white/5 px-4 py-4 text-sm text-white"
      }
    >
      <p className="leading-relaxed">{required ? W9_BANNER_REQUIRED : W9_BANNER_HEADS_UP}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <a
          href={status.submitPath}
          className="inline-flex h-10 items-center rounded-md bg-red px-4 font-heading text-xs tracking-[0.16em] text-white uppercase hover:bg-red/90"
        >
          Submit W-9
        </a>
        {required ? null : (
          <button
            type="button"
            className="text-xs text-white/70 underline hover:text-white"
            onClick={onDismissHeadsUp}
          >
            Dismiss
          </button>
        )}
      </div>
    </div>
  );
}

/** Loads the signed-in account's W-9 gate and shows the banner on every portal page. */
export function W9GateBanner({ submitPath }: { submitPath: string }) {
  const [status, setStatus] = useState<W9GateBannerStatus | null>(null);
  const [headsUpDismissed, setHeadsUpDismissed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const result = await portalRequest<W9GateBannerStatus>(W9_GATE_PATH);
      if (cancelled) return;
      if (!result.ok || !result.data) return;
      setStatus({ ...result.data, submitPath: result.data.submitPath || submitPath });
      try {
        setHeadsUpDismissed(sessionStorage.getItem(HEADS_UP_KEY) === String(result.data.year));
      } catch {
        setHeadsUpDismissed(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [submitPath]);

  if (!status) return null;
  return (
    <W9GateBannerView
      status={status}
      headsUpDismissed={headsUpDismissed}
      onDismissHeadsUp={() => {
        try {
          sessionStorage.setItem(HEADS_UP_KEY, String(status.year));
        } catch {
          /* ignore */
        }
        setHeadsUpDismissed(true);
      }}
    />
  );
}
