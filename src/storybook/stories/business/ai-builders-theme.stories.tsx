import { useMemo, useState } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"
import { USE_SERVER_DEFAULT } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { InviteAcceptClient } from "@/app/(public-community)/c/invite-shell/invite-accept-client"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { TextChannelSurface } from "@/components/community/channels/text-channel-surface"
import { ServerSettings } from "@/components/community/settings/server-settings"
import { useServerSettingsEditor } from "@/components/community/settings/server-settings-editor"
import type { SettingsSection } from "@/components/community/settings/settings-types"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import { registerLoadedThemePack } from "@/lib/theme/pack-registry-runtime"
import aiBuildersPack from "@/lib/theme/packs/ai-builders"
import { createThemeScope, ThemeScopeProvider } from "@/lib/theme/theme-scope"
import type { Category } from "@/lib/community/models/navigation"

registerLoadedThemePack("ai-builders", aiBuildersPack)

const AI_BUILDERS_SERVER_ID = "demo-studio"
const AI_BUILDERS_VIEWER = {
  id: "demo-gus",
  name: "Gus",
  discriminator: "1813",
  avatar: "/landing/people/lin.webp",
}

const AI_BUILDERS_SERVERS = [
  {
    ...DEMO_SERVERS[0]!,
    id: AI_BUILDERS_SERVER_ID,
    name: "AI Builders",
    initial: "AI",
    active: true,
    unread: false,
    mentions: 0,
    theme: "ai-builders",
  },
  ...DEMO_SERVERS.slice(1).map((server) => ({ ...server, active: false })),
]

const AI_BUILDERS_CATEGORIES: Category[] = [
  {
    id: "ab-community",
    name: "Community",
    channels: [
      { id: "demo-general", name: "general", type: "text", active: true, unread: false },
      { id: "ab-showcase", name: "ship-showcase", type: "forum", active: false, unread: true, unarchivedPostCount: 14 },
      { id: "ab-announcements", name: "announcements", type: "text", active: false, unread: false },
    ],
  },
  {
    id: "ab-chapters",
    name: "Chapters",
    channels: [
      { id: "ab-singapore", name: "singapore", type: "text", active: false, unread: true },
      { id: "ab-tokyo", name: "tokyo-seoul", type: "text", active: false, unread: false },
      { id: "ab-sf", name: "sf-bay-area", type: "text", active: false, unread: false },
    ],
  },
]

const resolveUserName = (id: string) => (id === "demo-gus" ? "Gus" : id === "demo-alli" ? "Alli" : id)

