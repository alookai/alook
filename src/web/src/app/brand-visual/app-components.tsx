"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { Dialog } from "@/components/ui/dialog"
import { ReactionDetailsDialog } from "@/components/community/messages/message-reactions"
import { MessageShareDialog } from "@/components/community/messages/message-share-dialog"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { Message } from "@/components/community/messages/message"
import { TypingIndicator } from "@/components/community/messages/typing-indicator"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { InboxPopover } from "@/components/community/shell/inbox/community-inbox-popover"
import { InboxMessagePreview } from "@/components/community/shell/inbox/inbox-message-preview"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import {
  buildDemoUnreadServers, DEMO_ACTIVE_SESSIONS_SNAPSHOT, DEMO_CHANNELS,
  DEMO_MESSAGES, DEMO_PROFILES, DEMO_SERVERS,
} from "@/components/home/landing-interactive-shell-data"
import { LANDING_HUMAN_AVATARS } from "@/components/home/landing-human-avatars"
import { MemberList } from "@/components/community/members/member-list"
import { EmptyState } from "@/components/community/empty-state"
import { DateDivider, NewDivider } from "@/components/community/dividers"
import { ConversationResolutionErrorFrame } from "@/components/community/channels/conversation-resolution-error-frame"
import { MessageListSkeleton } from "@/components/community/messages/list/message-list-view"
import { Button } from "@/components/ui/button"
import { messageNotification } from "@/components/ui/toast"
import { applyMessageReaction, type Msg, type RenderMsg } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { Inbox } from "@/components/icons/lucide";
import { BotFormFields } from "@/components/community/bots/bot-form-fields"
import { CreateChannelDialog } from "@/components/community/settings/create-channel-dialog"
import { MachineCard } from "@/components/community/machines/machine-card"
import type { MachineSummary } from "@/lib/community/bots/machines"
import type { AvatarDraft } from "@/lib/avatar/model"
import { useAvatarDraftPreview } from "@/hooks/use-avatar-draft-preview"
import { ForumView } from "@/components/community/channels/forum/forum-view"
import type { ForumThread } from "@/lib/community/models/message"
import { renderBotMachineGroup } from "@/components/community/bots/bot-list-machine-group"
import type { BotListController, BotMachineGroup } from "@/components/community/bots/bot-list-types"
import { Composer } from "@/components/community/messages/composer/composer"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "@/components/community/messages/composer/conversation-footer-shell"
import s from "./brand-visual.module.css"

export function Fixtures({ children, accountId = null }: { children: ReactNode; accountId?: string | null }) {
  return <FixtureOwner key={JSON.stringify(accountId)} accountId={accountId}>{children}</FixtureOwner>
}

function FixtureOwner({ children, accountId }: { children: ReactNode; accountId: string | null }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }))
  const [registry] = useState(() => {
    const registry = createCommunityDbRegistry(queryClient, accountId)
    if (accountId) registry.runtime.ws.actions.activateProfileAccount(accountId)
    return registry
  })
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (disposeTimer.current !== null) clearTimeout(disposeTimer.current)
    return () => {
      disposeTimer.current = setTimeout(() => { void registry.cleanup().finally(() => queryClient.clear()) }, 0)
    }
  }, [registry, queryClient])
  return (
    <CommunityPreviewProfileOwner profiles={DEMO_PROFILES}>
      <CommunityPreviewNavigation value={true}>
        <QueryClientProvider client={queryClient}>
          <CommunityDbProvider registry={registry}>{children}</CommunityDbProvider>
        </QueryClientProvider>
      </CommunityPreviewNavigation>
    </CommunityPreviewProfileOwner>
  )
}

export function Specimen({ label, note, className, children }: { label: string; note?: string; className?: string; children: ReactNode }) {
  return (
    <figure className={`${s.specimen} ${className ?? ""}`}>
      <figcaption><b>{label}</b>{note ? <span>{note}</span> : null}</figcaption>
      <div className={s.specimenBody}>{children}</div>
    </figure>
  )
}

