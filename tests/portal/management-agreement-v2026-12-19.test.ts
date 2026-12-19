import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function pdfText(path: string): string {
  // Drop list bullet markers, which pdftotext can place mid-sentence where a bullet wraps.
  return execFileSync("pdftotext", [path, "-"], { encoding: "utf8" })
    .replace(/(^|\s)-\s+/g, "$1")
    .replace(/\s+/g, " ");
}

const pdfTextAvailable = spawnSync("pdftotext", ["-v"]).error === undefined;

const agreementMd = readFileSync("content/agreements/management-agreement.md", "utf8");
const exhibitMd = readFileSync("content/agreements/exhibit-a-vehicle-schedule.md", "utf8");

test("agreement page shows the full agreement and Exhibit A text", () => {
  const page = readFileSync("app/management/agreement/page.tsx", "utf8");
  assert.match(page, /agreementMarkdown\("management-agreement"\)/);
  assert.match(page, /agreementMarkdown\("exhibit-a-vehicle-schedule"\)/);
});

test("v2026-12-19 terms: $300 repair threshold, titleholder authorization, notice termination contingency", () => {
  for (const text of [agreementMd, exhibitMd]) {
    assert.match(text, /Final v2026-12-19/);
    assert.doesNotMatch(text, /2026-11-19/);
    assert.doesNotMatch(text, /\$500/);
  }
  assert.match(agreementMd, /up to \*\*\$300 per occurrence\*\*/);
  assert.match(agreementMd, /above \$300\./);
  assert.match(
    agreementMd,
    /Owner represents that they own or control the Vehicle with the titleholder's authorization/,
  );
  assert.match(agreementMd, /\(regular notice termination\) is contingent on honoring all outstanding bookings/);
  assert.match(agreementMd, /does not apply to an immediate termination or to a termination for breach/);
  assert.match(exhibitMd, /Titleholder name \(as shown on the title\):/);
  assert.match(exhibitMd, /titleholder's authorization for Owner to enroll the Vehicle/);
  assert.match(exhibitMd, /may be N\/A if owned outright/);
  assert.match(exhibitMd, /this does not apply to immediate or breach termination/);
});

test("owner-final PDFs match the v2026-12-19 web text", { skip: !pdfTextAvailable }, () => {
  const agreement = pdfText("public/plans/management-agreement.pdf");
  const exhibit = pdfText("public/plans/exhibit-a-vehicle-schedule.pdf");
  for (const text of [agreement, exhibit]) {
    assert.match(text, /Final v2026-12-19/);
    assert.doesNotMatch(text, /2026-11-19/);
    assert.doesNotMatch(text, /\$500/);
  }
  assert.match(agreement, /up to \$300 per occurrence/);
  assert.match(agreement, /above \$300\./);
  assert.match(agreement, /own or control the Vehicle with the titleholder's authorization/);
  assert.match(agreement, /regular notice termination\) is contingent on honoring all outstanding bookings/);
  assert.match(agreement, /does not apply to an immediate termination or to a termination for breach/);
  assert.match(exhibit, /Titleholder name \(as shown on the title\):/);
  assert.match(exhibit, /may be N\/A if owned outright/);
  assert.match(exhibit, /does not apply to immediate or breach termination/);

  // Every sentence of the web text appears in the PDF (ignoring Markdown marks).
  const norm = (s: string) => s.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  for (const [md, pdf] of [[agreementMd, agreement], [exhibitMd, exhibit]] as const) {
    for (const line of md.split("\n")) {
      const clean = norm(line.replace(/^#+ /, "").replace(/^- /, "").replace(/^\||\|$/g, "").replace(/\|/g, " "));
      if (!clean || /^-+( -+)*$/.test(clean)) continue;
      const pdfFlat = pdf.replace(/☐/g, "☐");
      if (line.startsWith("|")) {
        for (const cell of clean.split(/\s{2,}|\s\|\s/)) {
          if (cell) assert.ok(pdfFlat.includes(cell), cell);
        }
        continue;
      }
      assert.ok(pdfFlat.includes(clean), clean.slice(0, 80));
    }
  }
});
