/**
 * Plan, verify and (only when told to) copy receipt objects from R2 to Google Drive (FE-46).
 * Pure logic with injected source and target, so it is tested with fakes and has no secrets.
 * The command line wrapper is scripts/receipts-copy-to-drive.ts. Runbook:
 * docs/receipts-storage-migration.md.
 *
 * Source of truth for "what should exist" is the D1 table expense_files (key, size, sha256, type).
 * The same neutral key names the object in R2 and the file in Drive, so no schema change is needed.
 */

export type InventoryRow = { key: string; sizeBytes: number; sha256: string; contentType: string };
export type SourceObject = { key: string; size: number };
export type TargetObject = { key: string; size: number; sha256?: string };

export interface CopySource {
  list(): Promise<SourceObject[]>;
  read(key: string): Promise<Uint8Array>;
}
export interface CopyTarget {
  list(): Promise<TargetObject[]>;
  write(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
}

export type Problem =
  | { kind: "missing_in_source"; key: string }
  | { kind: "orphan_in_source"; key: string }
  | { kind: "source_size_mismatch"; key: string; expected: number; actual: number }
  | { kind: "source_sha256_mismatch"; key: string; expected: string; actual: string }
  | { kind: "target_mismatch"; key: string; detail: string }
  | { kind: "target_orphan"; key: string };

export type CopyReport = {
  mode: "dry-run" | "execute";
  counts: { inventory: number; source: number; target: number | null; toCopy: number; copied: number; alreadyThere: number };
  bytes: { toCopy: number };
  toCopy: string[];
  problems: Problem[];
  /** Target files that carry no checksum, so only their size could be checked. */
  targetUnverified: string[];
  hashed: { source: number; skipped: boolean };
  /** True only when counts match, nothing is wrong, and (if hashing ran) every sha256 matched. */
  ok: boolean;
};

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as BufferSource);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Keys under _meta/ belong to the usage check, not to receipts. */
const isReceiptKey = (key: string) => key.startsWith("receipts/");

export type CopyOptions = {
  /** Default false: only list, plan and verify. Writes to the target happen only when true. */
  execute?: boolean;
  /** Default true: download each source object and check its sha256 against the inventory. */
  hash?: boolean;
  /** null means the target is not reachable or not configured: the plan assumes it is empty. */
  target: CopyTarget | null;
};

export async function runCopy(inventory: InventoryRow[], source: CopySource, options: CopyOptions): Promise<CopyReport> {
  const execute = options.execute === true;
  const hash = options.hash !== false;
  if (execute && !options.target) throw new Error("execute needs a configured target");

  const invByKey = new Map(inventory.map((row) => [row.key, row]));
  const srcList = (await source.list()).filter((o) => isReceiptKey(o.key));
  const srcByKey = new Map(srcList.map((o) => [o.key, o]));
  const tgtList = options.target ? (await options.target.list()).filter((o) => isReceiptKey(o.key)) : null;
  const tgtByKey = new Map((tgtList ?? []).map((o) => [o.key, o]));

  const problems: Problem[] = [];
  const targetUnverified: string[] = [];

  for (const row of inventory) {
    const src = srcByKey.get(row.key);
    if (!src) {
      problems.push({ kind: "missing_in_source", key: row.key });
      continue;
    }
    if (src.size !== row.sizeBytes) {
      problems.push({ kind: "source_size_mismatch", key: row.key, expected: row.sizeBytes, actual: src.size });
    }
    const tgt = tgtByKey.get(row.key);
    if (tgt) {
      if (tgt.size !== row.sizeBytes) {
        problems.push({ kind: "target_mismatch", key: row.key, detail: `size ${tgt.size}, expected ${row.sizeBytes}` });
      } else if (tgt.sha256 === undefined) {
        targetUnverified.push(row.key);
      } else if (tgt.sha256 !== row.sha256) {
        problems.push({ kind: "target_mismatch", key: row.key, detail: "sha256 differs from the inventory" });
      }
    }
  }
  for (const src of srcList) if (!invByKey.has(src.key)) problems.push({ kind: "orphan_in_source", key: src.key });
  for (const tgt of tgtList ?? []) if (!invByKey.has(tgt.key)) problems.push({ kind: "target_orphan", key: tgt.key });

  // Copy only what is in the inventory, present in the source, and not already in the target.
  const toCopyRows = inventory.filter((row) => srcByKey.has(row.key) && !tgtByKey.has(row.key));

  let hashedCount = 0;
  if (hash) {
    for (const row of inventory) {
      if (!srcByKey.has(row.key)) continue;
      const actual = await sha256Hex(await source.read(row.key));
      hashedCount += 1;
      if (actual !== row.sha256) {
        problems.push({ kind: "source_sha256_mismatch", key: row.key, expected: row.sha256, actual });
      }
    }
  }

  let copied = 0;
  if (execute && options.target) {
    const badSource = new Set(
      problems.filter((p) => p.kind === "source_size_mismatch" || p.kind === "source_sha256_mismatch").map((p) => (p as { key: string }).key)
    );
    for (const row of toCopyRows) {
      if (badSource.has(row.key)) continue; // never copy something that does not match its record
      const bytes = await source.read(row.key);
      if ((await sha256Hex(bytes)) !== row.sha256) {
        problems.push({ kind: "source_sha256_mismatch", key: row.key, expected: row.sha256, actual: "changed while copying" });
        continue;
      }
      await options.target.write(row.key, bytes, row.contentType);
      copied += 1;
    }
    // Verify what is now in the target: counts and checksums against the inventory.
    const after = (await options.target.list()).filter((o) => isReceiptKey(o.key));
    const afterByKey = new Map(after.map((o) => [o.key, o]));
    for (const row of inventory) {
      if (!srcByKey.has(row.key)) continue;
      const got = afterByKey.get(row.key);
      if (!got) problems.push({ kind: "target_mismatch", key: row.key, detail: "not in the target after copy" });
      else if (got.size !== row.sizeBytes) problems.push({ kind: "target_mismatch", key: row.key, detail: `size ${got.size} after copy, expected ${row.sizeBytes}` });
      else if (got.sha256 !== undefined && got.sha256 !== row.sha256) problems.push({ kind: "target_mismatch", key: row.key, detail: "sha256 differs after copy" });
    }
  }

  return {
    mode: execute ? "execute" : "dry-run",
    counts: {
      inventory: inventory.length,
      source: srcList.length,
      target: tgtList ? tgtList.length : null,
      toCopy: toCopyRows.length,
      copied,
      alreadyThere: inventory.filter((row) => tgtByKey.has(row.key)).length,
    },
    bytes: { toCopy: toCopyRows.reduce((sum, row) => sum + row.sizeBytes, 0) },
    toCopy: toCopyRows.map((row) => row.key),
    problems,
    targetUnverified,
    hashed: { source: hashedCount, skipped: !hash },
    ok: problems.length === 0 && inventory.length === srcList.length,
  };
}

