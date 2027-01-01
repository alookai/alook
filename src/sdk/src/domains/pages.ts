import { AlookApiError } from "../errors"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const page = (id: string) => `/api/community/pages/${enc(id)}`
const SAFE_PAGE_ASSET_PATH_RE =
  /^(?!.*\.\.)[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*){0,3}$/

function encodeAssetPath(assetPath: string): string {
  if (assetPath.length > 200 || !SAFE_PAGE_ASSET_PATH_RE.test(assetPath)) {
    throw new Error(`Invalid page asset path: ${assetPath}`)
  }
  return assetPath.split("/").map(enc).join("/")
}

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

export type PageListParams = { type?: string; limit?: number; cursor?: string; includeExcerpt?: boolean }
export type PageAssetUploadOptions = { path?: string; filename?: string; sourceMessageId?: string; ifMatch?: string }

export type PageDocSaveInput = {
  markdown: string
  title?: string
  themeCss?: string | null
  ifMatch: string
}

export type PageDocSaveResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; conflict: true; message: string; current?: unknown }

export function createPagesDomain(t: AlookTransport) {
  return {
    list: <T = unknown>(params?: PageListParams, opts?: Opts) => t.get<T>("/api/community/pages", {
      ...opts,
      query: {
        ...opts?.query,
        ...(params?.type !== undefined ? { type: params.type } : {}),
        ...(params?.limit !== undefined ? { limit: params.limit } : {}),
        ...(params?.cursor !== undefined ? { cursor: params.cursor } : {}),
        ...(params?.includeExcerpt ? { includeExcerpt: "1" } : {}),
      },
    }),
    getViewerToken: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) => {
      const trimmed = sourceMessageId?.trim()
      return t.post<T>(`${page(pageId)}/viewer-token`, trimmed ? { sourceMessageId: trimmed } : undefined, opts)
    },
    getShare: <T = unknown>(pageId: string, opts?: Opts) => t.get<T>(`${page(pageId)}/share`, opts),
    updateShare: <T = unknown>(pageId: string, publicAccess: boolean, opts?: Opts) =>
      t.patch<T>(`${page(pageId)}/share`, { publicAccess }, opts),
    listWriters: <T = unknown>(pageId: string, opts?: Opts) =>
      t.get<T>(`${page(pageId)}/writers`, opts),
    grantWriter: <T = unknown>(pageId: string, handle: string, opts?: Opts) =>
      t.post<T>(`${page(pageId)}/writers`, { handle }, opts),
    revokeWriter: <T = unknown>(pageId: string, userId: string, opts?: Opts) =>
      t.delete<T>(`${page(pageId)}/writers/${enc(userId)}`, opts),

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
    listAssets: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) =>
      t.get<T>(`${page(pageId)}/assets`, withSource(sourceMessageId, opts)),
    uploadAsset: async <T = unknown>(
      pageId: string,
      file: Blob,
      sourceOrOptions?: string | PageAssetUploadOptions,
      opts?: Opts,
    ): Promise<T> => {
      const isOptsObj = typeof sourceOrOptions === "object" && sourceOrOptions !== null
      const sourceMessageId = isOptsObj ? sourceOrOptions.sourceMessageId : sourceOrOptions
      const assetPath = isOptsObj ? sourceOrOptions.path : undefined
      let body: BodyInit
      const headers = new Headers(opts?.headers)
      if (assetPath !== undefined) {
        const form = new FormData()
        const uploadName =
          (isOptsObj && sourceOrOptions.filename)
          || ("name" in file && typeof (file as File).name === "string" && (file as File).name)
          || assetPath.split("/").pop()
          || "file"
        form.append("file", file, uploadName)
        form.append("path", assetPath)
        if (isOptsObj && sourceOrOptions.ifMatch !== undefined) form.append("ifMatch", sourceOrOptions.ifMatch)
        headers.delete("Content-Type")
        body = form
      } else {
        if (!headers.has("Content-Type")) headers.set("Content-Type", file.type || "application/octet-stream")
        body = file
      }
      const response = await t.fetchRaw(`${page(pageId)}/assets`, {
        ...withSource(sourceMessageId, opts),
        method: "POST",
        headers,
        body,
      })
      const raw = await response.json().catch(() => null) as Record<string, unknown> | null
      if (!response.ok) {
        const fallback = assetPath !== undefined
          ? `Failed to upload asset (${response.status})`
          : `Failed to upload image (${response.status})`
        const { message } = extractPageError(raw, fallback)
        throw new AlookApiError(message, response.status)
      }
      return raw as T
    },
    deleteAsset: <T = unknown>(pageId: string, assetPath: string, sourceMessageId?: string, opts?: Opts) =>
      t.delete<T>(`${page(pageId)}/assets/${encodeAssetPath(assetPath)}`, withSource(sourceMessageId, opts)),

    send: (pageId: string, text: string, sourceMessageId?: string, opts?: Opts) =>
      t.post<void>(`${page(pageId)}/send`, { text }, withSource(sourceMessageId, opts)),
  }
}

export type AlookPagesDomain = ReturnType<typeof createPagesDomain>
