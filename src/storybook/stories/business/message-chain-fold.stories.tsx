import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { fn } from "storybook/test"
import { AccountFixtures } from "../../preview/business-fixtures"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { MessageList } from "@/components/community/messages/list/message-list"
import { MessageChainFoldRow } from "@/components/community/messages/message-chain-fold-row"
import { Composer } from "@/components/community/messages/composer/composer"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "@/components/community/messages/composer/conversation-footer-shell"
import { AppearanceSettings } from "@/components/community/settings/appearance-settings"
import { UserSettings } from "@/components/community/settings/user-settings"
import { InboxMessagePreview } from "@/components/community/shell/inbox/inbox-message-preview"
import { AppSurface } from "@/components/ui/app-surface"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { DEMO_CHANNELS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { useOptionalOpenUserSettings } from "@/hooks/community/use-open-user-settings"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { flattenMessageItems, type FlatItem } from "@/lib/community/messages/message-list-items"
import { tid } from "@/lib/community/testids"
import type { UserSettingsInitialTab } from "@/stores/community/ui-store"
import type { Msg } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

const VIEWER_ID = "demo-gus"

const MEMBERS: Member[] = [...DEMO_PROFILES.values()].map((p) => ({
  id: p.id, userId: p.id, name: p.name!, avatar: p.avatar!, avatarVersion: 0,
  discriminator: p.discriminator ?? "", status: p.presence ?? "online", sub: p.aboutMe ?? "",
  role: p.id === VIEWER_ID ? "owner" : "member",
}))

const AUTHORS: Record<string, string> = {
  "demo-gus": "Gus", "demo-tracy": "Tracy", "demo-alli": "Alli", "demo-claudette": "Claudette", "demo-maya": "Maya",
}

function storyMsg(id: string, seq: number, authorId: string, sec: number, content: string, reply?: Msg): Msg {
  return {
    id, type: "chat", seq, authorId, authorName: AUTHORS[authorId] ?? "Member", content,
    createdAt: new Date(Date.UTC(2026, 11, 22, 10, 12, 0) + sec * 1000).toISOString(),
    ...(reply ? { replyTo: { id: reply.id, authorId: reply.authorId, authorName: reply.authorName ?? "Unknown", text: reply.content ?? "" } } : {}),
  }
}

// Plain non-replyTo messages from humans & bots — must NEVER fold.
const P1 = storyMsg("plain-1", 1, "demo-tracy", 0, "Design QA starts at 3pm today.")
const P2 = storyMsg("plain-2", 2, "demo-alli", 10, "Staging build is green on port 3000.")
const P3 = storyMsg("plain-3", 3, "demo-claudette", 18, "Release checklist is pinned above.")

// Other-initiated replyTo chain (mixed human + bot): keeps Tracy's opener + ending, folds 2 replies.
const B1 = storyMsg("topic-b-root", 4, "demo-tracy", 28, "Include the export sheet fix in today's cut?")
// Viewer-initiated replyTo chain (mixed human + bot): keeps Gus's opener + ending, folds 3 replies.
const A1 = storyMsg("topic-a-root", 5, VIEWER_ID, 36, "Fix the 390px overflow in the export dialog and check dark contrast.")
const B2 = storyMsg("topic-b-step-1", 6, "demo-maya", 46, "Checked iOS safe-area insets — bottom sheet clears the home indicator.", B1)
const A2 = storyMsg("topic-a-step-1", 7, "demo-alli", 54, "Found fixed `min-w-44` footer buttons in `export-sheet.tsx`.", A1)
const B3 = storyMsg("topic-b-step-2", 8, "demo-tracy", 62, "Verified on iPhone 15 too — zero clipping on the confirm button.", B2)
const A3 = storyMsg("topic-a-step-2", 9, "demo-tracy", 70, "Confirmed on mobile Safari — secondary button pushed past 390px.", A2)
const A4 = storyMsg("topic-a-step-3", 10, "demo-claudette", 78, "Switched footer to a responsive stack below `640px` (`44px` targets).", A3)
const B4 = storyMsg("topic-b-final", 11, "demo-alli", 86, "Both mobile checks passed — safe to include today.", B3)
const A5 = storyMsg("topic-a-final", 12, "demo-alli", 94, "Fixed 390px overflow and verified Light & Dark contrast. Ready for review.", A4)
const VIEWER_CENTRIC_CHANNEL: Msg[] = [P1, P2, P3, B1, A1, B2, A2, B3, A3, A4, B4, A5]

// Viewer mid-chain reply splits one mixed human/bot replyTo chain into 2 clean folds.
const S0 = storyMsg("split-root", 1, "demo-tracy", 0, "Can we ship the export sheet fix alongside the Inbox connector alignment?")
const S1 = storyMsg("split-s1", 2, "demo-alli", 15, "Checked `export-sheet.tsx` — footer buttons kept a fixed `min-w-44` row.", S0)
const S2 = storyMsg("split-s2", 3, "demo-claudette", 28, "Switched the footer to a responsive stack below `640px` with `44px` touch targets.", S1)
const S3 = storyMsg("split-s3", 4, "demo-tracy", 42, "Export sheet looks clean on desktop and mobile. Want us to check Inbox cards too?", S2)
const SV = storyMsg("split-viewer", 5, VIEWER_ID, 58, "Yes — also align the Inbox card connectors to 32px avatars and check dark mode rails.", S3)
const S4 = storyMsg("split-s4", 6, "demo-claudette", 72, "Aligned `InboxUnreadMessages` to `avatarSize=32` (`left: 15px`) and bridged `gap-1` from one side only.", SV)
const S5 = storyMsg("split-s5", 7, "demo-tracy", 86, "Double-checked Dark mode in the Inbox popover — zero seam dot on the rail.", S4)
const S6 = storyMsg("split-s6", 8, "demo-alli", 100, "Inbox cards are wired with 32px avatar alignment and clean Light & Dark rails.", S5)
const MID_THREAD_VIEWER_SPLIT: Msg[] = [S0, S1, S2, S3, SV, S4, S5, S6]

function ChannelPane({
  paneId, channelId, messages, label, isMobile = false, defaultExpandIndex, className,
}: {
  paneId: string; channelId: string; messages: Msg[]; label?: string; isMobile?: boolean; defaultExpandIndex?: number; className?: string
}) {
  const paneRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (defaultExpandIndex === undefined) return
    let cancelled = false
    const tryExpand = (attempt = 0) => {
      if (cancelled) return
      const triggers = paneRef.current?.querySelectorAll<HTMLButtonElement>(`[data-testid="${tid.messageChainFold}"][aria-expanded="false"]`)
      const target = triggers?.[defaultExpandIndex]
      if (target) {
        target.click()
        return
      }
      if (attempt < 10) requestAnimationFrame(() => tryExpand(attempt + 1))
    }
    requestAnimationFrame(() => tryExpand())
    return () => { cancelled = true }
  }, [defaultExpandIndex])
  return (
    <div ref={paneRef} data-testid={paneId} className={className ?? "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5"}>
      {label ? <div className="px-1 text-xs font-medium text-muted-foreground">{label}</div> : null}
      <AppSurface className={isMobile
        ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        : "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius) border border-border/50"
      }>
        <ChannelHeader channel="design-review" kind="text" rightPanel={null} onToggle={fn()} onSetNotifLevel={fn()} />
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <ConversationFooterSlotProvider reserveAccessorySlot>
            <div data-slot="community-message-list-clip" className="relative z-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <MessageList
                channelId={channelId}
                channel="design-review"
                messages={messages}
                viewerUserId={VIEWER_ID}
                historyStartKnown
                onOpenThread={fn()}
                onReply={fn()}
                onCopy={fn()}
              />
            </div>
            <ConversationFooterShell className="relative z-1">
              <Composer channel="design-review" context="channel" members={MEMBERS} sendContract="accepted" autoFocus={false} onAcceptSend={() => true} />
            </ConversationFooterShell>
          </ConversationFooterSlotProvider>
        </div>
      </AppSurface>
    </div>
  )
}

