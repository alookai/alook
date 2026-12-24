import type { Context } from "hono"
import { recordAnalyticsEvent } from "../services/analytics"
import type { AppEnv } from "../types"

const SKIPPED_PREFIXES = ["/api/analytics/events", "/api/client-errors", "/api/health"] as const

const COMMUNITY_ROUTE_GROUPS: Readonly<Record<string, string>> = {
  channels: "community_channels",
  messages: "community_messages",
  users: "community_users",
  servers: "community_servers",
  friends: "community_friends",
  bots: "community_bots",
  daemon: "community_daemon",
  machines: "community_machines",
  runtimes: "community_runtimes",
  automation: "community_automation",
  invites: "community_invites",
  notifications: "community_notifications",
  schedule: "community_schedule",
  "channel-ref": "community_channel_ref",
  "share-image": "community_share_image",
  analytics: "community_analytics",
  diagnostics: "community_diagnostics",
  platform: "community_platform",
  pages: "community_pages",
  memes: "community_memes",
  billing: "community_billing",
}

const API_ROUTE_GROUPS: Readonly<Record<string, string>> = {
  analytics: "api_analytics",
  auth: "api_auth",
  ws: "api_ws",
  public: "api_public",
  stripe: "api_stripe",
  webhooks: "api_webhooks",
  daemon: "api_daemon",
  desktop: "api_desktop",
  releases: "api_releases",
  newsletter: "api_newsletter",
  pricing: "api_pricing",
  privacy: "api_privacy",
  internal: "api_internal",
  work: "api_work",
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
    return Object.hasOwn(COMMUNITY_ROUTE_GROUPS, group) ? COMMUNITY_ROUTE_GROUPS[group]! : "community_unknown"
  }
  if (pathname.startsWith("/api/")) {
    const group = pathname.slice("/api/".length).split("/").filter(Boolean)[0] ?? ""
    return Object.hasOwn(API_ROUTE_GROUPS, group) ? API_ROUTE_GROUPS[group]! : "api_unknown"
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
