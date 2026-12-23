import type { CSSProperties, ReactNode } from "react"
import { AppSurface } from "@/components/ui/app-surface"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import { Shell } from "./shell"
import { UnresolvedMainSkeleton } from "./unresolved-main-skeleton"

export function CommunityAccountPendingFrame({
  pathname,
  children,
  startupSurface = children == null,
}: {
  pathname: string
  children?: ReactNode
  startupSurface?: boolean
}) {
  return <Shell
    fullViewport={startupSurface}
    data-testid={tid.initialFrame}
    data-community-startup-frame={startupSurface ? "" : undefined}
    data-community-route-kind={resolveCommunityModulePlan(pathname).route}
    aria-busy="true"
    aria-label="Loading community"
    style={{
      "--community-pending-background": "transparent",
      ...(startupSurface ? { "--app-frame": "var(--app-startup-background)" } : {}),
    } as CSSProperties}
  >
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <AppSurface
        className="rounded-none border-0 bg-transparent"
        data-testid={children == null ? tid.pendingMain("route-resolution") : undefined}
        data-community-main-kind={children == null ? "route-resolution" : undefined}
        data-community-target-href={children == null ? "/c" : undefined}
        aria-busy={children == null ? true : undefined}
        aria-label={children == null ? "Resolving community route" : undefined}
      >
        {children ?? <UnresolvedMainSkeleton />}
      </AppSurface>
    </div>
  </Shell>
}
