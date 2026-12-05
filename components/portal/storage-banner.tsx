import { storageBannerText, type StorageStatusJson } from "@/lib/portal/receipts-usage";

/**
 * Admin-only notice that receipt storage is getting full (FE-46). Shown on the admin page only,
 * from 7 GB up. Nothing renders below 7 GB or before the daily check has run.
 */
export function ReceiptStorageBanner({ status }: { status: StorageStatusJson | null }) {
  const text = storageBannerText(status);
  if (!status || !text) return null;
  const urgent = status.level === "migrate";
  return (
    <div
      role="status"
      data-receipt-storage-banner={status.level}
      className={`mt-8 rounded-xl border-l-4 bg-navy-mid p-4 text-sm leading-relaxed text-white/85 ring-1 ring-white/10 ${
        urgent ? "border-red" : "border-gold"
      }`}
    >
      <p className="font-heading text-xs tracking-[0.2em] text-gold uppercase">
        {urgent ? "Receipt storage: move now" : "Receipt storage: getting full"}
      </p>
      <p className="mt-1">{text}</p>
    </div>
  );
}
