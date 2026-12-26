import { z } from "zod"
import type { AlookDocPageKind, AlookPageEmbed, CommunityWsEvent } from "@alook/shared"
import { COMMUNITY_CONTRACT_HEADER, COMMUNITY_CONTRACT_VERSION } from "@alook/shared/community-contract"
import { apiFetch } from "@/lib/api/client"
import type { DocHeading, DocNode } from "@alook/shared/doc-markdown-ast"
import { ApiError, CommunityResourceError } from "@/lib/errors"
import { normalizeAllowedOrigin } from "./open-artifact-policy"

const PRODUCTION_PAGE_HOST_ORIGIN = "https://page.alook.ai"

export function resolvePageHostPreconnectOrigin(options?: {
  envOrigin?: string
  hostname?: string
}): string | null {
  const configured = options?.envOrigin ?? process.env.NEXT_PUBLIC_ALOOK_PAGE_ORIGIN
  if (configured) {
    return normalizeAllowedOrigin(configured)
  }
  const hostname = options?.hostname ?? (typeof window !== "undefined" ? window.location.hostname : "")
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.+$/, "")
  if (normalizedHost === "alook.ai" || normalizedHost.endsWith(".alook.ai")) {
    return PRODUCTION_PAGE_HOST_ORIGIN
  }
  return null
}

const ALOOK_PAGE_EMBED_KIND = "alook_page" as const

const AlookPageEmbedSchema = z.object({
  kind: z.literal(ALOOK_PAGE_EMBED_KIND),
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  title: z.string().trim().min(1),
  excerpt: z.string().trim().min(1).max(240).optional(),
})

export type { AlookPageEmbed } from "@alook/shared"

export type AlookPageOpenTarget = AlookPageEmbed & {
  sourceMessageId?: string
}

const DocNodeSchema = z.custom<DocNode>(
  (value) => typeof value === "object" && value !== null && (value as { type?: unknown }).type === "doc",
)

const DocHeadingSchema = z.object({
  id: z.string(),
  level: z.number(),
  text: z.string(),
})

const AlookDocPayloadSchema = z.object({
  id: z.string().trim().min(1),
  type: z.enum(["docs", "slides", "dashboard"]),
  title: z.string().trim().min(1),
  markdown: z.string(),
  themeCss: z.string().optional(),
  doc: DocNodeSchema.optional(),
  headings: z.array(DocHeadingSchema).optional(),
  etag: z.string().trim().min(1),
  excerpt: z.string().optional(),
  updatedAt: z.string().trim().min(1),
  updatedBy: z.string().optional(),
  canEdit: z.boolean(),
  canManageShare: z.boolean(),
})

export type AlookDocPayload = Omit<z.infer<typeof AlookDocPayloadSchema>, "headings"> & {
  headings?: DocHeading[]
}

const AlookDocConflictSnapshotSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  themeCss: z.string().optional(),
  doc: DocNodeSchema.optional(),
  headings: z.array(DocHeadingSchema).optional(),
  etag: z.string(),
  updatedAt: z.string(),
  updatedBy: z.string().optional(),
})

const UploadPageAssetResponseSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  contentType: z.string().min(1),
  size: z.number(),
  url: z.string().min(1),
})

export type AlookDocConflictSnapshot = Omit<z.infer<typeof AlookDocConflictSnapshotSchema>, "headings"> & {
  headings?: DocHeading[]
}

export class AlookDocConflictError extends Error {
  readonly status = 409
  readonly code = "DOC_ETAG_CONFLICT" as const
  readonly current?: AlookDocConflictSnapshot

  constructor(message: string, current?: AlookDocConflictSnapshot) {
    super(message)
    this.name = "AlookDocConflictError"
    this.current = current
  }
}

const PageViewerTokenResponseSchema = z.object({
  embedUrl: z.string().trim().min(1),
  directUrl: z.string().trim().min(1).optional(),
  staticDirect: z.boolean().optional(),
  contentVersion: z.string().optional(),
  contentOrigin: z.string().trim().min(1).optional(),
  allowedOrigins: z.array(z.string()),
  expiresAt: z.string().trim().min(1),
  canManageShare: z.boolean().optional(),
  canWrite: z.boolean().optional(),
  canSend: z.boolean().optional(),
  botName: z.string().nullable().optional(),
})

export type PageViewerTokenResponse = z.infer<typeof PageViewerTokenResponseSchema>

export const PAGE_VIEWER_PREFETCH_TTL_MS = 30_000

const PageShareStateSchema = z.object({
  canManage: z.boolean(),
  publicAccess: z.boolean(),
  shareUrl: z.string().nullable(),
})

export type PageShareState = z.infer<typeof PageShareStateSchema>

