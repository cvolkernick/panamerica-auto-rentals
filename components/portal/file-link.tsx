import { receiptHref, receiptSizeLabel, receiptTypeLabel, type ReceiptRef } from "@/lib/portal/receipt-ui";

/** A receipt or invoice link. Always opens in its own tab, never inline in a ledger row. */
export function FileLink({ file, label, detail = true }: { file: ReceiptRef; label?: string; detail?: boolean }) {
  return (
    <span className="inline-flex flex-wrap items-baseline gap-x-2">
      <a
        href={receiptHref(file)}
        target="_blank"
        rel="noopener noreferrer"
        className="font-medium text-gold underline-offset-4 hover:underline"
      >
        {label ?? file.name}
        <span aria-hidden="true"> ↗</span>
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
      {detail ? (
        <span className="text-xs text-white/55">
          {receiptTypeLabel(file.type)} · {receiptSizeLabel(file.sizeBytes)} · opens in a new tab
        </span>
      ) : null}
    </span>
  );
}
