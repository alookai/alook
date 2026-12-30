import { useMemo, useState } from "react"
import { expect, fn, waitFor } from "storybook/test"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { InviteShellFrame } from "@/app/(public-community)/c/invite-shell/invite-shell-frame"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { ChannelPinnedBar } from "@/components/community/channels/channel-pinned-bar"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { Composer } from "@/components/community/messages/composer/composer"
import { Message } from "@/components/community/messages/message"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { Button } from "@/components/ui/button"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import type { Category } from "@/lib/community/models/navigation"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import { getLoadedThemePackDecorations } from "@/lib/theme/pack-registry-runtime"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"
import { SAFE_ZONE_DEMO_MESSAGES, SAFE_ZONE_PINNED_MESSAGES } from "./server-themes-fixtures"

const SAFE_ZONE_VIEWER = {
  id: "demo-gus",
  name: "Gus",
  discriminator: "1813",
  avatar: "/landing/people/lin.webp",
}

export function useStoryShellModels(
  packId: string,
  serverName: string,
  initial: string,
  mode: "light" | "dark",
) {
  const servers = useMemo(
    () => [
      {
        ...DEMO_SERVERS[0]!,
        id: "demo-studio",
        name: serverName,
        initial,
        active: true,
        unread: false,
        mentions: 0,
        theme: packId,
      },
      ...DEMO_SERVERS.slice(1).map((server) => ({ ...server, active: false })),
    ],
    [initial, packId, serverName],
  )
  const shellScope = useMemo(
    () => createThemeScope({ scopeId: `sz-shell:${packId}:${mode}`, packId: "technostalgia", mode }),
    [mode, packId],
  )
  const serverScope = useMemo(
    () => createThemeScope({ scopeId: `sz-server:${packId}:${mode}`, packId, mode }),
    [mode, packId],
  )
  return { servers, shellScope, serverScope }
}

export function StoryServerRail({ servers }: { servers: ReturnType<typeof useStoryShellModels>["servers"] }) {
  return (
    <ServerRail
      servers={servers}
      folders={[]}
      activeServerId="demo-studio"
      view="server"
      bottomInset={64}
      onHome={fn()}
      onServer={fn()}
      onServerNavigate={fn()}
    />
  )
}

export function StorySidebarTree({
  scopeKey,
  categories,
  serverName,
}: {
  scopeKey: string
  categories: Category[]
  serverName: string
}) {
  const [activeChannel, setActiveChannel] = useState("demo-general")
  return (
    <ChannelSidebarTreeOwner
      scopeKey={scopeKey}
      categories={categories}
      serverName={serverName}
      activeChannel={activeChannel}
      setActiveChannel={setActiveChannel}
      isAdmin
      currentUserId={SAFE_ZONE_VIEWER.id}
      serverId="demo-studio"
      onOpenSettings={fn()}
      onCreateChannel={fn()}
      onCreateCategory={fn()}
      onDeleteChannel={fn()}
      onDeleteCategory={fn()}
      onUpdateCategory={fn()}
      onRenameChannel={fn()}
      onReorderCategories={fn()}
      onReorderChannels={fn()}
    />
  )
}

export function StoryUserBar() {
  return (
    <UserBar
      breakpoint="desktop"
      user={{ ...SAFE_ZONE_VIEWER, presence: "online", runningBotCount: 2 }}
      hasUnread={false}
      onOpenProfile={fn()}
      onEditProfile={fn()}
    />
  )
}

function SafeZonePinnedConversation({
  channelName = "general",
  embedded = false,
  showPinnedBar = true,
}: {
  channelName?: string
  embedded?: boolean
  showPinnedBar?: boolean
}) {
  const [pinnedOpen, setPinnedOpen] = useState(false)
  return (
    <ConversationSurface
      channelId={`demo-${channelName}`}
      subtype="text"
      embedded={embedded}
      header={(
        <ChannelHeader
          channel={channelName}
          kind="text"
          rightPanel={pinnedOpen ? "pinned" : null}
          onToggle={(panel) => setPinnedOpen((cur) => (panel === "pinned" ? !cur : false))}
          notifLevel={USE_SERVER_DEFAULT}
          onSetNotifLevel={fn()}
        />
      )}
      topOverlay={showPinnedBar ? (
        <ChannelPinnedBar
          pinned={SAFE_ZONE_PINNED_MESSAGES}
          open={pinnedOpen}
          onOpenChange={setPinnedOpen}
          canManagePins={false}
          onJumpToMessage={fn()}
        />
      ) : undefined}
      bodyOverride={(
        <div
          className={
            showPinnedBar
              ? "flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-5 pt-16 pb-6"
              : "flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto px-5 pt-12 pb-6"
          }
        >
          {SAFE_ZONE_DEMO_MESSAGES.map((msg) => (
            <Message key={msg.id} m={msg} onOpenThread={fn()} onOpenProfile={fn()} />
          ))}
        </div>
      )}
      footer={(
        <Composer
          channel={channelName}
          context="channel"
          members={[]}
          sendContract="accepted"
          autoFocus={false}
          onAcceptSend={() => true}
        />
      )}
    />
  )
}

