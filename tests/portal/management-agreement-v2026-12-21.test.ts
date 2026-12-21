import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

import { parseAgreementMarkdown } from "../../components/agreement-document";

function pdfText(path: string): string {
  // Drop list bullet markers, which pdftotext can place mid-sentence where a bullet wraps.
  const raw = execFileSync("pdftotext", ["-layout", path, "-"], { encoding: "utf8" });
  // Re-join words the PDF hyphenates across a line break ("Company-\narranged" -> "Company-arranged",
  // "good-\nfaith" -> "good-faith"); the source text uses the hyphen in both cases.
  return raw
    .replace(/(\w)-\n\s*(\w)/g, "$1-$2")
    .replace(/(^|\s)-\s+/g, "$1")
    .replace(/\s+/g, " ");
}

const pdfTextAvailable = spawnSync("pdftotext", ["-v"]).error === undefined;

const agreementMd = readFileSync("content/agreements/management-agreement.md", "utf8");
const exhibitMd = readFileSync("content/agreements/exhibit-a-vehicle-schedule.md", "utf8");

const GPS_SECTION_4 =
  "Hardwired GPS tracker and kill-switch costs (full pass-through: hardware, installation, monthly telematics/GPS service fees, and removal upon termination if requested, billed as an owner expense on Owner's statement; Section 10)";
const GPS_SECTION_10 =
  "Every enrolled Vehicle must be equipped with a hardwired GPS tracker and kill switch. All associated costs are a full pass-through to Owner, billed as an owner expense on Owner's statement (Sections 4 and 6): hardware, installation, ongoing monthly telematics/GPS service fees, and removal upon any termination of services or return of the Vehicle. Because Owner pays for the hardware, the hardware is Owner's property.";
const GPS_EXHIBIT_A = [
  "Hardwired GPS tracker and kill switch installed: ☐ Yes (full pass-through to Owner; hardware is Owner's property)",
  "Hardware + installation cost (Owner expense): $__________",
  "Monthly telematics/GPS service fee (billed on Owner's statement): $__________/month",
  "Removal upon termination of services or return of Vehicle: Owner expense",
];

test("agreement page shows the full agreement and Exhibit A text", () => {
  const page = readFileSync("app/management/agreement/page.tsx", "utf8");
  assert.match(page, /agreementMarkdown\("management-agreement"\)/);
  assert.match(page, /agreementMarkdown\("exhibit-a-vehicle-schedule"\)/);
});

