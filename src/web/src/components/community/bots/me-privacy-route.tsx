"use client"

import type { ReactNode } from "react"
import { community_bots_local_triggers_heading } from "#paraglide/messages/community_bots_local_triggers_heading"
import { community_bots_privacy_heading } from "#paraglide/messages/community_bots_privacy_heading"
import { community_bots_privacy_sections_aria } from "#paraglide/messages/community_bots_privacy_sections_aria"
import { community_bots_privacy_tab_filters } from "#paraglide/messages/community_bots_privacy_tab_filters"
import { community_bots_privacy_tab_visibility } from "#paraglide/messages/community_bots_privacy_tab_visibility"
import { community_machines_tab_trusted } from "#paraglide/messages/community_machines_tab_trusted"
import { Activity, EyeOff, Shield, Smartphone } from "@/components/icons/lucide"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useOwnerSecurityBlockCount } from "@/lib/owner-auth/security-blocks"
import { privacyHref, type PrivacyTab } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useUiHandlers } from "@/stores/community"
import { HomeMobileHeader } from "../home-mobile-header"
import { HOME_TAB_COLUMN_CLASS } from "../home-tab-layout"
import { BotLocalTriggersView } from "./bot-local-triggers-view"
import { BotPiiView } from "./bot-pii-view"
import { BotVisibilityView } from "./bot-visibility-panel"

const TrustedDevicesTab = createPreloadableLazy(
  () => import("../machines/trusted-devices-section").then((mod) => mod.TrustedDevicesTab),
).Component

export function PrivacyPageShell({
  activeTab,
  onTabChange,
  filtersContent,
  triggersContent,
  visibilityContent,
  devicesContent,
  securityBlockCount,
  onBack,
  showMobileHeader = true,
}: {
  activeTab: PrivacyTab
  onTabChange: (tab: PrivacyTab) => void
  filtersContent: ReactNode
  triggersContent?: ReactNode
  visibilityContent: ReactNode
  devicesContent?: ReactNode
  securityBlockCount?: number
  onBack?: () => void
  showMobileHeader?: boolean
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {showMobileHeader ? <HomeMobileHeader title={community_bots_privacy_heading()} onBack={onBack} /> : null}
      <ScrollArea
        className="@container flex min-h-0 flex-1 flex-col"
        viewportClassName="scroll-fade-y scroll-fade-4"
        contentClassName={
          activeTab === "visibility"
            ? "flex min-h-full flex-col px-4 pt-4 pb-0 sm:px-8 sm:pt-8 sm:pb-0"
            : "flex min-h-full flex-col p-4 sm:p-8"
        }
      >
        <section
          aria-labelledby="privacy-heading"
          data-slot="home-tab-column"
          className={`${HOME_TAB_COLUMN_CLASS} flex flex-1 flex-col gap-6 sm:gap-8`}
        >
          <header className="max-sm:sr-only">
            <h1 id="privacy-heading" className="text-xl font-medium text-foreground">
              {community_bots_privacy_heading()}
            </h1>
          </header>

          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              if (
                value === "filters"
                || value === "triggers"
                || value === "visibility"
                || value === "devices"
              ) onTabChange(value)
            }}
            className="flex flex-1 flex-col gap-6"
          >
            <TabsList scrollable aria-label={community_bots_privacy_sections_aria()} scrollClassName="shrink-0">
              <TabsTrigger
                value="devices"
                data-testid={tid.privacyTab("devices")}
                className="px-3 sm:px-4"
              >
                <Smartphone aria-hidden="true" className="size-4" />
                <span className="inline-flex items-baseline gap-1">
                  <span>{community_machines_tab_trusted()}</span>
                  {securityBlockCount ? (
                    <span
                      data-slot="privacy-tab-count"
                      className={[
                        "inline-flex min-w-4 items-center justify-center rounded-full",
                        "bg-warning/16 px-1.5 text-xs font-semibold leading-snug text-warning tabular-nums",
                      ].join(" ")}
                    >
                      {securityBlockCount}
                    </span>
                  ) : null}
                </span>
              </TabsTrigger>
              <TabsTrigger
                value="filters"
                data-testid={tid.privacyTab("filters")}
                className="px-3 sm:px-4"
              >
                <Shield aria-hidden="true" className="size-4" />
                {community_bots_privacy_tab_filters()}
              </TabsTrigger>
              <TabsTrigger
                value="triggers"
                data-testid={tid.privacyTab("triggers")}
                className="px-3 sm:px-4"
              >
                <Activity aria-hidden="true" className="size-4" />
                {community_bots_local_triggers_heading()}
              </TabsTrigger>
              <TabsTrigger
                value="visibility"
                data-testid={tid.privacyTab("visibility")}
                className="px-3 sm:px-4"
              >
                <EyeOff aria-hidden="true" className="size-4" />
                {community_bots_privacy_tab_visibility()}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="devices" className="flex flex-1 flex-col">
              {devicesContent}
            </TabsContent>
            <TabsContent value="filters" className="flex flex-1 flex-col">
              {filtersContent}
            </TabsContent>
            <TabsContent value="triggers" className="flex flex-1 flex-col">
              {triggersContent}
            </TabsContent>
            <TabsContent value="visibility" className="flex flex-1 flex-col">
              {visibilityContent}
            </TabsContent>
          </Tabs>
        </section>
      </ScrollArea>
    </div>
  )
}

