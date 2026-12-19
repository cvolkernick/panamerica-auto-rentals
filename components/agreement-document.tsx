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

/**
 * Renders an agreement document written as Markdown (headings, paragraphs,
 * "- " bullet lists, pipe tables and **bold**) as page content.
 */
export function AgreementDocument({
  markdown,
  id,
}: {
  markdown: string;
  id?: string;
}) {
  const blocks = markdown.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);
  return (
    <div id={id} className="w-full min-w-0">
      {blocks.map((block, index) => {
        const lines = block.split("\n");
        if (block.startsWith("# ")) {
          return (
            <h2
              key={index}
              className="mt-12 font-heading text-2xl font-bold text-white sm:text-3xl"
            >
              {renderInline(block.slice(2), String(index))}
            </h2>
          );
        }
        if (block.startsWith("## ")) {
          return (
            <h3
              key={index}
              className="mt-9 font-heading text-lg font-bold text-white sm:text-xl"
            >
              {renderInline(block.slice(3), String(index))}
            </h3>
          );
        }
        if (lines.every((line) => line.startsWith("- "))) {
          return (
            <ul
              key={index}
              className="mt-4 list-disc space-y-2 pl-6 text-base leading-relaxed text-white/80"
            >
              {lines.map((line, lineIndex) => (
                <li key={lineIndex}>
                  {renderInline(line.slice(2), index + "-" + lineIndex)}
                </li>
              ))}
            </ul>
          );
        }
        if (lines.every((line) => line.startsWith("|"))) {
          const rows = lines
            .filter((line) => !/^\|(\s*-+\s*\|)+$/.test(line))
            .map((line) =>
              line
                .replace(/^\|/, "")
                .replace(/\|$/, "")
                .split("|")
                .map((cell) => cell.trim()),
            );
          const [head, ...body] = rows;
          return (
            <div key={index} className="mt-5 w-full overflow-x-auto">
              <table className="w-full min-w-0 border-collapse text-left text-sm text-white/80 sm:text-base">
                <thead>
                  <tr>
                    {head.map((cell, cellIndex) => (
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
        return (
          <p
            key={index}
            className="mt-4 text-base leading-relaxed wrap-anywhere text-white/80"
          >
            {lines.map((line, lineIndex) => (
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
