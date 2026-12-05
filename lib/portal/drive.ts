/**
 * Google Drive REST client for receipts (FE-48). Plain fetch, no SDK, so it runs in Pages Functions,
 * a Worker and Node alike. Narrowest scope: drive.file, which only reaches files and folders this
 * app created. Nothing is ever shared: no permissions call exists here, and bytes are only read
 * server-side and streamed through the auth-gated portal route.
 *
 * Auth: a long-lived refresh token (captured once by scripts/drive-oauth-device.ts) is exchanged
 * for a short access token, cached until a minute before it expires and refreshed once on a 401.
 * Client id, client secret and refresh token come from env/secrets only.
 */

export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code";
const FILES_URL = "https://www.googleapis.com/drive/v3/files";
const UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size,sha256Checksum";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** The folder this app creates for itself on first use, marked so it is found again. */
export const RECEIPTS_FOLDER_NAME = "Panamerica receipts (portal archive)";
const FOLDER_MARK = { key: "panamericaReceipts", value: "1" };

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export type DriveConfig = {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Optional fixed folder id. Unset means find or create the app's own folder. */
  folderId?: string;
};

export type DriveEnv = {
  GOOGLE_DRIVE_CLIENT_ID?: string;
  GOOGLE_DRIVE_CLIENT_SECRET?: string;
  GOOGLE_DRIVE_REFRESH_TOKEN?: string;
  GOOGLE_DRIVE_RECEIPTS_FOLDER_ID?: string;
};

/** null when any of the three required values is missing or blank. */
export function driveConfigFromEnv(env: DriveEnv): DriveConfig | null {
  const clientId = (env.GOOGLE_DRIVE_CLIENT_ID ?? "").trim();
  const clientSecret = (env.GOOGLE_DRIVE_CLIENT_SECRET ?? "").trim();
  const refreshToken = (env.GOOGLE_DRIVE_REFRESH_TOKEN ?? "").trim();
  if (!clientId || !clientSecret || !refreshToken) return null;
  const folderId = (env.GOOGLE_DRIVE_RECEIPTS_FOLDER_ID ?? "").trim();
  return { clientId, clientSecret, refreshToken, folderId: folderId || undefined };
}

/** A Drive or token failure. `status` is the HTTP status (0 for a network error). Never holds a token. */
export class DriveError extends Error {
  constructor(
    readonly step: string,
    readonly status: number,
    detail = ""
  ) {
    super(`drive ${step} failed (${status})${detail ? `: ${detail}` : ""}`);
    this.name = "DriveError";
  }
}

export type DriveFileMeta = { id: string; size: number | null; sha256: string | null; trashed?: boolean };

function q(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function toMeta(raw: { id?: string; size?: string | number; sha256Checksum?: string; trashed?: boolean }): DriveFileMeta {
  return {
    id: String(raw.id ?? ""),
    size: raw.size === undefined || raw.size === null ? null : Number(raw.size),
    sha256: raw.sha256Checksum ? String(raw.sha256Checksum).toLowerCase() : null,
    trashed: raw.trashed,
  };
}

/** Short, safe error detail: Google's error reason only, never a body that could echo input. */
async function reason(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string | { status?: string; message?: string } };
    if (typeof body.error === "string") return body.error;
    return body.error?.status ?? "";
  } catch {
    return "";
  }
}

export class DriveClient {
  private token: { value: string; expiresAt: number } | null = null;
  private folder: string | null;
  /** Counts token refreshes; tests read it. */
  refreshCount = 0;

  constructor(
    private readonly config: DriveConfig,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
    private readonly now: () => number = () => Date.now()
  ) {
    this.folder = config.folderId ?? null;
  }