const MESSAGES = (DEMO_MESSAGES["demo-general"] ?? []).slice(0, 4)
const SEED_REACTIONS: Msg["reactions"] = [
  { emoji: "👍", count: 2, me: false, userIds: ["demo-shelly", "demo-tracy"] },
  { emoji: "🎨", count: 1, me: true, userIds: ["demo-gus"] },
]
const MEMBERS: Member[] = [...DEMO_PROFILES.values()].map((p) => ({
  id: p.id, userId: p.id, name: p.name!, avatar: p.avatar!, avatarVersion: 0, discriminator: p.discriminator ?? "",
  status: p.presence ?? "online", sub: p.aboutMe ?? "", role: p.id === "demo-gus" ? "owner" : "member",
}))
const MACHINES = [
  { id: "m-mac", displayName: "Gus's MacBook", hostname: "gus-mbp", platform: "darwin", arch: "arm64", daemonVersion: "0.9.4", status: "online", lastSeenAt: new Date().toISOString(), availableRuntimes: [{ id: "claude", version: "2.1.0", status: "healthy" }, { id: "codex-app", version: "0.42.0", status: "healthy" }, { id: "codex-cli", version: "0.42.0", status: "healthy" }, { id: "agy", version: "0.8.0", status: "healthy" }, { id: "cursor", status: "unhealthy", lastError: "spawn_enoent" }, { id: "pi", status: "unhealthy", lastError: "not_signed_in" }] },
  { id: "m-box", displayName: "Studio box", hostname: "studio", platform: "linux", arch: "x64", daemonVersion: "0.9.1", status: "offline", lastSeenAt: new Date(Date.now() - 36e5 * 5).toISOString(), availableRuntimes: [] },
] as unknown as MachineSummary[]
const POSTS: ForumThread[] = [
  { title: "Homepage hero: which object leads?", author: "demo-gus", tags: ["design", "landing"], preview: "CD player or the beige Mac? I lean Mac with a sticker.", n: 6 },
  { title: "Phone flow notes from the first visit", author: "demo-shelly", tags: ["bug"], preview: "The profile sheet covers the composer on small phones.", n: 3 },
  { title: "Weekly release room recap", author: "demo-alli", tags: ["archived"], preview: "Shipped the inbox tabs and the frameless dialogs.", n: 2 },
].map((p, i) => {
  const who = DEMO_PROFILES.get(p.author)
  return {
    id: `post-${i}`, name: p.title, messageCount: p.n, lastMessageAt: new Date(Date.now() - i * 36e5).toISOString(),
    parent: { authorName: who?.name ?? "", text: p.preview }, authorId: p.author, authorAvatar: who?.avatar ?? "", authorAvatarVersion: 0,
    openerMessageId: `opener-${i}`, tags: p.tags, preview: p.preview,
    participants: [...DEMO_PROFILES.values()].slice(0, 3).map((x) => ({ id: x.id, name: x.name ?? "", avatar: x.avatar ?? "", avatarVersion: 0 })),
    participantCount: 3 + i,
  } as unknown as ForumThread
})
const noop = () => {}

