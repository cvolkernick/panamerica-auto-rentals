/** Small display helpers for receipt links. Safe for the browser bundle. */
export type ReceiptRef = { id: number; name: string; type: string; sizeBytes: number };

export const RECEIPT_ACCEPT = "application/pdf,image/jpeg,image/png,image/heic,.heic,.pdf,.jpg,.jpeg,.png";
export const RECEIPT_MAX_BYTES = 10 * 1024 * 1024;

export function receiptTypeLabel(type: string): string {
  if (type === "application/pdf") return "PDF";
  if (type === "image/jpeg") return "JPG";
  if (type === "image/png") return "PNG";
  if (type === "image/heic") return "HEIC";
  return "File";
}

export function receiptSizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function receiptHref(file: { id: number }): string {
  return `/api/portal/files/${file.id}`;
}