export function formatReport(report: CopyReport): string {
  const lines: string[] = [];
  const c = report.counts;
  lines.push(`Receipts R2 -> Drive: ${report.mode.toUpperCase()}${report.mode === "dry-run" ? " (no writes made)" : ""}`);
  lines.push(`  inventory (D1 expense_files): ${c.inventory}`);
  lines.push(`  source objects (R2):          ${c.source}`);
  lines.push(`  target files (Drive):         ${c.target === null ? "not configured, assuming none" : c.target}`);
  lines.push(`  already in Drive:             ${c.alreadyThere}`);
  lines.push(`  to copy:                      ${c.toCopy} (${report.bytes.toCopy} bytes)`);
  if (report.mode === "execute") lines.push(`  copied:                       ${c.copied}`);
  lines.push(
    report.hashed.skipped
      ? "  sha256 of source bytes:       skipped (--no-hash)"
      : `  sha256 of source bytes:       ${report.hashed.source} checked against the inventory`
  );
  if (report.targetUnverified.length) lines.push(`  Drive files without a checksum (size only): ${report.targetUnverified.length}`);
  if (report.problems.length) {
    lines.push(`PROBLEMS (${report.problems.length}):`);
    for (const p of report.problems.slice(0, 50)) {
      lines.push(`  - ${p.kind} ${p.key}${"detail" in p ? ` (${p.detail})` : ""}`);
    }
    if (report.problems.length > 50) lines.push(`  ... and ${report.problems.length - 50} more`);
  }
  lines.push(report.ok ? "RESULT: counts match and nothing is wrong." : "RESULT: not clean. Do not flip reads until this is.");
  return lines.join("\n");
}

/** Reads rows from `wrangler d1 execute ... --json` output, or a plain array of rows. */
export function parseInventory(raw: unknown): InventoryRow[] {
  let rows: unknown = raw;
  if (Array.isArray(raw) && raw.length > 0 && raw.every((item) => item && typeof item === "object" && "results" in (item as object))) {
    rows = raw.flatMap((item) => (item as { results: unknown[] }).results);
  }
  if (!Array.isArray(rows)) throw new Error("inventory must be a list of rows or wrangler --json output");
  return rows.map((row, i) => {
    const r = row as Record<string, unknown>;
    const key = r.r2_key ?? r.key;
    const size = r.size_bytes ?? r.sizeBytes;
    const sha = r.sha256;
    const type = r.content_type ?? r.contentType;
    if (typeof key !== "string" || typeof size !== "number" || typeof sha !== "string" || sha.length !== 64 || typeof type !== "string") {
      throw new Error(`inventory row ${i} needs r2_key, size_bytes, sha256 and content_type`);
    }
    return { key, sizeBytes: size, sha256: sha, contentType: type };
  });
}
