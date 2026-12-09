import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (p: string) => readFileSync(p, "utf8");

test("insurance guide page carries the guide text, both links and the PDF download", () => {
  const page = read("app/insurance/page.tsx")
    .replaceAll("&apos;", "'")
    .replace(/\s+/g, " ");
  for (const text of [
    "Renter guide",
    "Getting your insurance set up",
    "Every rental needs",
    "Liability-only and non-owner policies don't qualify. Here are your",
    "Your own policy",
    "(usually the cheapest for a week or longer).",
    "Coverage through Auto Policy Guru:",
    "Trip insurance through Bonzah:",
    "Trip insurance at checkout.",
    "They're usually a",
    "If you'll be driving for rideshare or delivery,",
    "Once your coverage is in place,",
    "Please note:",
    "vehicle eligibility is set by",
    "Download the renter insurance guide (PDF)",
  ]) {
    assert.ok(page.includes(text), text);
  }
  for (const href of [
    'href="https://autopolicyguru.com/form/"',
    'href="https://bonzah.com"',
    'href="/renter-insurance-guide.pdf"',
  ]) {
    assert.ok(page.includes(href), href);
  }
  assert.ok(!/safewheels/i.test(page));
});

test("base64 source decodes to the original renter insurance guide PDF", () => {
  const pdf = Buffer.from(
    read("assets-src/renter-insurance-guide.pdf.b64").replace(/\s+/g, ""),
    "base64",
  );
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  assert.equal(
    createHash("sha256").update(pdf).digest("hex"),
    "b375a6cde46a3b4d67c92bd3b41f8e4fc42970475bb02fd18044bf752c09c8d0",
  );
});

test("footer has exactly one Renter insurance guide link, and the header has none", () => {
  const footer = read("components/site-footer.tsx");
  assert.equal(footer.split("Renter insurance guide").length - 1, 1);
  assert.equal(footer.split('href="/insurance"').length - 1, 1);
  assert.ok(!read("components/site-header.tsx").includes('"/insurance"'));
});
