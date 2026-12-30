import type { Library, OpView, Preview, Status } from "./types.js";

declare global {
  interface Window {
    __REMARKABLE_ENGINE__?: { url: string };
  }
}

export const engineUrl = (): string =>
  window.__REMARKABLE_ENGINE__?.url ?? (import.meta.env["VITE_ENGINE_URL"] as string | undefined) ?? "http://127.0.0.1:7767";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${engineUrl()}${path}`, init);
  const text = await response.text();
  let body: unknown;
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    throw new Error(`engine returned non-JSON for ${path}`);
  }
  const envelope = body as { ok?: boolean; error?: { code?: string; message?: string } };
  if (!response.ok || envelope.ok === false) {
    throw new Error(envelope.error?.message ?? `engine request failed: ${path} (${response.status})`);
  }
  return body as T;
}

const jsonPost = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const api = {
  health: () => request<{ ok: boolean; mode: string }>("/api/health"),
  status: () => request<{ status: Status }>("/api/status"),
  library: (includeHidden = true) => request<{ library: Library }>(`/api/library?include_hidden=${includeHidden ? "1" : "0"}`),
  ops: () => request<{ ops: OpView[] }>("/api/ops"),
  refresh: (force = false) => request<{ outcome: { changed: boolean; requests: number; itemsAdded: number; durationMs: number; error?: string } }>("/api/refresh", jsonPost({ force })),
  sendPath: (path: string, folder?: string, title?: string) => request<{ op: OpView }>("/api/send", jsonPost({ path, ...(folder === undefined ? {} : { folder }), ...(title === undefined ? {} : { title }) })),
  sendUrl: (url: string, folder?: string) => request<{ op: OpView }>("/api/send", jsonPost({ url, ...(folder === undefined ? {} : { folder }) })),
  upload: async (file: File, folder?: string): Promise<{ op: OpView }> => {
    const params = new URLSearchParams();
    if (folder !== undefined && folder !== "") params.set("folder", folder);
    params.set("title", file.name.replace(/\.pdf$/i, ""));
    const response = await fetch(`${engineUrl()}/api/upload?${params.toString()}`, { method: "POST", body: file, headers: { "Content-Type": "application/pdf" } });
    const body = (await response.json()) as { ok?: boolean; op?: OpView; error?: { message?: string } };
    if (!response.ok || body.op === undefined) throw new Error(body.error?.message ?? "upload failed");
    return { op: body.op };
  },
  advance: (opId: string) => request<{ op: OpView }>(`/api/ops/${opId}/advance`, jsonPost({})),
  retry: (opId: string) => request<{ op: OpView }>(`/api/ops/${opId}/retry`, jsonPost({})),
  convert: (body: { url?: string; html?: string; path?: string; title?: string; page?: string; marginMm?: number; readerMode?: boolean; inspect?: boolean }) =>
    request<{ preview: Preview; pdfUrl: string }>("/api/convert", jsonPost(body)),
  sendPreview: (previewId: string, folder?: string, title?: string) =>
    request<{ op: OpView }>("/api/send", jsonPost({ previewId, ...(folder === undefined ? {} : { folder }), ...(title === undefined ? {} : { title }) })),
  previewPdfUrl: (previewId: string) => `${engineUrl()}/api/previews/${encodeURIComponent(previewId)}/pdf`,
  deviceSync: () => request<{ ok: boolean; newEvents: number }>("/api/device/sync", jsonPost({})),
  deviceOpen: (docId: string) => request<{ ok: boolean }>(`/api/device/open/${docId}`, jsonPost({})),
  verify: (opId: string) => request<{ op: OpView; deviceHoldsPdf: boolean | null }>("/api/verify", jsonPost({ opId })),
  pdfUrl: (itemId: string) => `${engineUrl()}/api/items/${encodeURIComponent(itemId)}/pdf`,
};
