import type { ReactNode } from "react";

const LINK_CLASS =
  "text-gold underline decoration-gold/40 underline-offset-4 hover:text-white";

const AUTO_LINK_RE =
  /https?:\/\/[^\s)]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function autolink(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let match: RegExpExecArray | null;
  const re = new RegExp(AUTO_LINK_RE.source, "g");
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const value = match[0];
    const href =
      value.includes("@") && !value.startsWith("http")
        ? "mailto:" + value
        : value;
    nodes.push(
      <a key={keyPrefix + "-" + match.index} href={href} className={LINK_CLASS}>
        {value}
      </a>,
    );
    last = match.index + value.length;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const boldRe = /\*\*([^*]+)\*\*/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let part = 0;
  while ((match = boldRe.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(...autolink(text.slice(last, match.index), keyPrefix + "-" + part));
      part += 1;
    }
    nodes.push(
      <strong key={keyPrefix + "-b" + part} className="font-semibold text-white">
        {autolink(match[1], keyPrefix + "-b" + part)}
      </strong>,
    );
    part += 1;
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    nodes.push(...autolink(text.slice(last), keyPrefix + "-" + part));
  }
  return nodes;
}

type Block =
  | { kind: "h1" | "h2" | "h3"; text: string }
  | { kind: "hr" }
  | { kind: "ul"; items: string[] }
  | { kind: "table"; rows: string[][] }
  | { kind: "p"; lines: string[] };

/**
 * Splits agreement Markdown into blocks line by line, so headings, "- " bullet
 * lists and pipe tables render even when the source has no blank line between
 * them and the surrounding paragraphs (as in the owner-final v2026-12-21 text).
 */
export function parseAgreementMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      const kind = (["h1", "h2", "h3"] as const)[heading[1].length - 1];
      blocks.push({ kind, text: heading[2] });
      i += 1;
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }
    if (/^[-*]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }
    if (trimmed.startsWith("|")) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        const row = lines[i].trim();
        if (!/^\|(\s*-+\s*\|)+$/.test(row)) {
          rows.push(
            row
              .replace(/^\|/, "")
              .replace(/\|$/, "")
              .split("|")
              .map((cell) => cell.trim()),
          );
        }
        i += 1;
      }
      blocks.push({ kind: "table", rows });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length) {
      const next = lines[i].trim();
      if (
        !next ||
        /^#{1,3}\s+/.test(next) ||
        /^(-{3,}|\*{3,})$/.test(next) ||
        /^[-*]\s+/.test(next) ||
        next.startsWith("|")
      ) {
        break;
      }
      para.push(lines[i]);
      i += 1;
    }
    blocks.push({ kind: "p", lines: para });
  }
  return blocks;
}

/**
 * Renders an agreement document written as Markdown (headings # to ###,
 * paragraphs, "- " bullet lists, pipe tables, "---" rules and **bold**) as
 * page content.
 */
export function AgreementDocument({
  markdown,
  id,
}: {
  markdown: string;
  id?: string;
}) {
  const blocks = parseAgreementMarkdown(markdown);
  return (
    <div id={id} className="w-full min-w-0">
      {blocks.map((block, index) => {
        if (block.kind === "h1") {
          return (
            <h2
              key={index}
              className="mt-12 font-heading text-2xl font-bold text-white sm:text-3xl"
            >
              {renderInline(block.text, String(index))}
            </h2>
          );
        }
        if (block.kind === "h2") {
          return (
            <h3
              key={index}
              className="mt-9 font-heading text-lg font-bold text-white sm:text-xl"
            >
              {renderInline(block.text, String(index))}
            </h3>
          );
        }
        if (block.kind === "h3") {
          return (
            <h4
              key={index}
              className="mt-7 font-heading text-base font-bold text-white sm:text-lg"
            >
              {renderInline(block.text, String(index))}
            </h4>
          );
        }
        if (block.kind === "hr") {
          return <hr key={index} className="mt-10 border-white/10" />;
        }
        if (block.kind === "ul") {
          return (
            <ul
              key={index}
              className="mt-4 list-disc space-y-2 pl-6 text-base leading-relaxed text-white/80"
            >
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>
                  {renderInline(item, index + "-" + itemIndex)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === "table") {
          const [head, ...body] = block.rows;
          return (
            <div key={index} className="mt-5 w-full overflow-x-auto">
              <table className="w-full min-w-0 border-collapse text-left text-sm text-white/80 sm:text-base">
                <thead>
                  <tr>
                    {(head ?? []).map((cell, cellIndex) => (
                      <th
                        key={cellIndex}
                        className="border border-white/20 px-3 py-2 font-semibold text-white"
                      >
                        {renderInline(cell, index + "-h-" + cellIndex)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {body.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td
                          key={cellIndex}
                          className="border border-white/20 px-3 py-2"
                        >
                          {renderInline(cell, index + "-" + rowIndex + "-" + cellIndex)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind !== "p") {
          return null;
        }
        return (
          <p
            key={index}
            className="mt-4 text-base leading-relaxed wrap-anywhere text-white/80"
          >
            {block.lines.map((line, lineIndex) => (
              <span key={lineIndex}>
                {lineIndex > 0 ? <br /> : null}
                {renderInline(line, index + "-" + lineIndex)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}
