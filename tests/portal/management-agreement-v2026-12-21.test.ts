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
  "Hardwired GPS tracker and kill-switch costs that are Owner's responsibility under Section 10";
const GPS_SECTION_10 =
  "Every enrolled Vehicle must be equipped with a hardwired GPS tracker and kill switch, except a Vehicle with manufacturer-native GPS and remote access that Company accepts in writing as a substitute while that access remains active. Company may use location data for fleet operations only (dispatch, turnover, recovery). Company does not share live location data with third parties except as needed for operations or required by law. Company pays for the hardware and installation. Installation is $100 and removal is $100. Tracking service is billed annually, split 50/50 between Company and Owner, paid at the start and each anniversary, with no refund if this Agreement terminates mid-year for any reason other than breach by Company. Annual service rates by number of trackers are $264/year for 1-4 trackers (plus $104.99 hardware in the first year), $199/year for 5-14 trackers, and $169/year for 15-24 trackers. If Owner terminates this Agreement for any reason other than breach by Company, Owner reimburses the installation cost and pays for removal. Pricing is subject to change according to provider updates, and Company will provide notice if pricing changes.";
const GPS_SECTION_10_OLD_OPENING =
  "If the Vehicle is equipped with GPS or telematics, Company may use location data for fleet operations only";
const GPS_EXHIBIT_A = [
  "Hardwired GPS tracker and kill switch installed: ☐ Yes",
  "Manufacturer-native GPS and remote access accepted in writing as a substitute: ☐ Yes",
  "GPS tracker and kill-switch costs: as provided in Agreement Section 10",
];

test("agreement page shows the full agreement and Exhibit A text", () => {
  const page = readFileSync("app/management/agreement/page.tsx", "utf8");
  assert.match(page, /agreementMarkdown\("management-agreement"\)/);
  assert.match(page, /agreementMarkdown\("exhibit-a-vehicle-schedule"\)/);
});

