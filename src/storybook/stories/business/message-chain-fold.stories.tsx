import { useEffect, useRef, useState } from "react"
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
import { InboxMessagePreview } from "@/components/community/shell/inbox/inbox-message-preview"
import { AppSurface } from "@/components/ui/app-surface"
import { DEMO_CHANNELS, DEMO_PROFILES, DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { flattenMessageItems, type FlatItem } from "@/lib/community/messages/message-list-items"
import type { Msg } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

const DEMO_BOT_IDS = new Set(["demo-alli", "demo-claudette", "demo-maya"])

const MEMBERS: Member[] = [...DEMO_PROFILES.values()].map((p) => ({
  id: p.id, userId: p.id, name: p.name!, avatar: p.avatar!, avatarVersion: 0,
  discriminator: p.discriminator ?? "", status: p.presence ?? "online", sub: p.aboutMe ?? "",
  role: p.id === "demo-gus" ? "owner" : "member",
}))

const AUTHORS: Record<string, string> = {
  "demo-gus": "Gus", "demo-tracy": "Tracy", "demo-alli": "Alli", "demo-claudette": "Claudette", "demo-maya": "Maya",
}

function storyMsg(id: string, seq: number, authorId: string, sec: number, content: string, reply?: Msg): Msg {
  return {
    id, type: "chat", seq, authorId, authorName: AUTHORS[authorId] ?? "Bot", content,
    createdAt: new Date(Date.UTC(2026, 11, 22, 10, 12, 0) + sec * 1000).toISOString(),
    ...(reply ? { replyTo: { id: reply.id, authorId: reply.authorId, authorName: reply.authorName ?? "Unknown", text: reply.content ?? "" } } : {}),
  }
}

const A1 = storyMsg("topic-a-root", 1, "demo-gus", 0, "Can you fix the 390px overflow in the export dialog and check dark mode contrast?")
const B1 = storyMsg("topic-b-root", 2, "demo-tracy", 9, "In parallel, can someone refresh the mobile screenshots in the release notes draft?")
const A2 = storyMsg("topic-a-step-1", 3, "demo-alli", 22, "Checked `export-sheet.tsx` — the footer kept fixed `min-w-44` buttons on one row.", A1)
const A3 = storyMsg("topic-a-step-2", 4, "demo-claudette", 31, "Switched the footer to a responsive stack below `640px` with `44px` touch targets.", A2)
const A4 = storyMsg("topic-a-step-3", 5, "demo-claudette", 40, "Verified dark mode tokens (`--surface-raised` and `--tn-line`) — both clear WCAG AA.", A3)
const A5 = storyMsg("topic-a-final", 6, "demo-alli", 48, "Fixed the 390px overflow in the export sheet and verified Light & Dark contrast. Ready for a quick look.", A4)
const B2 = storyMsg("topic-b-step-1", 7, "demo-maya", 56, "Audited the release notes draft — found two outdated mobile captures in section 2.", B1)
const B3 = storyMsg("topic-b-step-2", 8, "demo-maya", 64, "Captured fresh 390px light and dark previews and updated their alt descriptions.", B2)
const B4 = storyMsg("topic-b-final", 9, "demo-maya", 70, "Release notes are updated with the new 390px mobile captures — ready whenever you want to publish.", B3)
const TWO_TOPIC_BURSTS: Msg[] = [A1, B1, A2, A3, A4, A5, B2, B3, B4]

const S0 = storyMsg("split-root", 1, "demo-gus", 0, "Can you fix the 390px overflow in the export sheet and check dark mode contrast?")
const S1 = storyMsg("split-b1", 2, "demo-alli", 15, "Checked `export-sheet.tsx` — footer buttons kept a fixed `min-w-44` row.", S0)
const S2 = storyMsg("split-b2", 3, "demo-claudette", 28, "Switched the footer to a responsive stack below `640px` with `44px` touch targets.", S1)
const S3 = storyMsg("split-b3", 4, "demo-alli", 42, "Export sheet overflow is fixed on desktop and mobile. Want us to check Inbox cards too?", S2)
const SH = storyMsg("split-h1", 5, "demo-gus", 58, "Yes — also align the Inbox card connectors to 32px avatars and check dark mode rails.", S3)
const S4 = storyMsg("split-b4", 6, "demo-claudette", 72, "Aligned `InboxUnreadMessages` to `avatarSize=32` (`left: 15px`) and bridged `gap-1` from one side only.", SH)
const S5 = storyMsg("split-b5", 7, "demo-maya", 86, "Switched connector and rail tokens to opaque `--chain-rail` (`alpha = 1`) across Light and Dark.", S4)
const S6 = storyMsg("split-b6", 8, "demo-alli", 100, "Inbox cards are wired with 32px avatar alignment and zero dark-mode rail overlap dots.", S5)
const MID_THREAD_HUMAN_SPLIT: Msg[] = [S0, S1, S2, S3, SH, S4, S5, S6]

function ChannelPane({
  paneId, channelId, messages, label, isMobile = false, defaultExpandFirstChain = false, className,
}: {
  paneId: string; channelId: string; messages: Msg[]; label?: string; isMobile?: boolean; defaultExpandFirstChain?: boolean; className?: string
}) {
  const paneRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!defaultExpandFirstChain) return
    paneRef.current?.querySelector<HTMLButtonElement>('[data-slot="message-chain-fold-trigger"][aria-expanded="false"]')?.click()
  }, [defaultExpandFirstChain])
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
                viewerUserId="demo-gus"
                botAuthorIds={DEMO_BOT_IDS}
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
          activeChannel={channelId} setActiveChannel={setChannelId} isAdmin currentUserId="demo-gus" serverId={serverId}
          onOpenSettings={fn()} onCreateChannel={fn()} onCreateCategory={fn()} onUpdateCategory={fn()}
        />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 gap-2">
        <ChannelPane paneId="chain-fold-pane-collapsed" channelId="story-chain-fold-light-collapsed" messages={TWO_TOPIC_BURSTS} label="Collapsed (2 concurrent bursts)" />
        <ChannelPane paneId="chain-fold-pane-expanded" channelId="story-chain-fold-light-expanded" messages={TWO_TOPIC_BURSTS} defaultExpandFirstChain label="Topic A expanded (single-open)" className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 md:flex" />
      </div>
    </div>
  )
}

