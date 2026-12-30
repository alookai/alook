"use client"

import type { ReactNode } from "react"
import { community_shell_loading_page } from "#paraglide/messages/community_shell_loading_page"
import { community_shell_loading_space } from "#paraglide/messages/community_shell_loading_space"
import { BotListSkeleton } from "@/components/community/bots/bot-list-skeleton"
import { BotPiiSkeleton } from "@/components/community/bots/bot-pii-skeleton"
import { SchedulePageSkeleton } from "@/components/community/schedule/schedule-skeleton"
import { ConversationResolutionPendingFrame } from "@/components/community/channels/conversation-resolution-pending-frame"
import { DmLoadingFrame } from "@/components/community/channels/dm/dm-loading-frame"
import { MachineListSkeleton } from "@/components/community/machines/machine-list-skeleton"
import { FriendsPageSkeleton } from "@/components/community/social/friends-page-skeleton"
import { ServerLandingPendingFrame } from "./server-landing-pending-frame"
import { UnresolvedMainSkeleton } from "./unresolved-main-skeleton"
import {
  resolveCommunityModulePlan,
  type CommunityModulePlan,
} from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"

function MeRootPendingFrame() {
  return (
    <main
      aria-busy="true"
      aria-label={community_shell_loading_space()}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <UnresolvedMainSkeleton />
    </main>
  )
}

function RouteResolutionPendingFrame() {
  return (
    <main
      aria-busy="true"
      aria-label={community_shell_loading_page()}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <UnresolvedMainSkeleton />
    </main>
  )
}

export function CommunityPendingFrame({
  href,
  reserveBackSlot = false,
  plan: suppliedPlan,
  conversationSubtype,
}: {
  href: string
  reserveBackSlot?: boolean
  plan?: CommunityModulePlan
  conversationSubtype?: "text" | "forum" | "thread"
}) {
  const plan = suppliedPlan ?? resolveCommunityModulePlan(href)
  const reserveMeBackSlot = reserveBackSlot || (
    plan.surface === "detail" && plan.sidebar.kind === "me"
  )
  let content: ReactNode
  switch (plan.main.kind) {
    case "privacy":
      content = <BotPiiSkeleton reserveBackSlot={reserveMeBackSlot} />
      break
    case "schedule":
      content = <SchedulePageSkeleton reserveBackSlot={reserveMeBackSlot} />
      break
    case "me-root":
      content = <MeRootPendingFrame />
      break
    case "machines":
      content = <MachineListSkeleton reserveBackSlot={reserveMeBackSlot} />
      break
    case "bots":
      content = <BotListSkeleton reserveBackSlot={reserveMeBackSlot} />
      break
    case "friends":
      content = <FriendsPageSkeleton reserveBackSlot={reserveMeBackSlot} />
      break
    case "dm":
      content = <DmLoadingFrame reserveBackSlot={reserveMeBackSlot} />
      break
    case "server-landing":
      content = <ServerLandingPendingFrame />
      break
    case "server-conversation":
      content = <ConversationResolutionPendingFrame subtype={conversationSubtype} />
      break
    case "route-resolution":
      content = <RouteResolutionPendingFrame />
      break
    case "none":
      return null
  }
  return (
    <div
      data-testid={tid.pendingMain(plan.main.kind)}
      data-community-main-kind={plan.main.kind}
      data-community-target-href={href}
      role={plan.main.kind === "server-conversation" ? "status" : undefined}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-(--community-pending-background,var(--background))"
    >
      {content}
    </div>
  )
}
