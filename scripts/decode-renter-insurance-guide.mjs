#!/usr/bin/env node
/**
 * Writes public/renter-insurance-guide.pdf (git-ignored) from the base64 source
 * assets-src/renter-insurance-guide.pdf.b64. The PDF is stored as base64 text
 * because the repo's push path only carries text. Runs as part of prebuild.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = join(ROOT, "assets-src", "renter-insurance-guide.pdf.b64");
const OUT = join(ROOT, "public", "renter-insurance-guide.pdf");

const pdf = Buffer.from(readFileSync(SOURCE, "utf8").replace(/\s+/g, ""), "base64");
if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") {
  throw new Error("assets-src/renter-insurance-guide.pdf.b64 did not decode to a PDF");
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, pdf);
