#!/usr/bin/env node
/**
 * Writes fleet photos to public/fleet/ from the base64 sources in
 * assets-src/fleet/. These photos are stored as base64 text because the repo's
 * push path only carries text. Runs as part of predev, prebuild and pretest.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "assets-src", "fleet");

for (const name of readdirSync(DIR).filter((n) => n.endsWith(".jpg.b64")).sort()) {
  const jpg = Buffer.from(readFileSync(join(DIR, name), "utf8").replace(/\s+/g, ""), "base64");
  if (jpg.length < 4 || jpg[0] !== 0xff || jpg[1] !== 0xd8 || jpg[jpg.length - 2] !== 0xff || jpg[jpg.length - 1] !== 0xd9) {
    throw new Error("assets-src/fleet/" + name + " did not decode to a JPEG");
  }
  const out = join(ROOT, "public", "fleet", name.slice(0, -4));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, jpg);
}