function boardBotController(collapsed: Set<string>, setCollapsed: BotListController["setCollapsedMachines"]): BotListController {
  return {
    bringMachineOnline: noop, chatWithBot: noop, collapsedMachines: collapsed, groupRefs: { current: {} }, highlightId: null,
    machineName: () => "Gus's MacBook", openActivity: noop, openMemberships: noop, pendingActiveBotIds: new Set<string>(),
    profilesByUserId: new Map([...DEMO_PROFILES.values()].map((p) => [p.id, p])), setBotActive: async () => {}, setBugReportBot: noop,
    setBugReportOpen: noop, setCollapsedMachines: setCollapsed, setConfirmDelete: noop, setConfirmReset: noop, setConfirmResetMachine: noop,
    setEditOpen: noop, setEditingBot: noop,
  } as unknown as BotListController
}
const BOT_GROUP = {
  machineId: "m-mac",
  machine: null,
  bots: ["demo-alli", "demo-cecilia"].map((id) => {
    const p = DEMO_PROFILES.get(id)
    return { id, name: p?.name ?? id, image: p?.avatar ?? "", isActive: true, runtime: "claude", modelName: "claude-opus-5-5", usage: null }
  }),
} as unknown as BotMachineGroup
const TOASTS = [
  { type: "success", title: "Bot created", description: "Alli is ready on your Mac." },
  { type: "warning", title: "Machine update available", description: "Update to get more features." },
  { type: "error", title: "Couldn't send", description: "Check your connection and try again." },
] as const

const REACTION_DIALOG_MSG_ID = "brand-msg-reactions"
const REACTION_DIALOG_ITEMS: NonNullable<Msg["reactions"]> = [
  { emoji: "👍", count: 4, me: true, userIds: ["demo-claudette", "demo-alli", "demo-cecilia", "demo-gus"] },
  { emoji: "🎨", count: 2, me: false, userIds: ["demo-alli", "demo-gus"] },
]

function ReactionDetailsLauncher() {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [emoji, setEmoji] = useState<string>("👍")
  return (
    <>
      <Button
        variant="outline"
        onClick={() => {
          client.setQueryData(
            communityKeys.reactionDetails(REACTION_DIALOG_MSG_ID),
            {
              messageId: REACTION_DIALOG_MSG_ID,
              scope: { kind: "server", serverId: "demo-studio", channelId: "demo-general" },
              actors: ["demo-claudette", "demo-alli", "demo-cecilia", "demo-gus"].map((userId) => ({
                userId,
                profilePresent: true,
              })),
              observed: true,
            },
            { updatedAt: Date.now() + 365 * 864e5 },
          )
          setMounted(true)
          setOpen(true)
        }}
      >
        Open Reaction details
      </Button>
      <Dialog
        open={open}
        onOpenChange={setOpen}
        onOpenChangeComplete={(nextOpen) => {
          if (!nextOpen) setMounted(false)
        }}
      >
        {(open || mounted) ? (
          <ReactionDetailsDialog
            open={open}
            messageId={REACTION_DIALOG_MSG_ID}
            authorId="demo-gus"
            authorName="Gus"
            authorAvatar={LANDING_HUMAN_AVATARS.gus}
            createdAt="2026-10-21T14:15:00.000Z"
            messagePreview="Treat every new feature as a chance to **consolidate** existing UI — @Claudette#5211 please double-check `Tabs` and shared primitives before we merge."
            reactions={REACTION_DIALOG_ITEMS}
            selectedEmoji={emoji}
            onSelectedEmojiChange={setEmoji}
          />
        ) : null}
      </Dialog>
    </>
  )
}

const SHARE_LONG_MESSAGES: RenderMsg[] = [
  {
    id: "share-demo-1",
    type: "chat",
    authorId: "demo-alli",
    grouped: false,
    content: [
      "Re-verified dialog scroll containment and mobile horizontal overflow across all viewports.",
      "",
      "- **Dialog scroll containment**: outer `[data-slot=\"dialog-content\"]` uses `overflow-hidden` so Technostalgia's `::before/::after` sticker border stays locked on tall lists.",
      "- **Long inline code wrap**: `https://alook.ai/c/Studio#1042/design-review?share=long_unbroken_token_for_mobile_wrap_regression_check_20261201` stays cleanly inside the card.",
    ].join("\n"),
    createdAt: "2026-10-21T14:15:00.000Z",
  },
  {
    id: "share-demo-2",
    type: "chat",
    authorId: "demo-gus",
    grouped: false,
    content: "Great — ship once CI passes and send the mobile screenshots here.",
    createdAt: "2026-10-21T14:17:00.000Z",
  },
]

