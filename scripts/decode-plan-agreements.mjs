#!/usr/bin/env node
/**
 * Writes the owner-final plan PDFs in public/plans/ from the base64 sources in
 * assets-src/plans/. The PDFs are git-ignored; the .b64 sources are committed.
 *
 * Runs from `prebuild` (so `npm run build` writes them before the static export)
 * and from `pretest` (so npm test sees them on a fresh checkout).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export const PLAN_AGREEMENT_PDFS = [
  "management-agreement.pdf",
  "exhibit-a-vehicle-schedule.pdf",
];

export function decodePlanAgreements(root = ROOT) {
  mkdirSync(join(root, "public", "plans"), { recursive: true });
  for (const name of PLAN_AGREEMENT_PDFS) {
    const source = join(root, "assets-src", "plans", name + ".b64");
    const pdf = Buffer.from(readFileSync(source, "utf8").replace(/\s+/g, ""), "base64");
    if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
      throw new Error(source + " did not decode to a PDF");
    }
    writeFileSync(join(root, "public", "plans", name), pdf);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  decodePlanAgreements();
}
