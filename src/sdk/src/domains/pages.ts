import { AlookApiError } from "../errors"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const page = (id: string) => `/api/community/pages/${enc(id)}`

function withSource(sourceMessageId?: string, opts?: Opts): Opts | undefined {
  const trimmed = sourceMessageId?.trim()
  return trimmed ? { ...opts, query: { ...opts?.query, sourceMessageId: trimmed } } : opts
}

function extractPageError(raw: Record<string, unknown> | null, fallback: string) {
  const wrapped = raw && typeof raw.error === "object" && raw.error !== null
    ? raw.error as Record<string, unknown>
    : null
  const code = typeof raw?.code === "string"
    ? raw.code
    : (typeof wrapped?.code === "string" ? wrapped.code : "")
  const message = typeof raw?.error === "string"
    ? raw.error
    : (typeof wrapped?.message === "string" ? wrapped.message : fallback)
  return { code, message }
}

export type PageDocSaveInput = {
  markdown: string
  title?: string
  themeCss?: string | null
  ifMatch: string
}

export type PageDocSaveResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; conflict: true; message: string; current?: unknown }

export type PageStateUpdateInput = {
  baseVersion: number
  replace?: boolean
  state?: Record<string, unknown>
  patch?: Record<string, unknown>
}

export function createPagesDomain(t: AlookTransport) {
  return {
    getViewerToken: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) => {
      const trimmed = sourceMessageId?.trim()
      return t.post<T>(`${page(pageId)}/viewer-token`, trimmed ? { sourceMessageId: trimmed } : undefined, opts)
    },
    getShare: <T = unknown>(pageId: string, opts?: Opts) => t.get<T>(`${page(pageId)}/share`, opts),
    updateShare: <T = unknown>(pageId: string, publicAccess: boolean, opts?: Opts) =>
      t.patch<T>(`${page(pageId)}/share`, { publicAccess }, opts),

    getDoc: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) =>
      t.get<T>(`${page(pageId)}/doc`, withSource(sourceMessageId, opts)),
    saveDoc: async <T = unknown>(
      pageId: string,
      body: PageDocSaveInput,
      sourceMessageId?: string,
      opts?: Opts,
    ): Promise<PageDocSaveResult<T>> => {
      const response = await t.fetchRaw(`${page(pageId)}/doc`, {
        ...withSource(sourceMessageId, opts),
        method: "PUT",
        body: JSON.stringify(body),
      })
      const raw = await response.json().catch(() => null) as Record<string, unknown> | null
      if (response.status === 409) {
        const { code, message } = extractPageError(raw, "Doc was modified by another writer")
        if (code === "DOC_ETAG_CONFLICT" || code === "idempotency_conflict") {
          return { ok: false, conflict: true, message, current: raw?.current }
        }
      }
      if (!response.ok) {
        const { message } = extractPageError(raw, `Failed to save doc (${response.status})`)
        throw new AlookApiError(message, response.status)
      }
      return { ok: true, data: raw as T }
    },
    uploadAsset: async <T = unknown>(
      pageId: string,
      file: Blob,
      sourceMessageId?: string,
      opts?: Opts,
    ): Promise<T> => {
      const headers = new Headers(opts?.headers)
      if (!headers.has("Content-Type")) headers.set("Content-Type", file.type || "application/octet-stream")
      const response = await t.fetchRaw(`${page(pageId)}/assets`, {
        ...withSource(sourceMessageId, opts),
        method: "POST",
        headers,
        body: file,
      })
      const raw = await response.json().catch(() => null) as Record<string, unknown> | null
      if (!response.ok) {
        const { message } = extractPageError(raw, `Failed to upload image (${response.status})`)
        throw new AlookApiError(message, response.status)
      }
      return raw as T
    },

    getState: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) =>
      t.get<T>(`${page(pageId)}/state`, withSource(sourceMessageId, opts)),
    updateState: <T = unknown>(
      pageId: string,
      body: PageStateUpdateInput,
      sourceMessageId?: string,
      opts?: Opts,
    ) => t.put<T>(`${page(pageId)}/state`, body, withSource(sourceMessageId, opts)),
    send: (pageId: string, text: string, sourceMessageId?: string, opts?: Opts) =>
      t.post<void>(`${page(pageId)}/send`, { text }, withSource(sourceMessageId, opts)),
  }
}

export type AlookPagesDomain = ReturnType<typeof createPagesDomain>