function AiBuildersFullShellExample({
  outerMode,
  mobile = false,
  mobileSurface = "detail",
}: {
  outerMode: "light" | "dark"
  mobile?: boolean
  mobileSurface?: "list" | "detail"
}) {
  const [activeChannel, setActiveChannel] = useState("demo-general")
  const shellScope = useMemo(
    () => createThemeScope({ scopeId: "story-shell", packId: "technostalgia", mode: outerMode }),
    [outerMode],
  )
  const serverScope = useMemo(
    () => createThemeScope({ scopeId: `server:${AI_BUILDERS_SERVER_ID}`, packId: "ai-builders", mode: outerMode }),
    [outerMode],
  )

  return (
    <AccountFixtures>
      <CommunityModuleRouteContext value={{ href: "/c/channels/demo-studio/demo-general", routeCommitted: true }}>
        <div className={mobile ? "relative mx-auto h-211 w-97.5 overflow-hidden border border-border" : "relative h-screen w-screen overflow-hidden"}>
          <CommunityShellLayout
            breakpoint={mobile ? "mobile" : "desktop"}
            surface={mobile ? mobileSurface : "detail"}
            shellThemeScope={shellScope}
            serverThemeScope={serverScope}
            rail={(
              <ServerRail
                servers={AI_BUILDERS_SERVERS}
                folders={[]}
                activeServerId={AI_BUILDERS_SERVER_ID}
                view="server"
                bottomInset={64}
                onHome={fn()}
                onServer={fn()}
                onServerNavigate={fn()}
              />
            )}
            sidebar={(
              <ChannelSidebarTreeOwner
                scopeKey="story:ai-builders-shell"
                categories={AI_BUILDERS_CATEGORIES}
                serverName="AI Builders"
                activeChannel={activeChannel}
                setActiveChannel={setActiveChannel}
                isAdmin
                currentUserId={AI_BUILDERS_VIEWER.id}
                serverId={AI_BUILDERS_SERVER_ID}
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
            )}
            main={(
              <TextChannelSurface
                serverId={AI_BUILDERS_SERVER_ID}
                serverParam={AI_BUILDERS_SERVER_ID}
                channelId="demo-general"
                channelName="general"
                viewer={AI_BUILDERS_VIEWER}
                notificationLevel={USE_SERVER_DEFAULT}
                onSetNotificationLevel={fn()}
                canManagePins={false}
                anchorMessageId={null}
                composerMembers={[]}
                composerMentionCandidates={undefined}
                channelRefCandidates={undefined}
                memberPanelProps={{ members: [] }}
                manageMembersDialog={null}
                uiHandlers={{}}
                onOpenProfile={fn()}
                onOpenThread={fn()}
                resolveUserName={resolveUserName}
              />
            )}
            userBar={(
              <UserBar
                breakpoint={mobile ? "mobile" : "desktop"}
                user={{ ...AI_BUILDERS_VIEWER, presence: "online", runningBotCount: 2 }}
                hasUnread={false}
                onOpenProfile={fn()}
                onEditProfile={fn()}
              />
            )}
          />
        </div>
      </CommunityModuleRouteContext>
    </AccountFixtures>
  )
}

function AiBuildersSettingsInner() {
  const [section, setSection] = useState<SettingsSection>("overview")
  const [serverTheme, setServerTheme] = useState<string | null>("ai-builders")
  const feedback = useCommunityViewSource("story-ai-builders-settings")
  const editor = useServerSettingsEditor({
    serverId: AI_BUILDERS_SERVER_ID,
    name: "AI Builders",
    desc: "Hands-on AI community across Singapore, Tokyo, Seoul, and San Francisco.",
    open: true,
    onSave: fn(),
  })
  const serverScope = useMemo(
    () => createThemeScope({ scopeId: `server:${AI_BUILDERS_SERVER_ID}`, packId: "ai-builders", mode: "dark" }),
    [],
  )
  const scopeDomProps = getThemeScopeDomProps(serverScope)

  return (
    <ThemeScopeProvider scope={serverScope}>
      <div
        {...scopeDomProps}
        className={`${scopeDomProps.className} flex min-h-screen w-full items-center justify-center bg-sidebar p-6`}
      >
        <div
          data-alook="settings-dialog"
          className="flex h-160 w-full max-w-4xl flex-col overflow-hidden rounded-xl bg-background text-foreground"
        >
          <ServerSettings
            section={section}
            setSection={setSection}
            onClose={fn()}
            guardClose={false}
            serverId={AI_BUILDERS_SERVER_ID}
            serverName="AI Builders"
            serverTheme={serverTheme}
            onUpdateTheme={setServerTheme}
            isAdmin
            isOwner
            myRole="owner"
            currentUserId={AI_BUILDERS_VIEWER.id}
            members={[]}
            editor={editor}
            captureSaveFeedback={feedback.capture}
          />
        </div>
      </div>
    </ThemeScopeProvider>
  )
}

function AiBuildersSettingsExample() {
  return (
    <AccountFixtures>
      <AiBuildersSettingsInner />
    </AccountFixtures>
  )
}