export function DynamicPartnerInviteStory({
  packId,
  mode,
  title,
  subtitle,
  badge,
  members,
}: {
  packId: string
  mode: "light" | "dark"
  title: string
  subtitle: string
  badge: string
  members: string
}) {
  const scope = useMemo(
    () => createThemeScope({ scopeId: `story-dyn-invite:${packId}:${mode}`, packId, mode }),
    [packId, mode],
  )
  const scopeDomProps = useMemo(() => getThemeScopeDomProps(scope), [scope])
  const InviteBackdrop = getLoadedThemePackDecorations(packId)?.inviteBackdrop

  return (
    <AccountFixtures>
      <ThemeScopeProvider scope={scope}>
        <InviteShellFrame
          scopeDomProps={scopeDomProps}
          backdrop={InviteBackdrop ? <InviteBackdrop mode={mode} /> : null}
        >
          <div
            className={
              "mx-auto mb-4 grid size-14 place-items-center rounded-2xl bg-primary "
              + "text-lg font-bold text-primary-foreground"
            }
          >
            {badge}
          </div>
          <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
            You&apos;re invited to join
          </p>
          <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground">{title}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{subtitle}</p>
          <div className="mt-5 w-full">
            <Button className="w-full">Accept Invite</Button>
          </div>
          <p className="mt-3 text-xs text-muted-foreground">{members}</p>
        </InviteShellFrame>
      </ThemeScopeProvider>
    </AccountFixtures>
  )
}

export function SafeZoneDesktopShellStory({
  packId,
  serverName,
  initial,
  categories,
  mode,
}: {
  packId: string
  serverName: string
  initial: string
  categories: Category[]
  mode: "light" | "dark"
}) {
  const { servers, shellScope, serverScope } = useStoryShellModels(packId, serverName, initial, mode)
  return (
    <AccountFixtures>
      <CommunityModuleRouteContext
        value={{ href: "/c/channels/demo-studio/demo-general", routeCommitted: true }}
      >
        <div className="relative h-screen w-screen overflow-hidden">
          <CommunityShellLayout
            breakpoint="desktop"
            surface="detail"
            shellThemeScope={shellScope}
            serverThemeScope={serverScope}
            rail={<StoryServerRail servers={servers} />}
            sidebar={<StorySidebarTree scopeKey={`sz:${packId}`} categories={categories} serverName={serverName} />}
            main={<SafeZonePinnedConversation />}
            userBar={<StoryUserBar />}
          />
        </div>
      </CommunityModuleRouteContext>
    </AccountFixtures>
  )
}

export function SplitScreenStory({
  packId,
  serverName,
  initial,
  categories,
  mode,
  sidebarWidthPx,
  primaryWidthPx,
  secondaryChannel = "demo-stage",
  primaryPinnedBar = true,
}: {
  packId: string
  serverName: string
  initial: string
  categories: Category[]
  mode: "light" | "dark"
  sidebarWidthPx: number
  primaryWidthPx?: number
  secondaryChannel?: string
  primaryPinnedBar?: boolean
}) {
  const { servers, shellScope, serverScope } = useStoryShellModels(packId, serverName, initial, mode)
  const shellDomProps = useMemo(() => getThemeScopeDomProps(shellScope), [shellScope])
  const serverDomProps = useMemo(() => getThemeScopeDomProps(serverScope), [serverScope])
  const SidebarBackdrop = getLoadedThemePackDecorations(packId)?.sidebarBackdrop
  const SidebarFooter = getLoadedThemePackDecorations(packId)?.sidebarFooter
  const shellCls = [
    shellDomProps.className,
    "relative flex h-screen w-screen overflow-hidden bg-app-frame text-foreground",
  ].join(" ")
  const serverCls = [
    serverDomProps.className,
    "flex min-w-0 flex-1 overflow-hidden rounded-tl-xl border-t border-l border-border/50",
    "bg-background text-foreground",
  ].join(" ")

  return (
    <AccountFixtures>
      <CommunityModuleRouteContext
        value={{ href: "/c/channels/demo-studio/demo-general", routeCommitted: true }}
      >
        <div {...shellDomProps} className={shellCls}>
          <div className="relative flex h-full w-14 shrink-0 flex-col bg-app-frame">
            <StoryServerRail servers={servers} />
          </div>
          <ThemeScopeProvider scope={serverScope}>
            <div {...serverDomProps} className={serverCls}>
              <aside
                data-slot="split-sidebar-pane"
                className="relative flex h-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar"
                style={{ width: `${sidebarWidthPx}px` }}
              >
                {SidebarBackdrop && <SidebarBackdrop mode={mode} />}
                <div className="relative z-1 flex min-h-0 flex-1 flex-col pb-16">
                  <div className="flex min-h-0 flex-1 flex-col">
                    <StorySidebarTree scopeKey={`split:${packId}`} categories={categories} serverName={serverName} />
                  </div>
                  {SidebarFooter && <SidebarFooter mode={mode} />}
                </div>
              </aside>
              <section
                data-slot="split-primary-pane"
                className={
                  primaryWidthPx !== undefined
                    ? "relative flex h-full shrink-0 flex-col border-r border-border bg-background"
                    : "relative flex h-full min-w-0 flex-1 flex-col border-r border-border bg-background"
                }
                style={primaryWidthPx !== undefined ? { width: `${primaryWidthPx}px` } : undefined}
              >
                <SafeZonePinnedConversation channelName="general" embedded showPinnedBar={primaryPinnedBar} />
              </section>
              <section
                data-slot="split-secondary-pane"
                className="relative flex min-w-0 flex-1 flex-col bg-background"
              >
                <SafeZonePinnedConversation channelName={secondaryChannel} embedded />
              </section>
            </div>
          </ThemeScopeProvider>
          <div
            {...shellDomProps}
            className={`${shellDomProps.className} absolute bottom-0 left-0 z-10`}
            style={{ ...shellDomProps.style, width: `${56 + sidebarWidthPx}px` }}
          >
            <StoryUserBar />
          </div>
        </div>
      </CommunityModuleRouteContext>
    </AccountFixtures>
  )
}

