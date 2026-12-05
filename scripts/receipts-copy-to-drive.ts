/**
 * Copy and verify receipt files, R2 -> Google Drive (FE-46). DRY RUN BY DEFAULT.
 *
 *   npx tsx scripts/receipts-copy-to-drive.ts --inventory inventory.json
 *
 * Inventory = the D1 table, exported read-only:
 *   npx wrangler d1 execute panamerica-portal --remote --json \
 *     --command "SELECT r2_key, size_bytes, sha256, content_type FROM expense_files" > inventory.json
 *
 * Flags
 *   --inventory <file>   required. wrangler --json output or a plain list of rows.
 *   --no-hash            skip downloading each R2 object to check its sha256 (counts and sizes only)
 *   --execute            REALLY write to Drive. Also needs RECEIPTS_COPY_CONFIRM=yes and Drive config.
 *
 * Environment (never printed; none are stored in the repo)
 *   R2:    R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, [R2_BUCKET=panamerica-receipts]
 *          (an R2 API token with read-only access to this one bucket)
 *   Drive: GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN,
 *          GOOGLE_DRIVE_RECEIPTS_FOLDER_ID (the Panamerica account's receipts folder)
 * Without Drive config a dry run still works and assumes nothing has been copied yet.
 * Exit code: 0 clean, 1 problems found, 2 bad usage or missing config.
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

import {
  formatReport,
  parseInventory,
  runCopy,
  type CopySource,
  type CopyTarget,
} from "../lib/portal/receipts-migration";
import { driveConfigFromEnv, driveTarget, r2ConfigFromEnv, r2Source } from "./receipts-clients";

export type CliDeps = {
  readFile: (path: string) => Promise<string>;
  source: (env: Record<string, string | undefined>) => CopySource | null;
  target: (env: Record<string, string | undefined>) => CopyTarget | null;
  log: (line: string) => void;
};

export const realDeps: CliDeps = {
  readFile: (path) => readFile(path, "utf8"),
  source: (env) => {
    const config = r2ConfigFromEnv(env);
    return config ? r2Source(config) : null;
  },
  target: (env) => {
    const config = driveConfigFromEnv(env);
    return config ? driveTarget(config) : null;
  },
  log: (line) => console.log(line),
};

export async function main(argv: string[], env: Record<string, string | undefined>, deps: CliDeps = realDeps): Promise<number> {
  const flag = (name: string) => argv.includes(name);
  const inventoryIndex = argv.indexOf("--inventory");
  const inventoryPath = inventoryIndex >= 0 ? argv[inventoryIndex + 1] : undefined;
  const unknown = argv.filter((a, i) => a.startsWith("--") && !["--inventory", "--no-hash", "--execute"].includes(a) && argv[i - 1] !== "--inventory");
  if (!inventoryPath || unknown.length) {
    deps.log(unknown.length ? `Unknown flag: ${unknown.join(" ")}` : "Missing --inventory <file>. See the header of this script.");
    return 2;
  }
  const execute = flag("--execute");
  if (execute && env.RECEIPTS_COPY_CONFIRM !== "yes") {
    deps.log("Refusing to write: --execute also needs RECEIPTS_COPY_CONFIRM=yes in the environment.");
    return 2;
  }
  const source = deps.source(env);
  if (!source) {
    deps.log("Missing R2 read config: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY.");
    return 2;
  }
  const target = deps.target(env);
  if (execute && !target) {
    deps.log("Refusing to write: Drive is not configured (GOOGLE_DRIVE_* variables).");
    return 2;
  }
  let inventory;
  try {
    inventory = parseInventory(JSON.parse(await deps.readFile(inventoryPath)));
  } catch (error) {
    deps.log(`Could not read the inventory: ${error instanceof Error ? error.message : "unknown error"}`);
    return 2;
  }
  const report = await runCopy(inventory, source, { execute, hash: !flag("--no-hash"), target });
  deps.log(formatReport(report));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof Error ? error.message : "failed");
      process.exit(2);
    }
  );
}