const SHARE_IMAGE_MESSAGE: RenderMsg = {
  id: "share-demo-img",
  type: "chat",
  authorId: "demo-gus",
  grouped: false,
  content: "Portrait screenshot without explicit width/height metadata:",
  createdAt: "2026-10-21T14:20:00.000Z",
  attachments: [
    {
      id: "att-share-portrait",
      kind: "image",
      name: "mobile-screenshot.png",
      url: "/icon-512.png",
      contentType: "image/png",
      sizeBytes: 184320,
    },
  ],
}

function ShareImageLauncher() {
  const [mode, setMode] = useState<"long" | "image" | null>(null)
  return (
    <>
      <Button variant="outline" onClick={() => setMode("long")}>Share 2 messages</Button>
      <Button variant="outline" onClick={() => setMode("image")}>Share image message</Button>
      {mode ? (
        <Fixtures accountId="demo-gus">
          <MessageShareDialog
            m={mode === "long" ? SHARE_LONG_MESSAGES : SHARE_IMAGE_MESSAGE}
            open
            onClose={() => setMode(null)}
          />
        </Fixtures>
      ) : null}
    </>
  )
}

const INBOX_DEMO_DM_MESSAGES: Msg[] = [
  { id: "dm-u1", type: "chat", seq: 1, authorId: "demo-alli", authorName: "Alli", createdAt: "2026-10-21T09:14:00.000Z", content: "Quick check — tried the updated DM layout in Inbox?" },
  { id: "dm-u2", type: "chat", seq: 2, authorId: "demo-alli", authorName: "Alli", createdAt: "2026-10-21T09:14:40.000Z", content: "Drops the avatar and name, keeps the standard message format and timestamp." },
  { id: "dm-u3", type: "chat", seq: 3, authorId: "demo-alli", authorName: "Alli", createdAt: "2026-10-21T09:15:10.000Z", content: "Ready to merge whenever you are." },
  { id: "dm-u4", type: "chat", seq: 4, authorId: "demo-alli", authorName: "Alli", createdAt: "2026-10-21T09:28:00.000Z", content: "Also checked dark mode and code blocks — spacing looks clean." },
]