export default function MePrivacyPage() {
  const handlers = useUiHandlers()
  const securityBlockCount = useOwnerSecurityBlockCount()
  const { router, searchParams } = useCommunityModuleLocation()
  const requestedTab = searchParams.get("tab")?.trim()
  const requestedBotId = searchParams.get("bot")?.trim() || undefined
  const requestedFilterId = searchParams.get("filter")?.trim() || undefined
  const requestedServerId = searchParams.get("server")?.trim() || undefined
  const activeTab: PrivacyTab =
    requestedTab === "visibility" || requestedTab === "bots"
      ? "visibility"
      : requestedTab === "triggers"
        ? "triggers"
        : requestedTab === "filters" || requestedTab === "pii"
          ? "filters"
          : requestedTab === "devices"
            ? "devices"
            : requestedBotId || requestedFilterId
              ? "filters"
              : "devices"

  return (
    <PrivacyPageShell
      activeTab={activeTab}
      securityBlockCount={securityBlockCount}
      onBack={() => handlers.goBackMobile?.()}
      onTabChange={(nextTab) => {
        if (nextTab === activeTab) return
        trackAnalyticsEvent({
          kind: "interaction",
          name: "privacy.tab_switch",
          surface: "privacy",
          target: nextTab,
        })
        if (nextTab === "visibility") {
          router.replace(privacyHref(undefined, undefined, { tab: "visibility", serverId: requestedServerId }))
        } else if (nextTab === "triggers") {
          router.replace(privacyHref(requestedBotId, undefined, { tab: "triggers" }))
        } else if (nextTab === "filters") {
          router.replace(privacyHref(requestedBotId, undefined, { tab: "filters" }))
        } else {
          router.replace(privacyHref(undefined, undefined, { tab: "devices" }))
        }
      }}
      filtersContent={(
        <BotPiiView
          embedded
          requestedBotId={requestedBotId}
          requestedFilterId={requestedFilterId}
          onSelectBot={(botId) => {
            if (botId !== requestedBotId || requestedFilterId) {
              router.replace(privacyHref(botId))
            }
          }}
          onDismissFilterHighlight={(botId) => {
            if (requestedFilterId) {
              const targetBot = botId ?? requestedBotId
              router.replace(targetBot ? privacyHref(targetBot) : privacyHref(undefined, undefined, { tab: "filters" }))
            }
          }}
          onReconnectMachine={(machineId) => {
            handlers.cancelPendingNavigation?.()
            router.push(`/c/me/machines?reconnect=${encodeURIComponent(machineId)}`)
          }}
        />
      )}
      triggersContent={(
        <BotLocalTriggersView
          embedded
          requestedBotId={requestedBotId}
          onSelectBot={(botId) => {
            if (botId !== requestedBotId) {
              router.replace(privacyHref(botId, undefined, { tab: "triggers" }))
            }
          }}
          onReconnectMachine={(machineId) => {
            handlers.cancelPendingNavigation?.()
            router.push(`/c/me/machines?reconnect=${encodeURIComponent(machineId)}`)
          }}
        />
      )}
      visibilityContent={(
        <BotVisibilityView
          requestedServerId={requestedServerId}
          onSelectServer={(serverId) => {
            router.replace(privacyHref(undefined, undefined, { tab: "visibility", serverId }))
          }}
        />
      )}
      devicesContent={activeTab === "devices" ? <TrustedDevicesTab enabled /> : null}
    />
  )
}
