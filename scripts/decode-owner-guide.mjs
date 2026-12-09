#!/usr/bin/env node
/**
 * Decodes the owner-guide handout PDF and its demo screenshots from the base64
 * text files in assets-src/owner-guide/ into the public/ paths the /management
 * page uses. The binaries are git-ignored; the .b64 sources are committed.
 *
 * Runs from `prebuild` (so `npm run build` writes them before the static export)
 * and from `pretest` (so npm test sees them on a fresh checkout).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const OWNER_GUIDE_ASSETS = [
  { source: "assets-src/owner-guide/owner-guide.pdf.b64", output: "public/owner-guide.pdf" },
  { source: "assets-src/owner-guide/overview.png.b64", output: "public/owner-guide/shot-overview.png" },
  { source: "assets-src/owner-guide/earnings.png.b64", output: "public/owner-guide/shot-earnings.png" },
  { source: "assets-src/owner-guide/expenses.png.b64", output: "public/owner-guide/shot-expenses.png" },
  { source: "assets-src/owner-guide/utilization.png.b64", output: "public/owner-guide/shot-utilization.png" },
  { source: "assets-src/owner-guide/vehicle.png.b64", output: "public/owner-guide/shot-vehicle.png" },
];

export function decodeOwnerGuideAssets(root = ROOT) {
  for (const { source, output } of OWNER_GUIDE_ASSETS) {
    const text = readFileSync(join(root, source), "utf8");
    const bytes = Buffer.from(text.replace(/\s+/g, ""), "base64");
    const target = join(root, output);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  decodeOwnerGuideAssets();
}
