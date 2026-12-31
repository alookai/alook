import type { CSSProperties, ReactNode } from "react"
import { community_shell_loading_community } from "#paraglide/messages/community_shell_loading_community"
import { community_shell_loading_page } from "#paraglide/messages/community_shell_loading_page"
import { AppSurface } from "@/components/ui/app-surface"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"
import { toCompiledLocale, type SupportedLocale } from "@/lib/i18n/locale"
import { publicTid } from "@/lib/public-testids"
import { Shell } from "./shell"
import { UnresolvedMainSkeleton } from "./unresolved-main-skeleton"

export function CommunityAccountPendingFrame({
  pathname,
  children,
  startupSurface = children == null,
  labelLocale,
}: {
  pathname: string
  children?: ReactNode
  startupSurface?: boolean
  labelLocale?: SupportedLocale
}) {
  const labelOptions = labelLocale ? { locale: toCompiledLocale(labelLocale) } : undefined
  return <Shell
    fullViewport={startupSurface}
    data-testid={publicTid.initialFrame}
    data-community-startup-frame={startupSurface ? "" : undefined}
    data-community-route-kind={resolveCommunityModulePlan(pathname).route}
    aria-busy="true"
    aria-label={community_shell_loading_community({}, labelOptions)}
    style={{
      "--community-pending-background": "transparent",
      ...(startupSurface ? { "--app-frame": "var(--app-startup-background)" } : {}),
    } as CSSProperties}
  >
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <AppSurface
        className="rounded-none border-0 bg-transparent"
        data-testid={children == null ? publicTid.pendingMain("route-resolution") : undefined}
        data-community-main-kind={children == null ? "route-resolution" : undefined}
        data-community-target-href={children == null ? "/c" : undefined}
        aria-busy={children == null ? true : undefined}
        aria-label={children == null ? community_shell_loading_page({}, labelOptions) : undefined}
      >
        {children ?? <UnresolvedMainSkeleton />}
      </AppSurface>
    </div>
  </Shell>
}
