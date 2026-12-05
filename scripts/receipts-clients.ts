/**
 * Real clients for scripts/receipts-copy-to-drive.ts (FE-46): R2 over its S3 API (read only) and
 * Google Drive (list read only; write only when the script is run with --execute). Credentials come
 * from the environment and are never printed. `fetch` is injected so tests use a fake.
 */
import { createHash, createHmac } from "node:crypto";

import type { CopySource, CopyTarget, SourceObject, TargetObject } from "../lib/portal/receipts-migration";

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

const hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const encodeRfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export type SigV4Input = {
  method: string;
  host: string;
  /** Path as sent, already URI-encoded. */
  path: string;
  query: Record<string, string>;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
  /** e.g. 20150830T123600Z */
  amzDate: string;
  payload?: string;
};

/** AWS Signature V4 for a request with an empty body (all this script needs from R2). */
export function signV4(input: SigV4Input): { authorization: string; headers: Record<string, string> } {
  const payloadHash = hex(input.payload ?? "");
  const date = input.amzDate.slice(0, 8);
  const canonicalQuery = Object.keys(input.query)
    .sort()
    .map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(input.query[k])}`)
    .join("&");
  const withHash = input.service === "s3";
  const headers: Record<string, string> = { host: input.host, "x-amz-date": input.amzDate };
  if (withHash) headers["x-amz-content-sha256"] = payloadHash;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [input.method, input.path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${date}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", input.amzDate, scope, hex(canonicalRequest)].join("\n");
  const kDate = hmac(`AWS4${input.secretAccessKey}`, date);
  const kRegion = hmac(kDate, input.region);
  const kService = hmac(kRegion, input.service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    headers,
  };
}

export type R2Config = { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string };

export function r2ConfigFromEnv(env: Record<string, string | undefined>): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID;
  const accessKeyId = env.R2_ACCESS_KEY_ID;
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY;
  if (!accountId || !accessKeyId || !secretAccessKey) return null;
  return { accountId, accessKeyId, secretAccessKey, bucket: env.R2_BUCKET || "panamerica-receipts" };
}

const xmlText = (block: string, tag: string) => block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1];
const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

export function r2Source(config: R2Config, fetchFn: FetchFn = fetch, now: () => Date = () => new Date()): CopySource {
  const host = `${config.accountId}.r2.cloudflarestorage.com`;
  async function signedGet(path: string, query: Record<string, string>): Promise<Response> {
    const amzDate = now().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const signed = signV4({
      method: "GET", host, path, query, accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey,
      region: "auto", service: "s3", amzDate,
    });
    const qs = Object.keys(query).sort().map((k) => `${encodeRfc3986(k)}=${encodeRfc3986(query[k])}`).join("&");
    return fetchFn(`https://${host}${path}${qs ? `?${qs}` : ""}`, {
      headers: { ...signed.headers, authorization: signed.authorization },
    });
  }
  return {
    async list(): Promise<SourceObject[]> {
      const out: SourceObject[] = [];
      let token: string | undefined;
      do {
        const query: Record<string, string> = { "list-type": "2", prefix: "receipts/" };
        if (token) query["continuation-token"] = token;
        const response = await signedGet(`/${config.bucket}`, query);
        if (!response.ok) throw new Error(`R2 list failed: HTTP ${response.status}`);
        const xml = await response.text();
        for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const key = xmlText(m[1], "Key");
          const size = xmlText(m[1], "Size");
          if (key !== undefined && size !== undefined) out.push({ key: unescapeXml(key), size: Number(size) });
        }
        token = xmlText(xml, "IsTruncated") === "true" ? xmlText(xml, "NextContinuationToken") : undefined;
      } while (token);
      return out;
    },
    async read(key: string): Promise<Uint8Array> {
      const path = `/${config.bucket}/${key.split("/").map(encodeRfc3986).join("/")}`;
      const response = await signedGet(path, {});
      if (!response.ok) throw new Error(`R2 read failed for ${key}: HTTP ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

export type DriveConfig = { clientId: string; clientSecret: string; refreshToken: string; folderId: string };

export function driveConfigFromEnv(env: Record<string, string | undefined>): DriveConfig | null {
  const clientId = env.GOOGLE_DRIVE_CLIENT_ID;
  const clientSecret = env.GOOGLE_DRIVE_CLIENT_SECRET;
  const refreshToken = env.GOOGLE_DRIVE_REFRESH_TOKEN;
  const folderId = env.GOOGLE_DRIVE_RECEIPTS_FOLDER_ID;
  if (!clientId || !clientSecret || !refreshToken || !folderId) return null;
  return { clientId, clientSecret, refreshToken, folderId };
}

/** The Drive file is named exactly the neutral key; its appProperties repeat it. */
export function driveTarget(config: DriveConfig, fetchFn: FetchFn = fetch): CopyTarget {
  let accessToken: string | null = null;
  async function token(): Promise<string> {
    if (accessToken) return accessToken;
    const response = await fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: config.clientId, client_secret: config.clientSecret, refresh_token: config.refreshToken, grant_type: "refresh_token",
      }),
    });
    if (!response.ok) throw new Error(`Google token refresh failed: HTTP ${response.status}`);
    const data = (await response.json()) as { access_token?: string };
    if (!data.access_token) throw new Error("Google token refresh returned no access token");
    accessToken = data.access_token;
    return accessToken;
  }
  return {
    async list(): Promise<TargetObject[]> {
      const out: TargetObject[] = [];
      let pageToken: string | undefined;
      do {
        const params = new URLSearchParams({
          q: `'${config.folderId.replace(/'/g, "")}' in parents and trashed = false`,
          fields: "nextPageToken,files(name,size,sha256Checksum)",
          pageSize: "1000",
        });
        if (pageToken) params.set("pageToken", pageToken);
        const response = await fetchFn(`https://www.googleapis.com/drive/v3/files?${params}`, {
          headers: { authorization: `Bearer ${await token()}` },
        });
        if (!response.ok) throw new Error(`Drive list failed: HTTP ${response.status}`);
        const data = (await response.json()) as { nextPageToken?: string; files?: { name: string; size?: string; sha256Checksum?: string }[] };
        for (const f of data.files ?? []) out.push({ key: f.name, size: Number(f.size ?? 0), sha256: f.sha256Checksum?.toLowerCase() });
        pageToken = data.nextPageToken;
      } while (pageToken);
      return out;
    },
    async write(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
      const boundary = `receipts-${hex(key).slice(0, 16)}`;
      const meta = JSON.stringify({ name: key, parents: [config.folderId], appProperties: { objectKey: key } });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
        Buffer.from(bytes),
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      const response = await fetchFn("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
        method: "POST",
        headers: { authorization: `Bearer ${await token()}`, "content-type": `multipart/related; boundary=${boundary}` },
        body,
      });
      if (!response.ok) throw new Error(`Drive write failed for ${key}: HTTP ${response.status}`);
    },
  };
}
