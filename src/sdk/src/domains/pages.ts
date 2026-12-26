import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const page = (id: string) => `/api/community/pages/${enc(id)}`
const sourceQuery = (sourceMessageId?: string) => {
  const trimmed = sourceMessageId?.trim()
  return trimmed ? { sourceMessageId: trimmed } : undefined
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

    getDoc: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) => {
      const query = sourceQuery(sourceMessageId)
      return t.get<T>(`${page(pageId)}/doc`, query ? { ...opts, query } : opts)
    },
    saveDocRaw: (pageId: string, body: Record<string, unknown>, sourceMessageId?: string, opts?: Opts) => {
      const query = sourceQuery(sourceMessageId)
      return t.fetchRaw(`${page(pageId)}/doc`, {
        ...opts,
        ...(query ? { query } : {}),
        method: "PUT",
        body: JSON.stringify(body),
      })
    },
    uploadAssetRaw: (pageId: string, file: Blob, sourceMessageId?: string, opts?: Opts) => {
      const query = sourceQuery(sourceMessageId)
      const headers = new Headers(opts?.headers)
      if (!headers.has("Content-Type")) headers.set("Content-Type", file.type || "application/octet-stream")
      return t.fetchRaw(`${page(pageId)}/assets`, {
        ...opts,
        ...(query ? { query } : {}),
        method: "POST",
        headers,
        body: file,
      })
    },

    getState: <T = unknown>(pageId: string, sourceMessageId?: string, opts?: Opts) => {
      const query = sourceQuery(sourceMessageId)
      return t.get<T>(`${page(pageId)}/state`, query ? { ...opts, query } : opts)
    },
    updateState: <T = unknown>(
      pageId: string,
      body: Record<string, unknown>,
      sourceMessageId?: string,
      opts?: Opts,
    ) => {
      const query = sourceQuery(sourceMessageId)
      return t.put<T>(`${page(pageId)}/state`, body, query ? { ...opts, query } : opts)
    },
    send: (pageId: string, text: string, sourceMessageId?: string, opts?: Opts) => {
      const query = sourceQuery(sourceMessageId)
      return t.post<void>(`${page(pageId)}/send`, { text }, query ? { ...opts, query } : opts)
    },
  }
}

export type AlookPagesDomain = ReturnType<typeof createPagesDomain>
