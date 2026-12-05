/**
 * An in-memory Google Drive + OAuth token endpoint behind a fetch function (FE-48 tests). It speaks
 * just the REST calls lib/portal/drive.ts makes, and checks the bearer token on every Drive call.
 */
import { createHash } from "node:crypto";

type DriveFile = { id: string; name: string; mimeType: string; parents: string[]; appProperties: Record<string, string>; bytes: Uint8Array | null; trashed: boolean };

export type FakeDriveOp = "token" | "find_folder" | "create_folder" | "find_file" | "upload" | "get_meta" | "download" | "delete";

export class FakeDrive {
  files = new Map<string, DriveFile>();
  calls: FakeDriveOp[] = [];
  tokensIssued = 0;
  validTokens = new Set<string>();
  /** Ops that answer 500 (one-shot when the value is "once"). */
  fail = new Map<FakeDriveOp, "always" | "once">();
  /** Report this sha256 in metadata instead of the real one (simulates a corrupted copy). */
  corruptSha: string | null = null;
  /** Leave sha256Checksum out of metadata, so the client has to download and hash. */
  omitSha = false;
  private seq = 0;

  expireAllTokens(): void {
    this.validTokens.clear();
  }

  writes(): FakeDriveOp[] {
    return this.calls.filter((c) => c === "create_folder" || c === "upload" || c === "delete");
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}${String(this.seq).padStart(12, "0")}`;
  }

  private shouldFail(op: FakeDriveOp): boolean {
    const mode = this.fail.get(op);
    if (!mode) return false;
    if (mode === "once") this.fail.delete(op);
    return true;
  }

  private meta(f: DriveFile): Record<string, unknown> {
    const out: Record<string, unknown> = { id: f.id, trashed: f.trashed };
    if (f.bytes) {
      out.size = String(f.bytes.byteLength);
      if (!this.omitSha) out.sha256Checksum = this.corruptSha ?? createHash("sha256").update(f.bytes).digest("hex");
    }
    return out;
  }

  fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input);
    const method = (init.method ?? "GET").toUpperCase();
    const j = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    if (url.href === "https://oauth2.googleapis.com/token") {
      this.calls.push("token");
      if (this.shouldFail("token")) return j({ error: "invalid_grant" }, 400);
      const form = new URLSearchParams(String(init.body));
      if (form.get("grant_type") !== "refresh_token" || form.get("refresh_token") !== "refresh-test" || form.get("client_secret") !== "secret-test") {
        return j({ error: "invalid_grant" }, 400);
      }
      this.tokensIssued += 1;
      const token = `access-${this.tokensIssued}`;
      this.validTokens.add(token);
      return j({ access_token: token, expires_in: 3599, token_type: "Bearer" });
    }

    const auth = (init.headers as Record<string, string> | undefined)?.authorization ?? "";
    const authorized = this.validTokens.has(auth.replace(/^Bearer /, ""));

    let op: FakeDriveOp;
    const idMatch = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
    if (url.pathname === "/upload/drive/v3/files") op = "upload";
    else if (url.pathname === "/drive/v3/files" && method === "POST") op = "create_folder";
    else if (url.pathname === "/drive/v3/files" && method === "GET") op = (url.searchParams.get("q") ?? "").includes("google-apps.folder") ? "find_folder" : "find_file";
    else if (idMatch && method === "DELETE") op = "delete";
    else if (idMatch && url.searchParams.get("alt") === "media") op = "download";
    else if (idMatch) op = "get_meta";
    else return j({ error: { status: "NOT_FOUND" } }, 404);
    this.calls.push(op);
    if (!authorized) return j({ error: { status: "UNAUTHENTICATED" } }, 401);
    if (this.shouldFail(op)) return j({ error: { status: "INTERNAL" } }, 500);

    if (op === "find_folder" || op === "find_file") {
      const query = url.searchParams.get("q") ?? "";
      const value = query.match(/value='((?:[^'\\]|\\.)*)'/)?.[1]?.replace(/\\(.)/g, "$1");
      const parent = query.match(/^'((?:[^'\\]|\\.)*)' in parents/)?.[1];
      const key = op === "find_folder" ? "panamericaReceipts" : "objectKey";
      const hits = [...this.files.values()].filter(
        (f) => !f.trashed && f.appProperties[key] === value && (!parent || f.parents.includes(parent)) && (op === "find_folder") === (f.mimeType === "application/vnd.google-apps.folder")
      );
      return j({ files: hits.map((f) => this.meta(f)) });
    }
    if (op === "create_folder") {
      const body = JSON.parse(String(init.body)) as { name: string; mimeType: string; appProperties: Record<string, string> };
      const id = this.nextId("folder");
      this.files.set(id, { id, name: body.name, mimeType: body.mimeType, parents: [], appProperties: body.appProperties, bytes: null, trashed: false });
      return j({ id });
    }
    if (op === "upload") {
      const raw = init.body as Uint8Array;
      const boundary = String((init.headers as Record<string, string>)["content-type"]).split("boundary=")[1];
      const text = Buffer.from(raw).toString("latin1");
      const parts = text.split(`--${boundary}`);
      const metaJson = parts[1].split("\r\n\r\n")[1].replace(/\r\n$/, "");
      const meta = JSON.parse(metaJson) as { name: string; parents: string[]; mimeType: string; appProperties: Record<string, string> };
      const mediaPart = parts[2];
      const start = mediaPart.indexOf("\r\n\r\n") + 4;
      const media = Buffer.from(mediaPart.slice(start, mediaPart.length - 2), "latin1");
      const id = this.nextId("file");
      this.files.set(id, { id, name: meta.name, mimeType: meta.mimeType, parents: meta.parents, appProperties: meta.appProperties, bytes: new Uint8Array(media), trashed: false });
      return j(this.meta(this.files.get(id) as DriveFile));
    }
    const file = this.files.get(decodeURIComponent((idMatch as RegExpMatchArray)[1]));
    if (!file) return j({ error: { status: "NOT_FOUND" } }, 404);
    if (op === "delete") {
      this.files.delete(file.id);
      return new Response(null, { status: 204 });
    }
    if (op === "download") return new Response(file.bytes ? file.bytes.slice() : new Uint8Array(), { status: 200, headers: { "content-type": file.mimeType } });
    return j(this.meta(file));
  };
}

export const DRIVE_TEST_ENV = {
  GOOGLE_DRIVE_CLIENT_ID: "client-test.apps.googleusercontent.com",
  GOOGLE_DRIVE_CLIENT_SECRET: "secret-test",
  GOOGLE_DRIVE_REFRESH_TOKEN: "refresh-test",
};
