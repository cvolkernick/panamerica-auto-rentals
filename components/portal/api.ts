import type { PortalErrorJson } from "@/lib/portal/types";
import { currentPreviewOwnerId, previewApiPath } from "@/lib/portal/view-as-owner-client";

export type PortalResult<T> = {
  ok: boolean;
  status: number;
  data: T | null;
  error: PortalErrorJson | null;
  network: boolean;
};

let csrfToken = "";

export function setPortalCsrf(token: string) {
  csrfToken = token;
}

function rememberCsrf(data: unknown) {
  if (!data || typeof data !== "object" || !("csrfToken" in data)) return;
  const token = (data as { csrfToken?: unknown }).csrfToken;
  if (typeof token === "string") csrfToken = token;
}

/** While an admin previews an owner (/owner/?ownerId=), owner reads carry that ownerId. */
function previewReadPath(path: string): string {
  return previewApiPath(path, currentPreviewOwnerId());
}

/** While previewing, owner mutations are refused in the browser before any request is sent. */
function previewBlocksWrite(): boolean {
  return currentPreviewOwnerId() !== null;
}

function previewReadOnlyResult<T>(): PortalResult<T> {
  return {
    ok: false,
    status: 403,
    data: null,
    error: { error: "forbidden", reason: "view_as_read_only" } as PortalErrorJson,
    network: false,
  };
}

export async function portalUpload<T>(
  path: string,
  form: FormData,
  method: "POST" | "PUT" = "POST"
): Promise<PortalResult<T>> {
  if (previewBlocksWrite()) return previewReadOnlyResult<T>();
  const headers: Record<string, string> = { accept: "application/json" };
  if (csrfToken) headers["x-csrf-token"] = csrfToken;
  try {
    const response = await fetch(path, {
      method,
      headers,
      body: form,
      cache: "no-store",
      credentials: "same-origin",
    });
    const data = (await response.json().catch(() => null)) as T | PortalErrorJson | null;
    if (response.status === 401) csrfToken = "";
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        data: null,
        error: data && typeof data === "object" ? (data as PortalErrorJson) : null,
        network: false,
      };
    }
    rememberCsrf(data);
    return { ok: true, status: response.status, data: data as T, error: null, network: false };
  } catch {
    return { ok: false, status: 0, data: null, error: null, network: true };
  }
}

export async function portalRequest<T>(
  path: string,
  init?: { method?: string; body?: unknown }
): Promise<PortalResult<T>> {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD" && previewBlocksWrite() && !path.startsWith("/api/portal/logout")) {
    return previewReadOnlyResult<T>();
  }
  if (method === "GET" || method === "HEAD") path = previewReadPath(path);
  const headers: Record<string, string> = { accept: "application/json" };
  if (init?.body !== undefined) headers["content-type"] = "application/json";
  if (method !== "GET" && method !== "HEAD" && csrfToken) {
    headers["x-csrf-token"] = csrfToken;
  }
  try {
    const response = await fetch(path, {
      method,
      headers,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      cache: "no-store",
      credentials: "same-origin",
    });
    const data = (await response.json().catch(() => null)) as
      | T
      | PortalErrorJson
      | null;
    if (response.status === 401) csrfToken = "";
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        data: null,
        error: data && typeof data === "object" ? (data as PortalErrorJson) : null,
        network: false,
      };
    }
    rememberCsrf(data);
    return {
      ok: true,
      status: response.status,
      data: data as T,
      error: null,
      network: false,
    };
  } catch {
    return { ok: false, status: 0, data: null, error: null, network: true };
  }
}