function DesktopLightSideBySideScene() {
  const [serverId, setServerId] = useState(DEMO_SERVERS[0]!.id)
  const [channelId, setChannelId] = useState("demo-design-review")
  return (
    <div className="flex h-screen w-full gap-2 overflow-hidden bg-(--app-frame) p-2">
      <div className="hidden w-14 shrink-0 overflow-hidden lg:block">
        <ServerRail servers={DEMO_SERVERS} folders={[]} activeServerId={serverId} view="server" bottomInset={0} onHome={fn()} onServer={fn()} onServerNavigate={setServerId} />
      </div>
      <div className="hidden w-56 shrink-0 overflow-hidden rounded-(--shell-radius) bg-sidebar lg:block">
        <ChannelSidebarTreeOwner
          scopeKey={`chain-fold-story:${serverId}`} categories={DEMO_CHANNELS[serverId] ?? []} serverName="Studio"
          activeChannel={channelId} setActiveChannel={setChannelId} isAdmin currentUserId={VIEWER_ID} serverId={serverId}
          onOpenSettings={fn()} onCreateChannel={fn()} onCreateCategory={fn()} onUpdateCategory={fn()}
        />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 gap-2">
        <ChannelPane
          paneId="chain-fold-pane-collapsed"
          channelId="story-chain-fold-light-collapsed"
          messages={VIEWER_CENTRIC_CHANNEL}
          label="Collapsed: plain messages unfolded + 2 mixed replyTo chains"
        />
        <ChannelPane
          paneId="chain-fold-pane-expanded"
          channelId="story-chain-fold-light-expanded"
          messages={VIEWER_CENTRIC_CHANNEL}
          defaultExpandIndex={1}
          label="Expanded (single-open accordion)"
          className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 sm:flex"
        />
      </div>
    </div>
  )
}

