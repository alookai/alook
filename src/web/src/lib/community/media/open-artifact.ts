import { community_pages_artifact_access_desc } from "#paraglide/messages/community_pages_artifact_access_desc"
import { community_pages_artifact_access_title } from "#paraglide/messages/community_pages_artifact_access_title"
import { community_pages_artifact_open_error_desc } from "#paraglide/messages/community_pages_artifact_open_error_desc"
import {
  community_pages_artifact_open_error_title,
} from "#paraglide/messages/community_pages_artifact_open_error_title"
import { community_pages_artifact_signin_desc } from "#paraglide/messages/community_pages_artifact_signin_desc"
import { community_pages_artifact_signin_title } from "#paraglide/messages/community_pages_artifact_signin_title"
import { community_pages_artifact_temp_desc } from "#paraglide/messages/community_pages_artifact_temp_desc"
import { community_pages_artifact_temp_title } from "#paraglide/messages/community_pages_artifact_temp_title"
import { z } from "zod"
import { ALOOK_DOC_PAGE_KINDS } from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import type { DocHeading, DocNode } from "@alook/shared/doc-markdown-ast"
import { ApiError, CommunityResourceError, getErrorDomainCode, getErrorMessage } from "@/lib/errors"
import {
  PageBundleAssetSchema,
  PageShareWriterSchema,
  type PageBundleAssetItem,
} from "./page-bundle-api"
import { PAGES_ERROR_MAP } from "./pages-error-map"

export {
  PAGE_VIEWER_PREFETCH_TTL_MS,
  buildPageCoverUrl,
  describePageType,
  extractAlookPagesFromEmbeds,
  type AlookPageEmbed,
  type AlookPageOpenTarget,
} from "./open-artifact-meta"

const DocNodeSchema = z.custom<DocNode>(
  (value) => typeof value === "object" && value !== null && (value as { type?: unknown }).type === "doc",
)

const DocHeadingSchema = z.object({
  id: z.string(),
  level: z.number(),
  text: z.string(),
})

const AlookSkillMetaSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
})

export type AlookSkillAssetItem = PageBundleAssetItem
export type { PageBundleAssetItem }

const AlookDocPayloadSchema = z.object({
  id: z.string().trim().min(1),
  type: z.enum(ALOOK_DOC_PAGE_KINDS),
  title: z.string().trim().min(1),
  markdown: z.string(),
  themeCss: z.string().optional(),
  doc: DocNodeSchema.optional(),
  headings: z.array(DocHeadingSchema).optional(),
  etag: z.string().trim().min(1),
  excerpt: z.string().optional(),
  skillMeta: AlookSkillMetaSchema.optional(),
  assets: z.array(PageBundleAssetSchema).optional(),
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

const PageViewerIdentitySchema = z.object({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1),
  avatarUrl: z.string().trim().min(1).nullable().optional(),
})

export type PageViewerIdentity = z.infer<typeof PageViewerIdentitySchema>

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
  isLive: z.boolean().optional(),
  liveTicket: z.string().trim().min(1).nullable().optional(),
  viewer: PageViewerIdentitySchema.nullable().optional(),
})

export type PageViewerTokenResponse = z.infer<typeof PageViewerTokenResponseSchema>

const PageShareStateSchema = z.object({
  canManage: z.boolean(),
  publicAccess: z.boolean(),
  shareUrl: z.string().nullable(),
  writers: z.array(PageShareWriterSchema).optional(),
})

export type PageShareState = z.infer<typeof PageShareStateSchema>

export function parsePageViewerTokenResponse(data: unknown): PageViewerTokenResponse {
  return PageViewerTokenResponseSchema.parse(data)
}

export async function fetchPageViewerToken(
  pageId: string,
  options?: { signal?: AbortSignal; sourceMessageId?: string },
): Promise<PageViewerTokenResponse> {
  const data = await webSdk.pages.getViewerToken(pageId, options?.sourceMessageId, { signal: options?.signal })
  return parsePageViewerTokenResponse(data)
}

export async function fetchPageShareState(
  pageId: string,
  options?: { signal?: AbortSignal },
): Promise<PageShareState> {
  const data = await webSdk.pages.getShare(pageId, { signal: options?.signal })
  return PageShareStateSchema.parse(data)
}

export async function updatePageShareState(
  pageId: string,
  publicAccess: boolean,
  options?: { signal?: AbortSignal },
): Promise<PageShareState> {
  const data = await webSdk.pages.updateShare(pageId, publicAccess, { signal: options?.signal })
  return PageShareStateSchema.parse(data)
}

export type PageViewerErrorKind = "unauthenticated" | "revoked" | "unavailable" | "error"

export function formatPagesError(error: unknown, fallback: string): string {
  return getErrorMessage(error, fallback, PAGES_ERROR_MAP)
}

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
      title: community_pages_artifact_signin_title(),
      description: community_pages_artifact_signin_desc(),
      retryable: false,
    }
  }
  if (status === 403 || status === 404 || status === 410) {
    return {
      kind: "revoked",
      title: community_pages_artifact_access_title(),
      description: community_pages_artifact_access_desc(),
      retryable: false,
    }
  }
  if (status === 503) {
    return {
      kind: "unavailable",
      title: community_pages_artifact_temp_title(),
      description: community_pages_artifact_temp_desc(),
      retryable: true,
    }
  }
  const domainCode = getErrorDomainCode(error)
  if (status === 429 || (domainCode && Object.hasOwn(PAGES_ERROR_MAP, domainCode))) {
    return {
      kind: "error",
      title: community_pages_artifact_open_error_title(),
      description: formatPagesError(error, community_pages_artifact_open_error_desc()),
      retryable: true,
    }
  }
  return {
    kind: "error",
    title: community_pages_artifact_open_error_title(),
    description: community_pages_artifact_open_error_desc(),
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
    const data = await webSdk.pages.getDoc(
      pageId,
      options?.sourceMessageId,
      { ...(headers ? { headers } : {}), signal: options?.signal },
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
  const result = await webSdk.pages.saveDoc(
    pageId,
    {
      markdown: input.markdown,
      ...(input.title ? { title: input.title } : {}),
      ...(input.themeCss !== undefined ? { themeCss: input.themeCss } : {}),
      ifMatch: input.ifMatch,
    },
    sourceMessageId,
    { signal: input.signal },
  )
  if (!result.ok) {
    const parsedSnapshot = AlookDocConflictSnapshotSchema.safeParse(result.current)
    let currentSnapshot: AlookDocConflictSnapshot | undefined = parsedSnapshot.success
      ? parsedSnapshot.data
      : undefined
    if (!currentSnapshot) {
      try {
        const latest = await fetchDocContent(pageId, { signal: input.signal, sourceMessageId })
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
    throw new AlookDocConflictError(result.message, currentSnapshot)
  }
  return AlookDocPayloadSchema.parse(result.data)
}

export async function uploadPageAsset(
  pageId: string,
  file: Blob,
  options?: { sourceMessageId?: string; signal?: AbortSignal },
): Promise<z.infer<typeof UploadPageAssetResponseSchema>> {
  const raw = await webSdk.pages.uploadAsset(
    pageId,
    file,
    options?.sourceMessageId,
    { signal: options?.signal },
  )
  return UploadPageAssetResponseSchema.parse(raw)
}
