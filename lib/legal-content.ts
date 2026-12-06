import { readFileSync } from "node:fs";
import { join } from "node:path";

export type LegalDocumentId = "privacy-policy" | "terms-of-service";

export function legalMarkdown(id: LegalDocumentId): string {
  return readFileSync(join(process.cwd(), "content/legal", `${id}.md`), "utf8");
}
