"use client";

import { PortalField, portalInputClass } from "@/components/portal/ui";

/** Admin-only override when a W-9 was received offline. Hidden unless the payee needs a W-9. */
export function W9PayoutOverrideFields({
  show,
  checked,
  reason,
  error,
  onChecked,
  onReason,
}: {
  show: boolean;
  checked: boolean;
  reason: string;
  error?: string;
  onChecked: (value: boolean) => void;
  onReason: (value: string) => void;
}) {
  if (!show) return null;
  return (
    <div className="sm:col-span-3 rounded-lg border border-gold/40 bg-gold/10 p-4" data-w9-needed>
      <p className="font-heading text-xs tracking-[0.16em] text-gold uppercase">W-9 needed</p>
      <p className="mt-2 text-sm text-white/80">
        This payee is at or over $600 in payouts this year and has no W-9 on file. Recording another payout is
        blocked unless you confirm a W-9 was received offline.
      </p>
      <label className="mt-3 flex items-start gap-2 text-sm text-white">
        <input
          type="checkbox"
          className="mt-1"
          checked={checked}
          onChange={(event) => onChecked(event.target.checked)}
          data-w9-override
        />
        <span>Override: a W-9 was received offline</span>
      </label>
      {checked ? (
        <div className="mt-3">
          <PortalField id="w9-override-reason" label="Override reason" error={error}>
            <input
              id="w9-override-reason"
              className={`${portalInputClass} w-full`}
              value={reason}
              maxLength={500}
              onChange={(event) => onReason(event.target.value)}
              required
            />
          </PortalField>
        </div>
      ) : null}
    </div>
  );
}