function StoryUserSettingsHost({ children }: { children: ReactNode }) {
  const registry = useOptionalCommunityDbRegistry()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [initialTab, setInitialTab] = useState<UserSettingsInitialTab>("profile")
  const openUserSettings = useCallback((tab?: UserSettingsInitialTab) => {
    setInitialTab(typeof tab === "string" ? tab : "profile")
    setSettingsOpen(true)
  }, [])
  useEffect(() => {
    registry?.runtime.ui.actions.registerUiHandlers({ openUserSettings })
  }, [openUserSettings, registry])
  return (
    <>
      {children}
      <Dialog open={settingsOpen} onOpenChange={(open) => { setSettingsOpen(open); if (!open) setInitialTab("profile") }}>
        <DialogContent
          data-alook="settings-dialog"
          className="flex h-full max-h-full w-full max-w-none flex-col gap-0 overflow-hidden rounded-none p-0 sm:h-[calc(100%-4rem)] sm:max-h-180 sm:w-[calc(100%-4rem)] sm:max-w-4xl sm:rounded-xl"
          showCloseButton={false}
        >
          <UserSettings
            initialTab={initialTab}
            billingEnabled={false}
            computerUseEnabled={false}
            onClose={() => { setSettingsOpen(false); setInitialTab("profile") }}
            userId={VIEWER_ID}
            userName="Gus"
            userEmail="gus@alook.ai"
            aboutMe="Building Alook."
            avatar={DEMO_PROFILES.get(VIEWER_ID)?.avatar ?? "G"}
            statusEmoji={null}
            statusText={null}
            onSave={fn()}
            onLogout={fn()}
            onAccountDeleted={async () => {}}
          />
        </DialogContent>
      </Dialog>
    </>
  )
}

function InboxCardPreviewPane({ label, defaultExpanded }: { label: string; defaultExpanded: boolean }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => (defaultExpanded ? new Set(["topic-a-step-1"]) : new Set()))
  const openFoldSettings = useOptionalOpenUserSettings("appearance")
  const items = flattenMessageItems(
    VIEWER_CENTRIC_CHANNEL, undefined, false, false, false, VIEWER_ID, undefined, undefined, false, undefined, undefined, true,
    { enabled: true, viewerUserId: VIEWER_ID, expandedGroups: expanded },
  ).filter((item): item is Extract<FlatItem, { kind: "message" | "message_chain_fold" }> => item.kind === "message" || item.kind === "message_chain_fold")

  return (
    <div className="flex w-full max-w-108 flex-col gap-1.5">
      <div className="px-1 text-xs font-medium text-muted-foreground">{label}</div>
      <div className="flex flex-col overflow-hidden rounded-3xl border border-border/60 bg-card p-4 shadow-(--e1)">
        <div className="mb-2 flex items-center justify-between border-b border-border/50 pb-2 text-xs font-semibold text-foreground">
          <span># design-review</span>
          <span className="font-normal text-muted-foreground">Inbox card (32px avatars)</span>
        </div>
        <div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
          {items.map((item, index) => item.kind === "message_chain_fold" ? (
            <div key={item.key} data-message-controls="" className="flow-root min-w-0" style={{ paddingBlock: `${index === 0 ? 8 : (item.paddingTop ?? 6)}px 0px` }}>
              <MessageChainFoldRow
                count={item.count} expanded={item.expanded} participants={item.participants} replyTo={item.replyTo}
                avatarSize={32} groupId={item.groupId} memberIds={item.memberIds}
                onToggleGroup={(groupId) => setExpanded((prev) => (prev.has(groupId) ? new Set() : new Set([groupId])))}
                onJumpTo={fn()}
                onOpenFoldSettings={openFoldSettings}
              />
            </div>
          ) : (
            <InboxMessagePreview key={item.key} rowKey={item.key} message={item.m} first={index === 0} viewerUserId={VIEWER_ID} chainRole={item.chainRole} paddingTop={item.paddingTop} paddingBottom={item.paddingBottom} />
          ))}
        </div>
      </div>
    </div>
  )
}