test("v2026-12-22 is the active blank version and keeps the carried-over terms", () => {
  for (const text of [agreementMd, exhibitMd]) {
    assert.match(text, /^Version: Final v2027-01-01 \(supersedes Final v2026-12-23\)$/m);
    assert.doesNotMatch(text, /2026-11-19/);
    assert.doesNotMatch(text, /2026-12-19/);
    assert.doesNotMatch(text, /\$500/);
    // Older versions may appear only in the "supersedes" note of the new version line.
    for (const line of text.split("\n")) {
      if (line.includes("2026-12-21") || line.includes("2026-12-22") || line.includes("2026-12-23")) {
        assert.equal(line, "Version: Final v2027-01-01 (supersedes Final v2026-12-23)");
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
  assert.match(exhibitMd, /Agreement: Panamerica Fleet Management Agreement, Final v2027-01-01/);
  assert.match(exhibitMd, /Titleholder name \(as shown on the title\):/);
  assert.match(exhibitMd, /titleholder's authorization for Owner to enroll the Vehicle/);
  assert.match(exhibitMd, /may be N\/A if owned outright/);
  assert.match(exhibitMd, /this does not apply to immediate or breach termination/);
});

test("v2026-12-23 carries the approved Section 10 GPS tracker and kill-switch terms", () => {
  assert.ok(agreementMd.includes(GPS_SECTION_4));
  assert.ok(agreementMd.includes(GPS_SECTION_10));
  for (const line of GPS_EXHIBIT_A) assert.ok(exhibitMd.includes(line), line);
  for (const text of [agreementMd, exhibitMd]) {
    assert.doesNotMatch(text, /full pass-through/);
    assert.doesNotMatch(text, /hardware is Owner's property/);
  }
  assert.ok(!agreementMd.includes(GPS_SECTION_10_OLD_OPENING));
});

test("v2026-12-22 pays Owner twice monthly, on the 1st and the 15th", () => {
  assert.match(agreementMd, /^The Owner's net share is paid twice monthly, on the 1st and the 15th of each month\.$/m);
  assert.match(exhibitMd, /^Payout schedule: twice monthly, on the 1st and the 15th of each month \(Agreement Section 6\)\.$/m);
  for (const text of [agreementMd, exhibitMd]) {
    assert.doesNotMatch(text, /paid monthly, by the 15th of the following month/);
    assert.doesNotMatch(text, /Payout schedule: monthly/);
    assert.doesNotMatch(text, /Owner's monthly statement/);
  }
});

test("page copy names v2026-12-22 and no older blank version is left in the repo", () => {
  const data = readFileSync("data/agreements.json", "utf8");
  assert.match(data, /Final v2027-01-01/);
  assert.doesNotMatch(data, /2026-12-19/);
  assert.doesNotMatch(data, /2026-12-21/);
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

test("v2026-12-22 Markdown parses into headings, lists and tables without literal Markdown marks", () => {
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

test("owner-final PDFs match the v2027-01-01 web text", { skip: !pdfTextAvailable }, () => {
  const agreement = pdfText("public/plans/management-agreement.pdf");
  const exhibit = pdfText("public/plans/exhibit-a-vehicle-schedule.pdf");
  for (const text of [agreement, exhibit]) {
    assert.match(text, /Final v2027-01-01/);
    assert.doesNotMatch(text, /2026-11-19/);
    assert.doesNotMatch(text, /2026-12-19/);
    assert.doesNotMatch(text, /\$500/);
  }
  assert.match(agreement, /The Owner's net share is paid twice monthly, on the 1st and the 15th of each month\./);
  assert.match(exhibit, /Payout schedule: twice monthly, on the 1st and the 15th of each month \(Agreement Section 6\)\./);
  assert.doesNotMatch(agreement, /paid monthly, by the 15th of the following month/);
  assert.ok(agreement.includes(GPS_SECTION_4));
  assert.ok(agreement.includes(GPS_SECTION_10));
  for (const line of GPS_EXHIBIT_A) assert.ok(exhibit.includes(line), line);
  for (const text of [agreement, exhibit]) {
    assert.doesNotMatch(text, /full pass-through/);
    assert.doesNotMatch(text, /hardware is Owner's property/);
  }
  // No hidden duplicate text left behind by the page edit.
  for (const phrase of ["11. Owner representations", "14. Changes to terms"]) {
    assert.equal(agreement.split(phrase).length - 1, 1, phrase);
  }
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

const TESLA_18_4 = [
  "18.4 Tesla Vehicles. If the Vehicle is a Tesla, this Section 18.4 also applies.",
  "(a) Key card. A Tesla key card is a key for purposes of this Section 18. At enrollment, Owner delivers to Company at least one working physical Tesla key card for the Vehicle, and records the number delivered in Exhibit A. Owner keeps each key card delivered to Company active and working for the whole term of this Agreement. If a key card delivered to Company is lost, damaged, deactivated, or stops working, Owner replaces it, or coordinates its replacement with Company, promptly after learning of it. The cost of a replacement key card is handled under Section 18.2.",
  "(b) Primary Tesla account access. Owner remains the legal owner of the Tesla account for the Vehicle. Because driver-only access does not allow linking the Vehicle to Turo for charging billing and invoicing, at enrollment Owner provides Company with access to the primary owner Tesla account for the Vehicle (and completes any primary-account verification or linking step required by Tesla or the Rental Platform) so that Company can manage rentals of the Vehicle and link it to Company's hosting account on the Rental Platform for accurate Trip charging and Supercharger billing and invoicing. If any Trip Supercharger or EV charging fees are billed to Owner's payment method instead of Company's, they are reimbursed to Owner from the Rental Platform's charging recoveries.",
  "(c) Limits on use. Company uses Tesla account access only to manage rentals of the Vehicle under this Agreement and to handle charging billing and invoicing for Trips. Company does not change the ownership of the Tesla account. Company may set or update the account's Supercharging payment method to Company's payment method during the term so Trip Supercharger charges bill directly to Company and Company collects guest reimbursements directly through the Rental Platform connection. Company does not change other payment methods or account settings except as needed for the linking in Section 18.4(b) or with Owner's agreement. This access gives Company no ownership interest in the Vehicle or the Tesla account (Section 11).",
  "(d) Keeping access in place. During the term, Owner does not remove Company's access or unlink the Vehicle without Company's agreement, except where needed for safety or security, in which case Owner tells Company promptly and restores access promptly. If Company's access is lost or the link stops working, Owner restores it, or coordinates restoring it with Company, promptly after learning of it.",
  "(e) On termination. When this Agreement ends, Company stops using the Tesla account access and removes any Company payment method from the account after the Vehicle's last Trip settles. Owner may remove Company's access and unlink the Vehicle after the Vehicle's last Trip ends. Section 18.3 applies to the Tesla key card(s) delivered to Company.",
];
const TESLA_EXHIBIT_A = [
  "### Tesla (complete only if the Vehicle is a Tesla; Agreement Section 18.4)",
  "Physical Tesla key card(s) delivered to Company (number, at least one): ______",
  "Primary owner Tesla account access given to Company for rental management and Rental Platform charging linking: ☐ Yes",
  "Tesla account remains in Owner's name: ☐ Yes",
];

test("v2026-12-22 adds Section 18.4 Tesla Vehicles after 18.3, before Section 19, with no renumbering", () => {
  const lines = agreementMd.split("\n");
  const i183 = lines.findIndex((l) => l.startsWith("18.3 On termination,"));
  assert.ok(i183 > 0);
  assert.deepEqual(lines.slice(i183 + 1, i183 + 1 + TESLA_18_4.length), TESLA_18_4);
  assert.equal(lines[i183 + 1 + TESLA_18_4.length], "");
  assert.equal(lines[i183 + 2 + TESLA_18_4.length], "## 19. Title documents");
  assert.equal(lines.filter((l) => l.startsWith("18.4 ")).length, 1);
  assert.ok(lines.includes("## 18. Keys and access"));
  assert.ok(lines.includes("## 20. Accident, damage, and repair downtime"));
  assert.ok(lines.includes("## 21. Dispute resolution and venue"));
});

test("v2026-12-22 adds the Exhibit A Tesla subsection right after Keys and title", () => {
  const lines = exhibitMd.split("\n");
  const keys = lines.indexOf("### Keys and title");
  const loan = lines.indexOf("### Loan");
  const tesla = lines.indexOf(TESLA_EXHIBIT_A[0]);
  assert.ok(keys > 0 && tesla > keys && loan > tesla, "Tesla sits between Keys and title and Loan");
  assert.equal(lines.filter((l) => l === TESLA_EXHIBIT_A[0]).length, 1);
  for (const line of TESLA_EXHIBIT_A) assert.ok(exhibitMd.includes(line), line);
  const blocks = parseAgreementMarkdown(exhibitMd);
  assert.ok(blocks.some((b) => b.kind === "h3" && b.text === TESLA_EXHIBIT_A[0].slice(4)));
});

test("v2027-01-01 keeps only the lender field and requests only the current registration", () => {
  const texts = [agreementMd, exhibitMd];
  if (pdfTextAvailable) {
    texts.push(pdfText("public/plans/management-agreement.pdf"), pdfText("public/plans/exhibit-a-vehicle-schedule.pdf"));
  }
  for (const text of texts) {
    for (const removed of [
      "Monthly car payment amount",
      "Loan account (last 4",
      "copy of the title",
      "Copy of title and current registration",
      "changes to payment amounts",
    ]) {
      assert.equal(text.toLowerCase().includes(removed.toLowerCase()), false, removed);
    }
  }
  const section = "19.2 At enrollment, Owner gives Company a copy of the current registration, and records the title status and lienholder in Exhibit A. Owner keeps the registration current for the whole term and gives Company a copy of each renewal.";
  const ack = "changes to insurance, lien, or contact details";
  const check = (agreement: string, exhibit: string) => {
    assert.ok(agreement.includes(section));
    assert.ok(exhibit.includes("Lender / lienholder name (if any; may be N/A if owned outright):"));
    assert.ok(exhibit.includes("Title status (clean, rebuilt, other brand):"));
    assert.ok(exhibit.includes("Copy of current registration received: ☐ Yes"));
    assert.ok(exhibit.includes(ack));
  };
  check(agreementMd, exhibitMd);
  if (pdfTextAvailable) {
    check(pdfText("public/plans/management-agreement.pdf"), pdfText("public/plans/exhibit-a-vehicle-schedule.pdf"));
  }
});