export function AppComponents() {
  const [server, setServer] = useState(DEMO_SERVERS[0]?.id ?? "")
  const [railView, setRailView] = useState<"dm" | "threads" | "server">("server")
  const [channel, setChannel] = useState("demo-general")
  const [inboxOpen, setInboxOpen] = useState(false)
  const [inboxReadIds, setInboxReadIds] = useState<Set<string>>(() => new Set())
  const [inboxUnmarkedIds, setInboxUnmarkedIds] = useState<Set<string>>(() => new Set())
  const [reactions, setReactions] = useState(SEED_REACTIONS)
  const [retrying, setRetrying] = useState(false)
  const [botName, setBotName] = useState("Pixel")
  const [botDesc, setBotDesc] = useState("")
  const [avatar, setAvatar] = useState<AvatarDraft>({ kind: "procedural", image: DEMO_PROFILES.get("demo-alli")?.avatar ?? "" })
  useAvatarDraftPreview(avatar)
  const [channelOpen, setChannelOpen] = useState(false)
  const [tag, setTag] = useState("All")
  const [collapsedMachines, setCollapsedMachines] = useState<Set<string>>(new Set())
  const [sent, setSent] = useState<Msg[]>([])
  // Relative times ("Active 1h ago") depend on the clock; render those specimens after mount.
  const mounted = useHydratedClient()
  // The real bot form autofocuses its name; on this board, keep the page at the top.
  useEffect(() => {
    const el = document.activeElement
    if (el instanceof HTMLElement && el.id === "bot-name") { el.blur(); window.scrollTo(0, 0) }
  }, [])
  const react = (emoji: string) => setReactions((r) => applyMessageReaction(r, emoji, "demo-gus", !(r ?? []).some((x) => x.emoji === emoji && x.me), "demo-gus"))
  const messages = MESSAGES.map((m, i) => {
    if (i === 0) {
      return {
        ...m,
        thread: {
          id: "brand-thread-1",
          name: "Thread",
          messageCount: 5,
          lastReplyAt: MESSAGES[1]?.createdAt ?? m.createdAt,
        },
      }
    }
    if (i === 1) return { ...m, reactions }
    return m
  })
  const threadFollowup: RenderMsg | null = MESSAGES[0]
    ? {
        ...MESSAGES[0],
        id: "brand-msg-thread-followup",
        content: "Follow up inside the thread so the channel stays readable.",
        grouped: true,
        thread: undefined,
        reactions: undefined,
      }
    : null
  const categories = DEMO_CHANNELS[server] ?? DEMO_CHANNELS["demo-studio"] ?? []
  return (
    <Fixtures>
      <div className={s.appGrid}>
        <Specimen label="Server rail" note="Click a server" className={s.specRail}>
          <div className={s.railHost}>
            <ServerRail servers={DEMO_SERVERS} folders={[]} activeServerId={railView === "server" ? server : ""} view={railView}
              bottomInset={0}
              footer={<ActiveSessionsRailCounterView snapshot={DEMO_ACTIVE_SESSIONS_SNAPSHOT} />}
              onHome={() => setRailView("dm")} onServer={() => setRailView("server")}
              onServerNavigate={(id: string) => { setServer(id); setRailView("server") }} />
          </div>
        </Specimen>
        <Specimen label="Channel tree" note="Hover and select" className={s.specTree}>
          <div className={s.treeHost}>
            <ChannelSidebarTreeOwner key={server} scopeKey={`brand:${server}`} categories={categories} serverName={DEMO_SERVERS.find((x) => x.id === server)?.name ?? ""} activeChannel={channel} setActiveChannel={setChannel} isAdmin={false} currentUserId="demo-gus" />
          </div>
        </Specimen>
        <Specimen label="Conversation" note="Header, messages, typing" className={s.specConvo}>
          <div className={s.convoHost}>
            <ChannelHeader channel="general" kind="text" rightPanel={null} onToggle={() => {}} />
            <div className={s.convoList}>
              <DateDivider label="Oct 21, 2026" />
              {messages[0] && (
                <div className="min-w-0 py-1">
                  <Message m={messages[0]} onOpenThread={() => {}} onToggleReaction={react} onReact={react} onReply={() => {}} onCopy={() => {}} />
                </div>
              )}
              {threadFollowup && (
                <div className="min-w-0 py-1">
                  <Message m={threadFollowup} onOpenThread={() => {}} onToggleReaction={react} onReact={react} onReply={() => {}} onCopy={() => {}} />
                </div>
              )}
              {messages[1] && (
                <div className="min-w-0 py-2">
                  <Message m={messages[1]} onOpenThread={() => {}} onToggleReaction={react} onReact={react} onReply={() => {}} onCopy={() => {}} />
                </div>
              )}
              <NewDivider />
              {messages.slice(2).map((m) => <Message key={m.id} m={m} onOpenThread={() => {}} onToggleReaction={react} onReact={react} onReply={() => {}} onCopy={() => {}} />)}
              {sent.map((m) => <Message key={m.id} m={{ ...m, grouped: false }} onOpenThread={() => {}} />)}
              <div className={s.typingSlot}><TypingIndicator names={["Alli"]} /></div>
            </div>
            <ConversationFooterSlotProvider>
              <ConversationFooterShell>
                <Composer channel="general" context="channel" members={MEMBERS} sendContract="accepted" autoFocus={false}
                  onAcceptSend={(text) => { if (!text.trim()) return false; setSent((xs) => [...xs, { id: `sent-${xs.length}`, type: "chat", authorId: "demo-gus", content: text, createdAt: new Date().toISOString() }]); return true }} />
              </ConversationFooterShell>
            </ConversationFooterSlotProvider>
          </div>
        </Specimen>
        <Specimen label="UserBar and Inbox" note="Open the inbox · swipe or scrub unread cards" className={s.specUser}>
          <div className={s.userHost}>
            {inboxOpen ? (
              <div className={s.inboxHost}>
                <InboxPopover
                  surface="extension"
                  showBackdrop={false}
                  showHeaderTitle={false}
                  unreads={buildDemoUnreadServers({
                    ...(inboxReadIds.has("demo-general") ? {} : { "demo-general": 2 }),
                    ...(inboxReadIds.has("demo-design-review") ? {} : { "demo-design-review": 1 }),
                  })}
                  unreadDms={inboxReadIds.has("demo-dm-alli") ? [] : [{
                    channelId: "demo-dm-alli",
                    otherUserId: "demo-alli",
                    otherUserName: "Alli",
                    otherUserDiscriminator: "6011",
                    otherUserAvatar: DEMO_PROFILES.get("demo-alli")?.avatar ?? "A",
                    otherUserAvatarVersion: 0,
                    lastMessageAt: INBOX_DEMO_DM_MESSAGES.at(-1)?.createdAt ?? "2026-10-21T09:28:00.000Z",
                    lastUnreadSeq: 4,
                    unreadCount: 4,
                  }]}
                  mentions={[]}
                  marked={inboxUnmarkedIds.has(MESSAGES[0]?.id ?? "m1") ? [] : [{
                    id: MESSAGES[0]?.id ?? "m1",
                    server: "Alook",
                    serverId: "demo-studio",
                    channel: "general",
                    channelId: "demo-general",
                    m: MESSAGES[0]!,
                  }]}
                  viewerUserId="demo-gus"
                  hasProjectedUnreads={inboxReadIds.size < 3}
                  hasProjectedMentions={false}
                  renderUnreadMessages={({ channelId, continuation }) => {
                    const list = channelId === "demo-dm-alli"
                      ? INBOX_DEMO_DM_MESSAGES
                      : (DEMO_MESSAGES[channelId] ?? MESSAGES).slice(-2)
                    const flattened = flattenMessageItems(list, undefined, false, false, false)
                      .filter((item): item is Extract<ReturnType<typeof flattenMessageItems>[number], { kind: "message" }> => item.kind === "message")
                    return (
                      <div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
                        {flattened.map((item, index) => (
                          <InboxMessagePreview
                            key={item.key}
                            message={item.m}
                            continuation={continuation}
                            first={index === 0}
                            paddingTop={item.paddingTop}
                            paddingBottom={item.paddingBottom}
                            viewerUserId="demo-gus"
                          />
                        ))}
                      </div>
                    )
                  }}
                  onReplyChannel={async (channelId) => {
                    setInboxReadIds((prev) => new Set([...prev, channelId]))
                  }}
                  onRespondWorkInput={async (channelId) => {
                    setInboxReadIds((prev) => new Set([...prev, channelId]))
                  }}
                  onMarkChannelRead={async (channelId) => {
                    setInboxReadIds((prev) => new Set([...prev, channelId]))
                  }}
                  onMarkAllRead={() => {
                    setInboxReadIds(new Set(["demo-dm-alli", "demo-general", "demo-design-review", "demo-wt-onboarding"]))
                  }}
                  onUnmark={(messageId) => {
                    setInboxUnmarkedIds((prev) => new Set([...prev, messageId]))
                  }}
                />
              </div>
            ) : null}
            <UserBar breakpoint="desktop" user={{ id: "demo-gus", name: "Gus", avatar: LANDING_HUMAN_AVATARS.gus, runningBotCount: 2 }} onEditProfile={noop}
              inboxBar={<InboxDockTrigger breakpoint="desktop" hasUnread={inboxReadIds.size < 4} unreadCount={Math.max(0, 4 - inboxReadIds.size)} todoCount={inboxReadIds.has("demo-wt-onboarding") ? 0 : 1} open={inboxOpen} onOpenChange={setInboxOpen} />}
              hasUnread={false} inboxOpen={inboxOpen} onInboxOpenChange={setInboxOpen} />
          </div>
        </Specimen>
        <Specimen label="Member list" note="Hover a row, open a profile" className={s.specMembers}>
          <div className={s.membersHost}><MemberList members={MEMBERS} onOpenProfile={() => {}} /></div>
        </Specimen>
        <Specimen label="States" note="Empty, loading, error" className={s.specStates}>
          <div className={s.statesHost}>
            <div className={s.stateCell}><EmptyState icon={Inbox} label="Nothing here yet. Mentions and marked messages land here." /></div>
            <div className={s.stateCell}><MessageListSkeleton /></div>
            <div className={s.stateCell}>
              <ConversationResolutionErrorFrame as="div" retrying={retrying} onRetry={() => { setRetrying(true); setTimeout(() => setRetrying(false), 1200) }} />
            </div>
          </div>
        </Specimen>
        <Specimen label="Toast" note="Press to fire a real toast" className={s.specToast}>
          <div className={s.toastHost}>
            {TOASTS.map((t) => (
              <Button key={t.type} variant="outline" onClick={() => messageNotification.add({ type: t.type, title: t.title, description: t.description, timeout: 5000 })}>{t.title}</Button>
            ))}
          </div>
        </Specimen>
        <Specimen label="Forum" note="Filter by tag, hover a post" className={s.specForum}>
          <div className={s.forumHost}>
            {mounted ? <ForumView forumChannelId="brand-forum" members={MEMBERS} posts={tag === "All" ? POSTS : POSTS.filter((p) => p.tags.includes(tag))} tag={tag} onTagChange={setTag} availableTags={["design", "landing", "bug", "archived"]} tagsKnown onOpenPost={() => {}} /> : null}
          </div>
        </Specimen>
        <Specimen label="Frameless edit form" note="Bot form keeps its open layout" className={s.specForm}>
          <div className={s.formHost}>
            <BotFormFields avatarDraft={avatar} onAvatarChange={setAvatar} name={botName} setName={setBotName} onShuffle={() => setBotName(["Pixel", "Mochi", "Relay", "Juniper"][Math.floor(Math.random() * 4)]!)} description={botDesc} setDescription={setBotDesc} />
            <div className={s.formActions}><Button variant="ghost">Cancel</Button><Button>Create bot</Button></div>
          </div>
        </Specimen>
        <Specimen label="Bot list" note="Cassette cards; collapse the machine" className={s.specBots}>
          <div className={s.machinesHost}>
            {mounted ? renderBotMachineGroup(BOT_GROUP, boardBotController(collapsedMachines, setCollapsedMachines)) : null}
          </div>
        </Specimen>
        <Specimen label="Machines and dialogs" note="Online, offline, create channel" className={s.specMachines}>
          <div className={s.machinesHost}>
            {mounted && MACHINES.map((m) => <MachineCard key={m.id} machine={m} onDelete={() => {}} onReconnect={() => {}} />)}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <Button variant="outline" onClick={() => setChannelOpen(true)}>Open Create channel</Button>
              <ReactionDetailsLauncher />
              <ShareImageLauncher />
            </div>
            {channelOpen ? <CreateChannelDialog category="Product" onClose={() => setChannelOpen(false)} onCreate={() => {}} /> : null}
          </div>
        </Specimen>
      </div>
    </Fixtures>
  )
}

export function FeatureMessages() {
  const rows = (DEMO_MESSAGES["demo-general"] ?? []).slice(4, 6)
  return (
    <Fixtures>
      <div className={s.convoList}>
        {rows.map((m) => <Message key={m.id} m={m} onOpenThread={() => {}} />)}
      </div>
    </Fixtures>
  )
}