const meta = {
  title: "Web/Business/Message chain fold",
  component: MessageChainFoldRow,
  tags: ["ai-generated"],
  parameters: { layout: "fullscreen" },
  decorators: [(Story) => <AccountFixtures><StoryUserSettingsHost><Story /></StoryUserSettingsHost></AccountFixtures>],
} satisfies Meta<typeof MessageChainFoldRow>

export default meta
type Story = StoryObj<typeof meta>

const STORY_ARGS = {
  count: 3, expanded: false, participants: [{ id: "demo-alli", name: "Alli" }], groupId: "topic-a-step-1", onToggleGroup: fn(),
}

export const DesktopLightComparison: Story = {
  args: STORY_ARGS,
  render: () => <DesktopLightSideBySideScene />,
}

export const DesktopDarkWithPreference: Story = {
  args: STORY_ARGS,
  globals: { theme: "dark" },
  render: () => (
    <div className="flex h-screen w-full gap-2.5 overflow-hidden bg-(--app-frame) p-2.5">
      <ChannelPane
        paneId="chain-fold-pane-collapsed"
        channelId="story-chain-fold-dark-collapsed"
        messages={VIEWER_CENTRIC_CHANNEL}
        label="Collapsed: plain messages unfolded + 2 mixed replyTo chains"
      />
      <ChannelPane
        paneId="chain-fold-pane-expanded"
        channelId="story-chain-fold-dark-expanded"
        messages={VIEWER_CENTRIC_CHANNEL}
        defaultExpandIndex={1}
        label="Expanded (single-open accordion)"
        className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 sm:flex"
      />
      <div className="hidden w-92 shrink-0 flex-col gap-1.5 lg:flex">
        <div className="px-1 text-xs font-medium text-muted-foreground">User Settings → Appearance</div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-(--shell-radius) border border-border/50 bg-(--settings-frame) p-5">
          <div className="mb-5 border-b border-border/60 pb-3">
            <h2 className="text-base font-semibold tracking-tight text-foreground">Appearance</h2>
            <p className="mt-1 text-xs text-muted-foreground">Personal display preferences saved locally for your account.</p>
          </div>
          <AppearanceSettings />
        </div>
      </div>
    </div>
  ),
}

export const MobileLightChannel: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex h-screen w-full overflow-hidden bg-background">
      <ChannelPane paneId="chain-fold-pane-mobile" channelId="story-chain-fold-mobile-light" messages={VIEWER_CENTRIC_CHANNEL} isMobile />
    </div>
  ),
}

export const InboxCardComparison: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-4 bg-(--app-frame) p-4 lg:flex-row lg:items-start">
      <InboxCardPreviewPane label="Inbox card — Collapsed" defaultExpanded={false} />
      <InboxCardPreviewPane label="Inbox card — Expanded" defaultExpanded={true} />
    </div>
  ),
}

export const MidThreadHumanSplit: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex h-screen w-full gap-2.5 overflow-hidden bg-(--app-frame) p-2.5">
      <ChannelPane
        paneId="chain-fold-split-pane"
        channelId="story-chain-fold-viewer-split"
        messages={MID_THREAD_VIEWER_SPLIT}
        label="Viewer mid-chain reply splits one mixed human/bot replyTo chain into 2 folds"
      />
      <ChannelPane
        paneId="chain-fold-split-expanded-pane"
        channelId="story-chain-fold-viewer-split-expanded"
        messages={MID_THREAD_VIEWER_SPLIT}
        defaultExpandIndex={0}
        label="Upper fold expanded (opening + 2 replies + replied-to + viewer reply)"
        className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 sm:flex"
      />
    </div>
  ),
}