export async function assertPerPaneFestiveLightsSplit(canvasElement: HTMLElement) {
  await waitFor(async () => {
    const primaryPane = canvasElement.querySelector<HTMLElement>('[data-slot="split-primary-pane"]')
    const secondaryPane = canvasElement.querySelector<HTMLElement>('[data-slot="split-secondary-pane"]')
    await expect(primaryPane).not.toBeNull()
    await expect(secondaryPane).not.toBeNull()
    const primaryBackdrop = primaryPane!.querySelector<HTMLElement>('[data-slot="community-main-backdrop"]')
    const secondaryBackdrop = secondaryPane!.querySelector<HTMLElement>('[data-slot="community-main-backdrop"]')
    await expect(primaryBackdrop).not.toBeNull()
    await expect(secondaryBackdrop).not.toBeNull()
    const pRect = primaryPane!.getBoundingClientRect()
    const pbRect = primaryBackdrop!.getBoundingClientRect()
    const sRect = secondaryPane!.getBoundingClientRect()
    const sbRect = secondaryBackdrop!.getBoundingClientRect()
    await expect(pbRect.right).toBeLessThanOrEqual(pRect.right + 1)
    await expect(sbRect.left).toBeGreaterThanOrEqual(sRect.left - 1)
    const pMotif = primaryBackdrop!.querySelector("[data-safe-zone-motif]")
    const sMotif = secondaryBackdrop!.querySelector("[data-safe-zone-motif]")
    await expect(pMotif && getComputedStyle(pMotif).display).not.toBe("none")
    await expect(sMotif && getComputedStyle(sMotif).display).not.toBe("none")
    const svgIds = Array.from(canvasElement.querySelectorAll("svg [id]")).map((el) => el.id)
    await expect(svgIds.length).toBeGreaterThan(0)
    await expect(new Set(svgIds).size).toBe(svgIds.length)
  })
}

export async function assertDynamicPartnerShell(canvasElement: HTMLElement) {
  await waitFor(async () => {
    await expect(canvasElement.querySelector('[data-theme-decoration="tokyo-ai-lab-sidebar"]')).not.toBeNull()
    await expect(
      canvasElement.querySelector('[data-theme-decoration="tokyo-ai-lab-conversation"]'),
    ).not.toBeNull()
    await expect(canvasElement.querySelector('[data-slot="channel-pinned-bar"]')).not.toBeNull()
  })
}

export async function assertNarrowDynamicPartnerSplitHidden(canvasElement: HTMLElement) {
  await waitFor(async () => {
    const sidebarBackdrop = canvasElement.querySelector('[data-theme-decoration="tokyo-ai-lab-sidebar"]')
    const narrowConv = canvasElement.querySelector(
      '[data-slot="split-primary-pane"] [data-theme-decoration="tokyo-ai-lab-conversation"]',
    )
    await expect(sidebarBackdrop).not.toBeNull()
    await expect(narrowConv).not.toBeNull()
    const sidebarMotif = sidebarBackdrop?.querySelector("[data-safe-zone-motif]")
    const convMotif = narrowConv?.querySelector("[data-safe-zone-motif]")
    await expect(sidebarMotif && getComputedStyle(sidebarMotif).display).toBe("none")
    await expect(convMotif && getComputedStyle(convMotif).display).toBe("none")
  })
}
