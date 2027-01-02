/** Client-safe W-9 gate copy and constants. No storage or statement imports. */

export const W9_THRESHOLD_CENTS = 60_000;
export const W9_HEADS_UP_CENTS = 50_000;
export const W9_GATE_PATH = "/api/portal/w9-gate";
export const W9_OVERRIDE_REASON_MIN = 8;
export const W9_OVERRIDE_REASON_MAX = 500;

export const W9_BANNER_REQUIRED =
  "We need your W-9 before we can send more payouts. It's required for your 1099.";
export const W9_BANNER_HEADS_UP =
  "Your payouts this year are approaching $600. A W-9 will be required for your 1099 before more payouts can be sent.";

export type W9BannerKind = "none" | "heads_up" | "required";
