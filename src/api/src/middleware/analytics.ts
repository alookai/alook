import type { Context } from "hono"
import { recordAnalyticsEvent } from "../services/analytics"
import type { AppEnv } from "../types"

const SKIPPED_PREFIXES = ["/api/analytics/events", "/api/client-errors", "/api/health"] as const

function toSlugSegment(segment: string): string {
  const clean = segment.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
  return clean.slice(0, 24) || "root"
}

export function normalizeApiRouteGroup(pathname: string): string | null {
  for (const prefix of SKIPPED_PREFIXES) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) return null
  }
  if (pathname.startsWith("/p/") || pathname === "/p") return "public_share"
  if (pathname.startsWith("/auth/native")) return "native_oauth"
  if (pathname.startsWith("/c/preview")) return "attachment_preview"
  if (pathname.startsWith("/api/public/pages")) return "public_pages"
  if (pathname.startsWith("/api/community/")) {
    const parts = pathname.slice("/api/community/".length).split("/").filter(Boolean)
    const group = parts[0] ?? ""
    if (group === "channels") {
      if (parts.includes("attachments")) return "community_attachments"
      if (parts.includes("messages")) return "community_messages"
      return "community_channels"
    }
    if (group === "users" && parts[1] === "me") {
      if (parts[2] === "attention") return "community_attention"
      if (parts[2] === "read-state") return "community_read_state"
    }
    return `community_${toSlugSegment(group)}`
  }
  if (pathname.startsWith("/api/")) {
    const group = pathname.slice("/api/".length).split("/").filter(Boolean)[0] ?? ""
    return `api_${toSlugSegment(group)}`
  }
  return "other"
}

function resolveRequestActorId(c: Context<AppEnv>): string {
  const human = c.get("humanAuth")
  if (human) return human.userId
  const actor = c.get("actor")
  if (actor) return actor.kind === "human" ? actor.userId : actor.ownerUserId
  const daemon = c.get("daemonAuth")
  if (daemon) return daemon.userId
  return ""
}

export function recordApiRequestAnalytics(
  c: Context<AppEnv>,
  startedAt: number,
  status: number,
): boolean {
  const routeGroup = normalizeApiRouteGroup(c.req.path)
  if (!routeGroup) return false
  const actorId = resolveRequestActorId(c)
  return recordAnalyticsEvent(c.env, {
    kind: "operation",
    name: "api.request",
    ...(actorId ? { actorId } : {}),
    surface: routeGroup,
    target: c.req.method.toLowerCase(),
    outcome: status >= 500 ? "error" : "ok",
    ...(status >= 400 ? { errorCode: `http_${status}` } : {}),
    durationMs: Date.now() - startedAt,
  })
}
