import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p: string) => readFileSync(p, "utf8");
const norm = (s: string) =>
  s
    .replaceAll("&amp;", "&")
    .replaceAll("&apos;", "'")
    .replaceAll("&#x27;", "'")
    .replace(/\s+/g, " ")
    .trim();

// Handout copy, word for word from the owner-portal handout PDF.
const PDF_COPY = [
  "Lee County, FL",
  "Got a car sitting idle?",
  "See what it earns.",
  "Panamerica owners get full transparency on their cars — earnings, expenses, utilization, and per-car performance, all in one dashboard. No chasing spreadsheets, no guessing what your car made.",
  "Demo screen. Made-up example data only — not an actual client account or a promise of earnings.",
  "What your cars brought in, month by month.",
  "Every cost, itemized and categorized.",
  "Your share after expenses and management.",
  "Booked days, idle days, and daily rate.",
  "Month-to-month from day one — no minimum term.",
  "Know what your car made — down to your share.",
  "The Earnings view walks from gross revenue to owner share, so you can see exactly how your payout was reached.",
  "A clear payout statement",
  "Gross trip earnings, less expenses, less fleet management — arriving at your owner share, with payout status and any amount still due.",
  "Car by car",
  "Revenue and owner share are broken out for each vehicle, alongside trips, booked days, and average daily rate.",
  "Every cost is itemized.",
  "No mystery deductions. See what was spent, on which car, and why — before it ever reaches your statement.",
  "By category",
  "Insurance, maintenance, cleaning, fuel, and tolls are grouped so you can spot where the money goes at a glance.",
  "Line by line",
  "Each expense lists its date, description, vehicle, and amount, with receipts attached where available.",
  "Utilization & Vehicle detail",
  "How often is your car working?",
  "Track booked days against idle days for every car, then drill into a single vehicle for its calendar, trips, upcoming reservations, statement, and expenses.",
  "Demo screens. Made-up example data only — not actual client results.",
  "Your car, your numbers, one local team — right here in Lee County, FL. Agreements are month-to-month from day one, with no minimum term.",
  "The owner portal is for Panamerica clients: your login is set up once your car is placed with us, so your numbers stay private to you.",
  "Call or text +1 904-334-3975",
  "Check our industry-leading rates at",
  "panamericafleet.com/management",
];

test("owner guide sections carry the handout copy, demo screenshots, tel link, rates button and PDF download", () => {
  const src = read("components/owner-guide-sections.tsx");
  // Strip tags but keep their attribute values (e.g. Top tag="...").
  const text = norm(
    src.replace(/<\/?[A-Za-z][^>]*>/g, (tag) =>
      " " + [...tag.matchAll(/="([^"]*)"/g)].map((m) => m[1]).join(" ") + " ",
    ),
  );
  for (const copy of PDF_COPY) {
    assert.ok(text.includes(norm(copy)), copy);
  }
  assert.equal(src.split('<DemoShot').length - 1, 5);
  assert.equal(src.split('className="np-badge"').length - 1, 1);
  for (const shot of ["overview", "earnings", "expenses", "utilization", "vehicle"]) {
    assert.ok(readFileSync(`public/owner-guide/shot-${shot}.png`).subarray(1, 4).toString() === "PNG", shot);
  }
  assert.ok(src.includes('href="tel:+19043343975"'));
  assert.ok(src.includes('href="#management"'));
  assert.ok(src.includes('href="/owner-guide.pdf"'));
  assert.ok(src.includes("Download the owner guide (PDF)"));
  assert.ok(!/safewheels/i.test(src));
  assert.equal(readFileSync("public/owner-guide.pdf").subarray(0, 5).toString(), "%PDF-");
});

test("owner guide sits after the intro paragraphs and before the No lock-in box; #management anchor exists", () => {
  const page = read("app/management/page.tsx");
  const intro = page.indexOf("or offer to sell a security.");
  const guide = page.indexOf("<OwnerGuideSections />");
  const lockIn = page.indexOf('aria-label="No long-term lock-in"');
  assert.ok(intro > 0 && guide > intro && lockIn > guide);
  assert.ok(page.includes("id={managementPlan.slug}"));
  assert.ok(read("lib/site.ts").includes('slug: "management"'));
});

test("base64 sources decode to the exact owner-guide PDF and demo screenshots (magic bytes + sha256)", () => {
  const expected: { source: string; output: string; magic: string; sha256: string }[] = [
    {
      source: "assets-src/owner-guide/owner-guide.pdf.b64",
      output: "public/owner-guide.pdf",
      magic: "%PDF-",
      sha256: "a38205d8507769f5781a770a99f0b37bd21d8dcb79970b8c9f133c968af369e4",
    },
    {
      source: "assets-src/owner-guide/overview.png.b64",
      output: "public/owner-guide/shot-overview.png",
      magic: "\x89PNG\r\n\x1a\n",
      sha256: "a4913db75c32c9703d53103405d152befcdd354ccc4629796f26f28c0ee773f9",
    },
    {
      source: "assets-src/owner-guide/earnings.png.b64",
      output: "public/owner-guide/shot-earnings.png",
      magic: "\x89PNG\r\n\x1a\n",
      sha256: "d422974dd6ca1a5fa662f78cfc2a68ab351ffb2174ded4f18d1c5061cfa54889",
    },
    {
      source: "assets-src/owner-guide/expenses.png.b64",
      output: "public/owner-guide/shot-expenses.png",
      magic: "\x89PNG\r\n\x1a\n",
      sha256: "9aa9ed103a592feb2e64c9b15d1db9e264f5855557ec9adf566bb5d51971cd01",
    },
    {
      source: "assets-src/owner-guide/utilization.png.b64",
      output: "public/owner-guide/shot-utilization.png",
      magic: "\x89PNG\r\n\x1a\n",
      sha256: "df5960ba635e6ed9ce026e16969d89c91c4620547094a20b2fcf4298a066baca",
    },
    {
      source: "assets-src/owner-guide/vehicle.png.b64",
      output: "public/owner-guide/shot-vehicle.png",
      magic: "\x89PNG\r\n\x1a\n",
      sha256: "8fd6d5d8277a672f4908aa997c97a1d018e758e33e8fd9d3e87413d1ec6d6f79",
    },
  ];
  for (const { source, output, magic, sha256 } of expected) {
    const decoded = Buffer.from(readFileSync(source, "utf8").replace(/\s+/g, ""), "base64");
    assert.equal(decoded.subarray(0, magic.length).toString("latin1"), magic, source);
    assert.equal(createHash("sha256").update(decoded).digest("hex"), sha256, source);
    // The prebuild/pretest decode wrote the same bytes to the public path the page uses.
    const onDisk = readFileSync(output);
    assert.equal(createHash("sha256").update(onDisk).digest("hex"), sha256, output);
  }
});
