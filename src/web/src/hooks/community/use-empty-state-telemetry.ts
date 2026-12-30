"use client"

import { useEffect } from "react"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { isEmbeddedAnalyticsContext } from "@/lib/analytics-consent"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { registerAccountCacheResetHook } from "@/lib/community/account-cache-lifecycle"
import type { DesktopAgentInstallGuide } from "@/lib/community/desktop-onboarding-agents"

export const EMPTY_STATE_SURFACES = [
  "bots",
  "machines",
  "dm_sidebar",
  "dm_hero",
  "text_channel",
  "friends",
  "schedule_catalog",
  "forum",
  "pages",
  "inbox",
  "tasks",
] as const

export type EmptyStateSurface = (typeof EMPTY_STATE_SURFACES)[number]

export type EmptyStateInstallAgentAction =
  | "install_agent_claude"
  | "install_agent_codex"
  | "install_agent_opencode"
  | "install_agent_cursor"

export const EMPTY_STATE_INSTALL_AGENT_ACTIONS: Readonly<
  Record<DesktopAgentInstallGuide["id"], EmptyStateInstallAgentAction>
> = {
  claude: "install_agent_claude",
  codex: "install_agent_codex",
  opencode: "install_agent_opencode",
  cursor: "install_agent_cursor",
}

export type EmptyStateVariantMap = {
  bots:
    | "no_machine"
    | "needs_agent"
    | "ready"
    | "machines_error"
    | "filter_online"
    | "filter_offline"
  machines: "empty_desktop" | "empty_mobile" | "needs_agent" | "ready_for_bots"
  dm_sidebar: "empty"
  dm_hero: "dm_empty" | "group_dm_empty"
  text_channel: "default" | "solo_private" | "no_channels"
  friends: "empty" | "online_empty" | "search_empty"
  schedule_catalog: "no_bots" | "bot_filtered" | "starter_catalog" | "range_jump"
  forum: "empty" | "tag_empty" | "search_empty"
  pages:
    | "doc_empty"
    | "dashboard_no_data"
    | "artifact_error"
    | "artifact_revoked"
    | "artifact_blocked"
  inbox: "unreads_caught_up" | "pinned_empty" | "marked_empty"
  tasks: "all_empty" | "tab_needs_you" | "tab_active" | "tab_hold"
}

export type EmptyStateActionMap = {
  bots:
    | "connect_machine"
    | "create_bot"
    | "browse_roles"
    | "retry_machines"
    | EmptyStateInstallAgentAction
  machines:
    | "connect_machine"
    | "download_desktop"
    | "share_desktop_link"
    | "computer_nearby"
    | "create_bot"
    | EmptyStateInstallAgentAction
  dm_sidebar: "setup_bot" | "add_friend"
  dm_hero: "open_profile"
  text_channel: "add_members" | "create_channel"
  friends: "add_friend" | "show_all_friends" | "clear_search"
  schedule_catalog: "create_bot" | "ask_bot" | "clear_bot_filter" | "pick_template" | "jump"
  forum: "reset_filter"
  pages: "retry" | "close"
  inbox: never
  tasks: never
}

const seenEmptyStateKeys = new Set<string>()
let lastSeenAccountId: string | null | undefined = undefined

export function resetEmptyStateTelemetryForTests(): void {
  seenEmptyStateKeys.clear()
  lastSeenAccountId = undefined
}

registerAccountCacheResetHook(() => {
  seenEmptyStateKeys.clear()
  lastSeenAccountId = undefined
})

export function useTrackEmptyStateShown<S extends EmptyStateSurface>(
  surface: S,
  variant: EmptyStateVariantMap[S] | null | undefined,
  active = true,
): void {
  const accountId = useOptionalCurrentUserId()

  useEffect(() => {
    if (!active || !variant || isEmbeddedAnalyticsContext()) return
    if (lastSeenAccountId !== undefined && lastSeenAccountId !== accountId) {
      seenEmptyStateKeys.clear()
    }
    lastSeenAccountId = accountId
    const dedupeKey = `${accountId ?? "anon"}:${surface}:${variant}`
    if (seenEmptyStateKeys.has(dedupeKey)) return
    seenEmptyStateKeys.add(dedupeKey)
    trackAnalyticsEvent({
      kind: "interaction",
      name: "empty_state.shown",
      surface,
      target: variant,
    })
  }, [accountId, active, surface, variant])
}

export function trackEmptyStateCtaClick<S extends EmptyStateSurface>(
  surface: S,
  variant: EmptyStateVariantMap[S],
  action: EmptyStateActionMap[S],
  options?: { preview?: boolean },
): void {
  if (options?.preview || isEmbeddedAnalyticsContext()) return
  trackAnalyticsEvent({
    kind: "interaction",
    name: "empty_state.cta_click",
    surface,
    target: `${variant}.${action}`,
  })
}