export function extractAlookPagesFromEmbeds(
  embeds: readonly unknown[] | undefined,
): { pages: AlookPageEmbed[]; otherEmbeds: unknown[] } {
  if (!embeds || embeds.length === 0) return { pages: [], otherEmbeds: [] }
  const pages: AlookPageEmbed[] = []
  const otherEmbeds: unknown[] = []
  const seenIds = new Set<string>()
  for (const entry of embeds) {
    if (
      typeof entry === "object"
      && entry !== null
      && (entry as { kind?: unknown }).kind === ALOOK_PAGE_EMBED_KIND
    ) {
      const parsed = AlookPageEmbedSchema.safeParse(entry)
      if (parsed.success && !seenIds.has(parsed.data.id)) {
        seenIds.add(parsed.data.id)
        pages.push(parsed.data)
      }
      continue
    }
    otherEmbeds.push(entry)
  }
  return { pages, otherEmbeds }
}

function pageQuerySuffix(sourceMessageId?: string): string {
  const trimmed = sourceMessageId?.trim()
  return trimmed ? `?sourceMessageId=${encodeURIComponent(trimmed)}` : ""
}

export function buildPageCoverUrl(pageId: string, sourceMessageId?: string): string {
  return `/api/community/pages/${encodeURIComponent(pageId)}/cover${pageQuerySuffix(sourceMessageId)}`
}

export async function fetchPageViewerToken(
  pageId: string,
  options?: { signal?: AbortSignal; sourceMessageId?: string },
): Promise<PageViewerTokenResponse> {
  const sourceMessageId = options?.sourceMessageId?.trim()
  const data = await apiFetch<unknown>(
    `/api/community/pages/${encodeURIComponent(pageId)}/viewer-token`,
    {
      method: "POST",
      ...(sourceMessageId ? { body: JSON.stringify({ sourceMessageId }) } : {}),
      signal: options?.signal,
    },
  )
  return PageViewerTokenResponseSchema.parse(data)
}

export async function fetchPageShareState(
  pageId: string,
  options?: { signal?: AbortSignal },
): Promise<PageShareState> {
  const data = await apiFetch<unknown>(
    `/api/community/pages/${encodeURIComponent(pageId)}/share`,
    { method: "GET", signal: options?.signal },
  )
  return PageShareStateSchema.parse(data)
}

export async function updatePageShareState(
  pageId: string,
  publicAccess: boolean,
  options?: { signal?: AbortSignal },
): Promise<PageShareState> {
  const data = await apiFetch<unknown>(
    `/api/community/pages/${encodeURIComponent(pageId)}/share`,
    {
      method: "PATCH",
      body: JSON.stringify({ publicAccess }),
      signal: options?.signal,
    },
  )
  return PageShareStateSchema.parse(data)
}

type PageStateEvent = Extract<CommunityWsEvent, { type: "community:page.state_updated" }>
const pageStateListeners = new Set<(event: PageStateEvent | null) => void>()

export function subscribePageStateUpdated(listener: (event: PageStateEvent | null) => void): () => void {
  pageStateListeners.add(listener)
  return () => { pageStateListeners.delete(listener) }
}

export function emitPageStateUpdated(event: PageStateEvent | null): void {
  pageStateListeners.forEach((fn) => {
    try { fn(event) } catch {}
  })
}

export type PageViewerErrorKind = "unauthenticated" | "revoked" | "unavailable" | "error"

export function classifyPageViewerError(error: unknown): {
  kind: PageViewerErrorKind
  title: string
  description: string
  retryable: boolean
} {
  const status = error instanceof ApiError || error instanceof CommunityResourceError
    ? error.status
    : undefined
  if (status === 401) {
    return {
      kind: "unauthenticated",
      title: "Sign in required",
      description: "Sign in to your Alook account to open this page.",
      retryable: false,
    }
  }
  if (status === 403 || status === 404 || status === 410) {
    return {
      kind: "revoked",
      title: "Access unavailable",
      description: "This page was deleted or you no longer have access to its conversation.",
      retryable: false,
    }
  }
  if (status === 503) {
    return {
      kind: "unavailable",
      title: "Page host unavailable",
      description: "The page host is temporarily unavailable. Try again shortly.",
      retryable: true,
    }
  }
  return {
    kind: "error",
    title: "Could not open page",
    description: error instanceof Error && error.message ? error.message : "Something went wrong while opening this page.",
    retryable: true,
  }
}

