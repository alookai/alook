import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const enc = encodeURIComponent
const page = (id: string) => `/api/community/pages/${enc(id)}`

function withSource(sourceMessageId?: string, opts?: Opts): Opts | undefined {
  const trimmed = sourceMessageId?.trim()
  return trimmed ? { ...opts, query: { ...opts?.query, sourceMessageId: trimmed } } : opts
}

type PageDocSaveInput = {
  markdown: string
  title?: string
  themeCss?: string | null
  ifMatch: string
}

type PageStateUpdateInput = {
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
    saveDocRaw: (pageId: string, body: PageDocSaveInput, sourceMessageId?: string, opts?: Opts) =>
      t.fetchRaw(`${page(pageId)}/doc`, {
        ...withSource(sourceMessageId, opts),
        method: "PUT",
        body: JSON.stringify(body),
      }),
    uploadAssetRaw: (pageId: string, file: Blob, sourceMessageId?: string, opts?: Opts) => {
      const headers = new Headers(opts?.headers)
      if (!headers.has("Content-Type")) headers.set("Content-Type", file.type || "application/octet-stream")
      return t.fetchRaw(`${page(pageId)}/assets`, {
        ...withSource(sourceMessageId, opts),
        method: "POST",
        headers,
        body: file,
      })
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
