import { community_messages_artifact_close_label } from "#paraglide/messages/community_messages_artifact_close_label"
import {
  community_messages_artifact_type_dashboard,
} from "#paraglide/messages/community_messages_artifact_type_dashboard"
import { community_messages_artifact_type_game } from "#paraglide/messages/community_messages_artifact_type_game"
import { community_messages_artifact_type_skill } from "#paraglide/messages/community_messages_artifact_type_skill"
import { community_onboarding_agent_doc_label } from "#paraglide/messages/community_onboarding_agent_doc_label"
import { community_onboarding_gallery_slides } from "#paraglide/messages/community_onboarding_gallery_slides"
import type { AlookDocPageKind, AlookPageEmbed } from "@alook/shared"
import { normalizeAllowedOrigin } from "./open-artifact-policy"

const PRODUCTION_PAGE_HOST_ORIGIN = "https://page.alook.ai"
const ALOOK_PAGE_EMBED_KIND = "alook_page" as const

export const PAGE_VIEWER_PREFETCH_TTL_MS = 30_000

export type { AlookPageEmbed } from "@alook/shared"

export type AlookPageOpenTarget = AlookPageEmbed & {
  sourceMessageId?: string
}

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

function trimmedNonEmpty(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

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
      const rec = entry as Record<string, unknown>
      const id = trimmedNonEmpty(rec.id)
      const type = trimmedNonEmpty(rec.type)
      const title = trimmedNonEmpty(rec.title)
      const rawExcerpt = rec.excerpt
      const validExcerpt = rawExcerpt === undefined
        || (typeof rawExcerpt === "string" && rawExcerpt.trim().length > 0 && rawExcerpt.trim().length <= 240)
      if (id && type && title && validExcerpt && !seenIds.has(id)) {
        seenIds.add(id)
        pages.push({
          kind: ALOOK_PAGE_EMBED_KIND,
          id,
          type,
          title,
          ...(typeof rawExcerpt === "string" ? { excerpt: rawExcerpt.trim() } : {}),
        })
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

export function describePageType(type?: string): {
  kind: "page" | "game" | "skill" | AlookDocPageKind
  label: string
} {
  if (type === "docs") {
    return { kind: "docs", label: community_onboarding_agent_doc_label() }
  }
  if (type === "slides") {
    return { kind: "slides", label: community_onboarding_gallery_slides() }
  }
  if (type === "dashboard") {
    return { kind: "dashboard", label: community_messages_artifact_type_dashboard() }
  }
  if (type === "skill") {
    return { kind: "skill", label: community_messages_artifact_type_skill() }
  }
  if (type === "game") {
    return { kind: "game", label: community_messages_artifact_type_game() }
  }
  return { kind: "page", label: community_messages_artifact_close_label() }
}