export async function fetchDocContent(
  pageId: string,
  options?: { signal?: AbortSignal; sourceMessageId?: string; ifNoneMatch?: string; fallback?: AlookDocPayload },
): Promise<AlookDocPayload> {
  const etag = options?.ifNoneMatch?.trim()
  const headers = etag
    ? { "If-None-Match": etag.startsWith('"') || etag.startsWith('W/"') ? etag : `"${etag}"` }
    : undefined
  try {
    const data = await apiFetch<unknown>(
      `/api/community/pages/${encodeURIComponent(pageId)}/doc${pageQuerySuffix(options?.sourceMessageId)}`,
      { method: "GET", ...(headers ? { headers } : {}), signal: options?.signal },
    )
    return AlookDocPayloadSchema.parse(data)
  } catch (err) {
    if (err instanceof ApiError && err.status === 304 && options?.fallback) return options.fallback
    throw err
  }
}

export async function saveDocContent(
  pageId: string,
  input: {
    markdown: string
    title?: string
    themeCss?: string | null
    ifMatch: string
    sourceMessageId?: string
    signal?: AbortSignal
  },
): Promise<AlookDocPayload> {
  const sourceMessageId = input.sourceMessageId?.trim()
  const response = await fetch(`/api/community/pages/${encodeURIComponent(pageId)}/doc${pageQuerySuffix(sourceMessageId)}`, {
    method: "PUT",
    cache: "no-store",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
    body: JSON.stringify({
      markdown: input.markdown,
      ...(input.title ? { title: input.title } : {}),
      ...(input.themeCss !== undefined ? { themeCss: input.themeCss } : {}),
      ifMatch: input.ifMatch,
    }),
    signal: input.signal,
  })
  const raw = await response.json().catch(() => null) as Record<string, unknown> | null
  if (response.status === 409) {
    const wrappedError = raw && typeof raw.error === "object" && raw.error !== null
      ? raw.error as Record<string, unknown>
      : null
    const errorCode = typeof raw?.code === "string"
      ? raw.code
      : (typeof wrappedError?.code === "string" ? wrappedError.code : "")
    if (errorCode === "DOC_ETAG_CONFLICT" || errorCode === "idempotency_conflict") {
      const parsedSnapshot = AlookDocConflictSnapshotSchema.safeParse(raw?.current)
      let currentSnapshot: AlookDocConflictSnapshot | undefined = parsedSnapshot.success
        ? parsedSnapshot.data
        : undefined
      if (!currentSnapshot) {
        try {
          const latest = await fetchDocContent(pageId, {
            signal: input.signal,
            sourceMessageId,
          })
          currentSnapshot = {
            title: latest.title,
            markdown: latest.markdown,
            ...(latest.themeCss ? { themeCss: latest.themeCss } : {}),
            ...(latest.doc ? { doc: latest.doc } : {}),
            ...(latest.headings ? { headings: latest.headings } : {}),
            etag: latest.etag,
            updatedAt: latest.updatedAt,
            ...(latest.updatedBy ? { updatedBy: latest.updatedBy } : {}),
          }
        } catch {
          currentSnapshot = undefined
        }
      }
      const message = typeof raw?.error === "string"
        ? raw.error
        : (typeof wrappedError?.message === "string" ? wrappedError.message : "Doc was modified by another writer")
      throw new AlookDocConflictError(message, currentSnapshot)
    }
  }
  if (!response.ok) {
    const wrappedError = raw && typeof raw.error === "object" && raw.error !== null
      ? raw.error as Record<string, unknown>
      : null
    const message = typeof raw?.error === "string"
      ? raw.error
      : (typeof wrappedError?.message === "string" ? wrappedError.message : `Failed to save doc (${response.status})`)
    throw new ApiError(message, response.status)
  }
  return AlookDocPayloadSchema.parse(raw)
}

export async function uploadPageAsset(
  pageId: string,
  file: Blob,
  options?: { sourceMessageId?: string; signal?: AbortSignal },
): Promise<z.infer<typeof UploadPageAssetResponseSchema>> {
  const response = await fetch(`/api/community/pages/${encodeURIComponent(pageId)}/assets${pageQuerySuffix(options?.sourceMessageId)}`, {
    method: "POST",
    cache: "no-store",
    credentials: "include",
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      [COMMUNITY_CONTRACT_HEADER]: String(COMMUNITY_CONTRACT_VERSION),
    },
    body: file,
    signal: options?.signal,
  })
  const raw = await response.json().catch(() => null) as Record<string, unknown> | null
  if (!response.ok) {
    const msg = typeof raw?.error === "string" ? raw.error : `Failed to upload image (${response.status})`
    throw new ApiError(msg, response.status)
  }
  return UploadPageAssetResponseSchema.parse(raw)
}

export function describePageType(type?: string): {
  kind: "page" | AlookDocPageKind
  label: string
} {
  if (type === "docs") {
    return { kind: "docs", label: "Doc" }
  }
  if (type === "slides") {
    return { kind: "slides", label: "Slides" }
  }
  if (type === "dashboard") {
    return { kind: "dashboard", label: "Dashboard" }
  }
  return { kind: "page", label: "Page" }
}