function InboxCardPreviewPane({ label, defaultExpanded }: { label: string; defaultExpanded: boolean }) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => (defaultExpanded ? new Set(["topic-a-step-1"]) : new Set()))
  const items = flattenMessageItems(
    TWO_TOPIC_BURSTS, undefined, false, false, false, "demo-gus", undefined, undefined, false, undefined, undefined, true,
    { enabled: true, botAuthorIds: DEMO_BOT_IDS, expandedGroups: expanded },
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
              />
            </div>
          ) : (
            <InboxMessagePreview key={item.key} rowKey={item.key} message={item.m} first={index === 0} viewerUserId="demo-gus" chainRole={item.chainRole} paddingTop={item.paddingTop} paddingBottom={item.paddingBottom} />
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
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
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
      <ChannelPane paneId="chain-fold-pane-collapsed" channelId="story-chain-fold-dark-collapsed" messages={TWO_TOPIC_BURSTS} label="Collapsed (2 concurrent bursts)" />
      <ChannelPane paneId="chain-fold-pane-expanded" channelId="story-chain-fold-dark-expanded" messages={TWO_TOPIC_BURSTS} defaultExpandFirstChain label="Topic A expanded (single-open)" className="hidden min-h-0 min-w-0 flex-1 flex-col gap-1.5 md:flex" />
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
      <ChannelPane paneId="chain-fold-pane-mobile" channelId="story-chain-fold-mobile-light" messages={TWO_TOPIC_BURSTS} isMobile />
    </div>
  ),
}

export const InboxCardComparison: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex min-h-screen w-full flex-col items-center justify-center gap-4 bg-(--app-frame) p-4 lg:flex-row lg:items-start">
      <InboxCardPreviewPane label="Inbox card — Collapsed" defaultExpanded={false} />
      <InboxCardPreviewPane label="Inbox card — Topic A expanded" defaultExpanded={true} />
    </div>
  ),
}

export const MidThreadHumanSplit: Story = {
  args: STORY_ARGS,
  render: () => (
    <div className="flex h-screen w-full gap-2.5 overflow-hidden bg-(--app-frame) p-2.5">
      <ChannelPane paneId="chain-fold-split-pane" channelId="story-chain-fold-human-split" messages={MID_THREAD_HUMAN_SPLIT} label="Upper (B1+B2 -> B3) & Lower (B4+B5 -> B6) folded around mid-thread human reply" />
    </div>
  ),
}
