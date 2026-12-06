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
    const href = value.includes("@") && !value.startsWith("http")
      ? `mailto:${value}`
      : value;
    nodes.push(
      <a key={`${keyPrefix}-${match.index}`} href={href} className={LINK_CLASS}>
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
      nodes.push(...autolink(text.slice(last, match.index), `${keyPrefix}-${part}`));
      part += 1;
    }
    nodes.push(
      <strong key={`${keyPrefix}-b${part}`} className="font-semibold text-white">
        {autolink(match[1], `${keyPrefix}-b${part}`)}
      </strong>,
    );
    part += 1;
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    nodes.push(...autolink(text.slice(last), `${keyPrefix}-${part}`));
  }
  return nodes;
}

export function LegalPage({ markdown }: { markdown: string }) {
  const blocks = markdown.replace(/\r\n/g, "\n").trim().split(/\n{2,}/);
  return (
    <div className="mx-auto max-w-3xl px-4 py-14 sm:px-6 sm:py-20">
      {blocks.map((block, index) => {
        if (block.startsWith("# ")) {
          return (
            <h1
              key={index}
              className="text-4xl font-bold text-white sm:text-5xl"
            >
              {block.slice(2)}
            </h1>
          );
        }
        if (block.startsWith("## ")) {
          return (
            <h2
              key={index}
              className="mt-14 text-2xl font-bold text-white sm:text-3xl"
            >
              {block.slice(3)}
            </h2>
          );
        }
        const lines = block.split("\n");
        return (
          <p key={index} className="mt-5 text-lg leading-relaxed text-white/75">
            {lines.map((line, lineIndex) => (
              <span key={lineIndex}>
                {lineIndex > 0 ? <br /> : null}
                {renderInline(line, `${index}-${lineIndex}`)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}