test("v2026-12-21 is the active blank version and keeps the carried-over terms", () => {
  for (const text of [agreementMd, exhibitMd]) {
    assert.match(text, /^Version: Final v2026-12-21 \(supersedes Final v2026-12-19\)$/m);
    assert.doesNotMatch(text, /2026-11-19/);
    assert.doesNotMatch(text, /\$500/);
    // v2026-12-19 may appear only in the "supersedes" note of the new version line.
    for (const line of text.split("\n")) {
      if (line.includes("2026-12-19")) {
        assert.equal(line, "Version: Final v2026-12-21 (supersedes Final v2026-12-19)");
      }
    }
  }
  assert.match(agreementMd, /up to \$300 per occurrence/);
  assert.match(agreementMd, /above \$300\./);
  assert.match(
    agreementMd,
    /Owner represents that they own or control the Vehicle with the titleholder's authorization/,
  );
  assert.match(agreementMd, /\(regular notice termination\) is contingent on honoring all outstanding bookings/);
  assert.match(agreementMd, /does not apply to an immediate termination or to a termination for breach/);
  assert.match(exhibitMd, /Agreement: Panamerica Fleet Management Agreement, Final v2026-12-21/);
  assert.match(exhibitMd, /Titleholder name \(as shown on the title\):/);
  assert.match(exhibitMd, /titleholder's authorization for Owner to enroll the Vehicle/);
  assert.match(exhibitMd, /may be N\/A if owned outright/);
  assert.match(exhibitMd, /this does not apply to immediate or breach termination/);
});

test("v2026-12-21 carries the full pass-through GPS tracker and kill-switch language", () => {
  assert.ok(agreementMd.includes(GPS_SECTION_4));
  assert.ok(agreementMd.includes(GPS_SECTION_10));
  for (const line of GPS_EXHIBIT_A) assert.ok(exhibitMd.includes(line), line);
});

test("v2026-12-21 pays Owner twice monthly, on the 1st and the 15th", () => {
  assert.match(agreementMd, /^The Owner's net share is paid twice monthly, on the 1st and the 15th of each month\.$/m);
  assert.match(exhibitMd, /^Payout schedule: twice monthly, on the 1st and the 15th of each month \(Agreement Section 6\)\.$/m);
  for (const text of [agreementMd, exhibitMd]) {
    assert.doesNotMatch(text, /paid monthly, by the 15th of the following month/);
    assert.doesNotMatch(text, /Payout schedule: monthly/);
    assert.doesNotMatch(text, /Owner's monthly statement/);
  }
});

test("page copy names v2026-12-21 and no older blank version is left in the repo", () => {
  const data = readFileSync("data/agreements.json", "utf8");
  assert.match(data, /Final v2026-12-21/);
  assert.doesNotMatch(data, /2026-12-19/);
  const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n");
  const stale = tracked.filter((f) =>
    /(agreement|exhibit)/i.test(f) && /2026-(11|12-0?[1-9]|12-1[0-9])\b/.test(f),
  );
  assert.deepEqual(stale, []);
  assert.deepEqual(readdirSync("content/agreements").sort(), [
    "exhibit-a-vehicle-schedule.md",
    "management-agreement.md",
  ]);
  assert.deepEqual(readdirSync("assets-src/plans").sort(), [
    "exhibit-a-vehicle-schedule.pdf.b64",
    "management-agreement.pdf.b64",
  ]);
});

test("v2026-12-21 Markdown parses into headings, lists and tables without literal Markdown marks", () => {
  const main = parseAgreementMarkdown(agreementMd);
  const exhibit = parseAgreementMarkdown(exhibitMd);
  assert.equal(main.filter((b) => b.kind === "table").length, 1);
  assert.equal(exhibit.filter((b) => b.kind === "table").length, 1);
  assert.ok(main.filter((b) => b.kind === "ul").length >= 3);
  assert.ok(exhibit.filter((b) => b.kind === "h3").length >= 10);
  for (const block of [...main, ...exhibit]) {
    const texts =
      block.kind === "p" ? block.lines
      : block.kind === "ul" ? block.items
      : block.kind === "table" ? block.rows.flat()
      : block.kind === "hr" ? []
      : [block.text];
    for (const t of texts) {
      assert.doesNotMatch(t, /^#{1,6}\s/, t);
      assert.doesNotMatch(t, /^[-*]\s/, t);
      assert.doesNotMatch(t, /^\|/, t);
    }
  }
  const gps = main.find((b) => b.kind === "ul" && b.items.some((i) => i.startsWith("Hardwired GPS")));
  assert.ok(gps, "Section 4 GPS bullet renders as a list item");
});

test("owner-final PDFs match the v2026-12-21 web text", { skip: !pdfTextAvailable }, () => {
  const agreement = pdfText("public/plans/management-agreement.pdf");
  const exhibit = pdfText("public/plans/exhibit-a-vehicle-schedule.pdf");
  for (const text of [agreement, exhibit]) {
    assert.match(text, /Final v2026-12-21/);
    assert.doesNotMatch(text, /2026-11-19/);
    assert.doesNotMatch(text, /\$500/);
  }
  assert.match(agreement, /The Owner's net share is paid twice monthly, on the 1st and the 15th of each month\./);
  assert.match(exhibit, /Payout schedule: twice monthly, on the 1st and the 15th of each month \(Agreement Section 6\)\./);
  assert.doesNotMatch(agreement, /paid monthly, by the 15th of the following month/);
  assert.ok(agreement.includes(GPS_SECTION_4));
  assert.ok(agreement.includes(GPS_SECTION_10));
  for (const line of GPS_EXHIBIT_A) assert.ok(exhibit.includes(line), line);
  assert.match(agreement, /up to \$300 per occurrence/);
  assert.match(agreement, /above \$300\./);
  assert.match(agreement, /own or control the Vehicle with the titleholder's authorization/);
  assert.match(agreement, /regular notice termination\) is contingent on honoring all outstanding bookings/);
  assert.match(agreement, /does not apply to an immediate termination or to a termination for breach/);
  assert.match(exhibit, /Titleholder name \(as shown on the title\):/);
  assert.match(exhibit, /may be N\/A if owned outright/);
  assert.match(exhibit, /does not apply to immediate or breach termination/);

  // Every line of the web text appears in the PDF (ignoring Markdown marks).
  const norm = (s: string) => s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  for (const [md, pdf] of [[agreementMd, agreement], [exhibitMd, exhibit]] as const) {
    for (const line of md.split("\n")) {
      if (/^---$/.test(line.trim())) continue;
      const clean = norm(line.replace(/^#+ /, "").replace(/^- /, "").replace(/^\||\|$/g, "").replace(/\|/g, " "));
      if (!clean || /^-+( -+)*$/.test(clean)) continue;
      if (line.startsWith("|")) {
        for (const cell of clean.split(/\s{2,}|\s\|\s/)) {
          if (cell) assert.ok(pdf.includes(cell), cell);
        }
        continue;
      }
      assert.ok(pdf.includes(clean), clean.slice(0, 80));
    }
  }
});
