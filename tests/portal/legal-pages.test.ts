import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test } from "node:test";

import { LegalPage } from "../../components/legal-page";
import { legalMarkdown } from "../../lib/legal-content";

function decode(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'");
}

function visibleFromMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(/^#{1,2} /gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function visibleFromHtml(html: string): string {
  return decode(
    html
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:h1|h2|p)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

test("legal pages render the approved markdown verbatim", () => {
  for (const id of ["privacy-policy", "terms-of-service"] as const) {
    const markdown = legalMarkdown(id);
    const onDisk = readFileSync(`content/legal/${id}.md`, "utf8");
    assert.equal(markdown, onDisk);
    const html = renderToStaticMarkup(createElement(LegalPage, { markdown }));
    assert.equal(visibleFromHtml(html), visibleFromMarkdown(markdown));
  }
});

test("privacy and terms pages include their policy headings", () => {
  const privacy = renderToStaticMarkup(
    createElement(LegalPage, { markdown: legalMarkdown("privacy-policy") }),
  );
  const terms = renderToStaticMarkup(
    createElement(LegalPage, { markdown: legalMarkdown("terms-of-service") }),
  );
  assert.match(privacy, /<h1[^>]*>Privacy Policy<\/h1>/);
  assert.match(privacy, /Google API Services User Data Policy/);
  assert.match(terms, /<h1[^>]*>Terms of Service<\/h1>/);
  assert.match(terms, /Who may use the tool/);
});
