"use client"

import { useQuery } from "@tanstack/react-query"
import * as m from "#paraglide/messages"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { ShieldAlert } from "@/components/icons/lucide"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useMachines } from "@/hooks/community/use-machines"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { apiFetch } from "@/lib/api/client"
import { privacyHref } from "@/lib/community/navigation/community-route"
import { setAccountProtectionEnabled } from "@/lib/owner-auth/egress-stub"
import { communityKeys } from "@/lib/query-keys"
import { cn } from "@/lib/utils"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { useCommunityWsStore } from "@/stores/community/ws"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

const OWNER_SECURITY_INVENTORY_URL = "/api/community/owner-security/inventory"

type OwnerSecurityStatusResponse = {
  inventory?: { rootKeyId?: string | null } | null
}

export function MainComputerSetupBannerView({
  onOpenTrustedDevices,
}: {
  onOpenTrustedDevices: () => void
}) {
  const label = m.community_machines_sidebar_setup_main()
  return (
    <Tooltip>
      <TooltipTrigger
        render={(
          <div className="relative flex w-full justify-center">
            <button
              type="button"
              data-testid="sidebar-setup-main-computer-warning"
              aria-label={label}
              onClick={onOpenTrustedDevices}
              className={cn(
                "relative grid size-10 shrink-0 place-items-center rounded-full bg-warning/18 text-warning",
                "ring-2 ring-warning/35 transition-colors duration-150",
                "hover:rounded-2xl hover:bg-warning/25 hover:ring-warning/55",
                "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              )}
            >
              <ShieldAlert className="size-5 shrink-0" aria-hidden="true" />
            </button>
          </div>
        )}
      />
      <TooltipContent side="right" sideOffset={8}>{label}</TooltipContent>
    </Tooltip>
  )
}

/**
 * Restrained persistent Desktop-only sidebar warning shown only when:
 * 1. Running on Alook Desktop (`isTauri() && isDesktop()`),
 * 2. The user has at least 1 connected/owned machine (`machines.length > 0`), and
 * 3. Owner-security status resolved cleanly with no main computer configured (zero flash).
 */
export function MainComputerSetupBanner() {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const viewerId = useCommunityWsStore((state) => state.profileViewerId)
  const communityRuntime = useCommunityRuntime()
  const desktopEnabled = !isPreview && hydratedClient && Boolean(viewerId) && isTauri() && isDesktop()
  const { machines } = useMachines({ enabled: desktopEnabled })
  const enabled = desktopEnabled && machines.length > 0

  const query = useQuery({
    queryKey: [...communityKeys.ownerSecurityInventory(), "server", viewerId?.trim() || ""],
    queryFn: async () => {
      const res = await apiFetch<OwnerSecurityStatusResponse>(OWNER_SECURITY_INVENTORY_URL)
      setAccountProtectionEnabled(viewerId, Boolean(res?.inventory?.rootKeyId))
      return res
    },
    enabled,
    staleTime: 60_000,
    retry: false,
  })

  if (!enabled || !query.isSuccess || query.data?.inventory?.rootKeyId) return null

  return (
    <MainComputerSetupBannerView
      onOpenTrustedDevices={() => {
        communityRuntime.ui.actions.setCurrentChannelId(null)
        communityRuntime.ui.get().uiHandlers.navigatePath?.(
          privacyHref(undefined, undefined, { tab: "devices" }),
        )
      }}
    />
  )
}