  private async accessToken(force = false): Promise<string> {
    if (!force && this.token && this.now() < this.token.expiresAt) return this.token.value;
    let res: Response;
    try {
      res = await this.fetchFn(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          refresh_token: this.config.refreshToken,
          grant_type: "refresh_token",
        }).toString(),
      });
    } catch {
      throw new DriveError("token", 0);
    }
    if (!res.ok) throw new DriveError("token", res.status, await reason(res));
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new DriveError("token", res.status, "no access_token");
    this.refreshCount += 1;
    const lifetime = Math.max(0, Number(body.expires_in ?? 3600) - 60) * 1000;
    this.token = { value: body.access_token, expiresAt: this.now() + lifetime };
    return body.access_token;
  }

  /** One authorized call; a 401 refreshes the token once and retries. */
  private async call(step: string, url: string, init: RequestInit = {}, okStatuses: number[] = []): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken(attempt > 0);
      let res: Response;
      try {
        res = await this.fetchFn(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } });
      } catch {
        throw new DriveError(step, 0);
      }
      if (res.status === 401 && attempt === 0) {
        await res.body?.cancel().catch(() => undefined);
        continue;
      }
      if (res.ok || okStatuses.includes(res.status)) return res;
      throw new DriveError(step, res.status, await reason(res));
    }
    throw new DriveError(step, 401);
  }

  /** The receipts folder id. Finds the app's own folder, or creates it unless `create` is false. */
  async ensureFolder(create = true): Promise<string | null> {
    if (this.folder) return this.folder;
    const query = `mimeType='${FOLDER_MIME}' and appProperties has { key='${FOLDER_MARK.key}' and value='${FOLDER_MARK.value}' } and trashed=false`;
    const res = await this.call("find_folder", `${FILES_URL}?q=${encodeURIComponent(query)}&fields=files(id)&spaces=drive&pageSize=10`);
    const found = ((await res.json()) as { files?: { id: string }[] }).files ?? [];
    if (found.length > 0) {
      this.folder = found[0].id;
      return this.folder;
    }
    if (!create) return null;
    const made = await this.call("create_folder", `${FILES_URL}?fields=id`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: RECEIPTS_FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { [FOLDER_MARK.key]: FOLDER_MARK.value } }),
    });
    this.folder = ((await made.json()) as { id: string }).id;
    return this.folder;
  }

  /** The app's copy of a neutral object key, or null. Never creates the folder. */
  async findByKey(objectKey: string): Promise<DriveFileMeta | null> {
    const folder = await this.ensureFolder(false);
    if (!folder) return null;
    const query = `'${q(folder)}' in parents and appProperties has { key='objectKey' and value='${q(objectKey)}' } and trashed=false`;
    const res = await this.call("find_file", `${FILES_URL}?q=${encodeURIComponent(query)}&fields=files(id,size,sha256Checksum)&spaces=drive&pageSize=10`);
    const files = ((await res.json()) as { files?: Record<string, string>[] }).files ?? [];
    return files.length ? toMeta(files[0]) : null;
  }

  /** Uploads bytes under the neutral key (Drive name is the key, not the person's file name). */
  async upload(objectKey: string, bytes: Uint8Array, contentType: string): Promise<DriveFileMeta> {
    const folder = await this.ensureFolder(true);
    const boundary = `pa${crypto.randomUUID().replace(/-/g, "")}`;
    const metadata = JSON.stringify({
      name: objectKey.replace(/\//g, "_"),
      parents: [folder],
      mimeType: contentType,
      appProperties: { objectKey },
    });
    const enc = new TextEncoder();
    const head = enc.encode(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\ncontent-type: ${contentType}\r\n\r\n`);
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(head.length + bytes.length + tail.length);
    body.set(head, 0);
    body.set(bytes, head.length);
    body.set(tail, head.length + bytes.length);
    const res = await this.call("upload", UPLOAD_URL, {
      method: "POST",
      headers: { "content-type": `multipart/related; boundary=${boundary}` },
      body,
    });
    return toMeta(await res.json());
  }

  async getMeta(fileId: string): Promise<DriveFileMeta | null> {
    const res = await this.call("get_meta", `${FILES_URL}/${encodeURIComponent(fileId)}?fields=id,size,sha256Checksum,trashed`, {}, [404]);
    if (res.status === 404) return null;
    return toMeta(await res.json());
  }

  /** The file bytes as a stream, or null when Drive has no such file (404). */
  async download(fileId: string): Promise<Response | null> {
    const res = await this.call("download", `${FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, {}, [404]);
    if (res.status === 404) return null;
    return res;
  }

  /** Deletes permanently. A file that is already gone counts as deleted. */
  async delete(fileId: string): Promise<void> {
    await this.call("delete", `${FILES_URL}/${encodeURIComponent(fileId)}`, { method: "DELETE" }, [404]);
  }
}

// ---------------------------------------------------------------------------------------------
// One-time consent (scripts/drive-oauth-device.ts). Google's device flow supports drive.file, so
// the person approving only opens a short URL, types a code and clicks Allow. No redirect URI, no
// local server, no route on the portal.
// ---------------------------------------------------------------------------------------------

export type DeviceCode = { deviceCode: string; userCode: string; verificationUrl: string; interval: number; expiresIn: number };

export async function requestDeviceCode(clientId: string, fetchFn: FetchFn = (i, n) => fetch(i, n)): Promise<DeviceCode> {
  const res = await fetchFn(GOOGLE_DEVICE_CODE_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: clientId, scope: DRIVE_SCOPE }).toString(),
  });
  if (!res.ok) throw new DriveError("device_code", res.status, await reason(res));
  const body = (await res.json()) as { device_code: string; user_code: string; verification_url: string; interval?: number; expires_in?: number };
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    verificationUrl: body.verification_url,
    interval: Number(body.interval ?? 5),
    expiresIn: Number(body.expires_in ?? 1800),
  };
}

/**
 * Polls until the person clicks Allow (or Deny, or the code expires). Returns the refresh token.
 * Fails if Google did not grant drive.file, or granted anything wider.
 */
export async function pollDeviceToken(
  client: { clientId: string; clientSecret: string },
  code: DeviceCode,
  fetchFn: FetchFn = (i, n) => fetch(i, n),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => number = () => Date.now()
): Promise<string> {
  let interval = code.interval;
  const deadline = now() + code.expiresIn * 1000;
  while (now() < deadline) {
    await sleep(interval * 1000);
    const res = await fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.clientId,
        client_secret: client.clientSecret,
        device_code: code.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }).toString(),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; refresh_token?: string; scope?: string };
    if (res.ok && body.refresh_token) {
      const scopes = (body.scope ?? "").split(/\s+/).filter(Boolean);
      if (!scopes.includes(DRIVE_SCOPE)) throw new DriveError("device_token", res.status, "drive.file not granted");
      const wider = scopes.filter((s) => s.startsWith("https://www.googleapis.com/auth/drive") && s !== DRIVE_SCOPE);
      if (wider.length) throw new DriveError("device_token", res.status, "wider Drive scope granted");
      return body.refresh_token;
    }
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5;
      continue;
    }
    throw new DriveError("device_token", res.status, body.error ?? "no refresh_token");
  }
  throw new DriveError("device_token", 0, "expired_token");
}