const meta = {
  title: "Web/Business/AI Builders Theme",
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    isolatedThemeSurface: true,
    docs: {
      description: {
        component: "AI Builders lazy server theme pack across scoped dark/light outer shells, Server Settings Theme Picker, Invite Landing, and mobile viewport.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const DesktopDarkShell: Story = {
  globals: { theme: "dark" },
  render: () => <AiBuildersFullShellExample outerMode="dark" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      await expect(document.body.classList.contains("alook-tn")).toBe(false)
      const surface = canvasElement.querySelector<HTMLElement>('[data-slot="community-app-surface"]')
      await expect(surface?.getAttribute("data-alook-theme")).toBe("ai-builders")
      await expect(surface?.getAttribute("data-theme-mode")).toBe("dark")
      await expect(getComputedStyle(surface!).backgroundColor).toBe("rgb(7, 9, 14)")
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-builders-sidebar"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-builders-conversation"]')).not.toBeNull()
    })
  },
}

export const DesktopLightShell: Story = {
  globals: { theme: "light" },
  render: () => <AiBuildersFullShellExample outerMode="light" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("light")
      const rail = canvasElement.querySelector<HTMLElement>("[data-community-rail]")
      const surface = canvasElement.querySelector<HTMLElement>('[data-slot="community-app-surface"]')
      await expect(rail?.getAttribute("data-alook-theme")).toBe("technostalgia")
      await expect(rail?.getAttribute("data-tn-mode")).toBe("light")
      await expect(surface?.getAttribute("data-alook-theme")).toBe("ai-builders")
      await expect(surface?.getAttribute("data-theme-mode")).toBe("light")
      await expect(getComputedStyle(surface!).backgroundColor).toBe("rgb(247, 250, 255)")
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-builders-sidebar"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-builders-conversation"]')).not.toBeNull()
    })
  },
}

export const ServerSettingsThemePicker: Story = {
  globals: { theme: "dark" },
  render: () => <AiBuildersSettingsExample />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement)
    const themeTab = await canvas.findByRole("tab", { name: /^Theme$/i })
    await userEvent.click(themeTab)
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      const aiOption = canvasElement.querySelector<HTMLElement>('[data-theme-pack-option="ai-builders"]')
      await expect(aiOption).not.toBeNull()
      await expect(aiOption?.getAttribute("aria-checked")).toBe("true")
      await expect(canvasElement.querySelector('[data-theme-pack-option="ai-agents-berlin"]')).not.toBeNull()
      await expect(canvasElement.querySelector('[data-theme-pack-option="technostalgia"]')).not.toBeNull()
    })
  },
}

export const InviteLanding: Story = {
  globals: { theme: "light" },
  render: () => <InviteAcceptClient token="storybook-ai-builders" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      const landing = canvasElement.querySelector<HTMLElement>('[data-alook="invite-landing"]')
      await expect(landing?.getAttribute("data-alook-theme")).toBe("ai-builders")
      await expect(landing?.getAttribute("data-theme-mode")).toBe("light")
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-builders-invite"]')).not.toBeNull()
    })
  },
}

export const MobileView: Story = {
  globals: { theme: "dark" },
  render: () => <AiBuildersFullShellExample outerMode="dark" mobile mobileSurface="detail" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      const surface = canvasElement.querySelector<HTMLElement>('[data-slot="community-app-surface"]')
      await expect(surface?.getAttribute("data-alook-theme")).toBe("ai-builders")
      await expect(surface!.scrollWidth).toBeLessThanOrEqual(surface!.clientWidth + 1)
    })
  },
}

export const MobileChannelList: Story = {
  globals: { theme: "dark" },
  render: () => <AiBuildersFullShellExample outerMode="dark" mobile mobileSurface="list" />,
  play: async ({ canvasElement }) => {
    await waitFor(async () => {
      await expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
      const surface = canvasElement.querySelector<HTMLElement>('[data-slot="community-app-surface"]')
      await expect(surface?.getAttribute("data-alook-theme")).toBe("ai-builders")
      await expect(canvasElement.querySelector('[data-theme-decoration="ai-builders-sidebar"]')).not.toBeNull()
    })
  },
}
