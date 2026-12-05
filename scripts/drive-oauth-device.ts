/**
 * One-time Google consent for the receipts archive (FE-48). Captures a refresh token for the
 * Panamerica Google account with the drive.file scope only, and writes it to a 0600 file. The token
 * is never printed. Run by the operator; the only thing the account owner does is open the printed
 * URL signed in as panamerica.cars@gmail.com, type the printed code, and click Allow.
 *
 *   npx tsx scripts/drive-oauth-device.ts --client-file /path/to/client_secret.json \
 *     [--out .secrets/drive-refresh-token]
 *
 * --client-file is the JSON downloaded for the "TVs and Limited Input devices" OAuth client (or set
 * GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET in the environment instead). Then load the
 * token as a secret without it touching the terminal, for example:
 *   npx wrangler pages secret put GOOGLE_DRIVE_REFRESH_TOKEN --project-name panamerica-site < .secrets/drive-refresh-token
 *   npx wrangler secret put GOOGLE_DRIVE_REFRESH_TOKEN --config workers/receipts-archive/wrangler.toml < .secrets/drive-refresh-token
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { pollDeviceToken, requestDeviceCode } from "../lib/portal/drive";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function clientFromFile(path: string): { clientId: string; clientSecret: string } {
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, { client_id?: string; client_secret?: string }>;
  const entry = raw.installed ?? raw.web ?? Object.values(raw)[0] ?? {};
  if (!entry.client_id || !entry.client_secret) throw new Error("client file has no client_id/client_secret");
  return { clientId: entry.client_id, clientSecret: entry.client_secret };
}

async function main(): Promise<void> {
  const file = arg("--client-file");
  const client = file
    ? clientFromFile(file)
    : { clientId: process.env.GOOGLE_DRIVE_CLIENT_ID ?? "", clientSecret: process.env.GOOGLE_DRIVE_CLIENT_SECRET ?? "" };
  if (!client.clientId || !client.clientSecret) throw new Error("need --client-file or GOOGLE_DRIVE_CLIENT_ID and GOOGLE_DRIVE_CLIENT_SECRET");
  const out = arg("--out") ?? ".secrets/drive-refresh-token";
  if (existsSync(out)) throw new Error(`${out} already exists; move it away first`);

  const code = await requestDeviceCode(client.clientId);
  console.log("Signed in as panamerica.cars@gmail.com, open:");
  console.log(`  ${code.verificationUrl}`);
  console.log(`and enter the code:  ${code.userCode}`);
  console.log(`then click Allow. Waiting (code expires in ${Math.round(code.expiresIn / 60)} min)...`);

  const refreshToken = await pollDeviceToken(client, code);
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, refreshToken, { mode: 0o600 });
  chmodSync(out, 0o600);
  console.log(`Done. Refresh token written to ${out} (mode 600). It was not printed.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
