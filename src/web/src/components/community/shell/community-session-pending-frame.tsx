"use client"

import type { CSSProperties, ReactNode } from "react"
import { community_shell_loading_community } from "#paraglide/messages/community_shell_loading_community"
import { ChannelSidebarSkeleton } from "@/components/community/channels/sidebar/channel-sidebar"
import { DmSidebarSkeleton } from "@/components/community/channels/dm/dm-sidebar-skeleton"
import { AppSurface } from "@/components/ui/app-surface"
import { useDocumentAttribute } from "@/hooks/use-document-attribute"
import { useBreakpoint } from "@/hooks/use-mobile"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import { CommunityPendingFrame } from "./community-pending-frame"
import { CommunityShellLayout } from "./community-shell-layout"
import { resolveCommunityUserBarClearancePx } from "./shell-frame-geometry"
import { ServerRailPending } from "./rail/server-rail"
import { Shell } from "./shell"
import { UserBarSkeleton } from "./user-bar/user-bar"

export function CommunitySessionPendingFrame({ pathname, children }: { pathname: string; children?: ReactNode }) {
  const breakpoint = useBreakpoint()
  const plan = resolveCommunityModulePlan(pathname)
  const showCommunityShell = plan.rail === "community"
  const startupActive = !showCommunityShell && children == null
  useDocumentAttribute("data-community-startup-active", startupActive ? "true" : null, { notifyThemeSurface: true })
  if (!showCommunityShell) {
    return (
      <Shell
        fullViewport={children == null}
        data-community-startup-frame={children == null ? "" : undefined}
        data-testid={tid.initialFrame}
        style={{
          "--community-pending-background": "transparent",
          ...(children == null ? { "--app-frame": "var(--app-startup-background)" } : {}),
        } as CSSProperties}
        data-community-route-kind={plan.route}
        aria-busy="true"
        aria-label={community_shell_loading_community()}
      >
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <AppSurface className="rounded-none border-0 bg-transparent">
            {children ?? (plan.main.kind !== "none" && (
              <CommunityPendingFrame href={pathname} plan={plan} />
            ))}
          </AppSurface>
        </div>
      </Shell>
    )
  }

  const pendingUserBarClearance = breakpoint === "unknown"
    ? undefined
    : resolveCommunityUserBarClearancePx(breakpoint)
  return (
    <CommunityShellLayout
      breakpoint={breakpoint}
      surface={plan.surface === "list" ? "list" : "detail"}
      rail={<ServerRailPending bottomInset={pendingUserBarClearance} />}
      sidebar={plan.sidebar.kind === "server"
        ? <ChannelSidebarSkeleton targetServerId={plan.sidebar.serverId} />
        : <DmSidebarSkeleton />}
      main={children ?? <CommunityPendingFrame
        href={pathname}
        plan={plan}
        reserveBackSlot={plan.surface === "detail"}
      />}
      userBarClearancePx={pendingUserBarClearance}
      userBar={<UserBarSkeleton />}
      testId={tid.initialFrame}
      routeKind={plan.route}
      busy
      label={community_shell_loading_community()}
      preserveHiddenMobileModules
    />
  )
}
