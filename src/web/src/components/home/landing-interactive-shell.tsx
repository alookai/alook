"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import dynamic from "next/dynamic"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { messagePreviewText, type NotifLevel, type WorkThreadSummary } from "@alook/shared"
import { Pointer } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { MessageOverlayHostProvider } from "@/components/community/messages/message-overlay-host"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { COMMUNITY_USER_BAR_BASE_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ActiveSessionsRailCounterView } from "@/components/community/shell/rail/active-sessions-rail-counter"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { InboxPopover, type InboxTab } from "@/components/community/shell/inbox/community-inbox-popover"
import { InboxMessagePreview } from "@/components/community/shell/inbox/inbox-message-preview"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { DmHero } from "@/components/community/channels/dm/dm-hero"
import { MessageList } from "@/components/community/messages/list/message-list"
import { Composer } from "@/components/community/messages/composer/composer"
import { ConversationFooterShell, ConversationFooterSlotProvider } from "@/components/community/messages/composer/conversation-footer-shell"
import { ProfileCard } from "@/components/community/social/profile-card"
import type { OpenProfile, Profile } from "@/components/community/social/profile-types"
import { MemberList } from "@/components/community/members/member-list"
import { WorkThreadsSidebarView } from "@/components/community/work/work-threads-sidebar"
import { extractLeafFolder, WorkThreadHeader } from "@/components/community/work/work-thread-chrome"
import { WorkPendingInputCard, type WorkPendingInputResponse } from "@/components/community/work/work-pending-input-card"
import { WorkThreadRuntimeBar } from "@/components/community/work/work-thread-runtime-bar"
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useInboxShortcut } from "@/hooks/community/use-inbox-shortcut"
import { useWorkFooterTrayInset } from "@/hooks/community/use-work-footer-tray-inset"
import { useLandingAnnotationDismiss } from "@/hooks/home/use-landing-annotation-dismiss"
import { useDocumentAttribute } from "@/hooks/use-document-attribute"
import { useBreakpoint } from "@/hooks/use-mobile"
import { usePreloadServerThemePacks } from "@/hooks/use-preload-server-theme-packs"
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { buildActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import type { Msg, SendAttachment } from "@/lib/community/models/message"
import { applyMessageReaction } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import type { InboxPinnedDm, Marked, Mention, UnreadServer, UnreadWorkThread } from "@/lib/community/models/inbox"
import {
  DEMO_ACTIVE_BOT_CLONES, DEMO_ACTIVE_OWNED_BOTS, DEMO_CHANNELS, DEMO_DMS, DEMO_INITIAL_WORK_UNREAD_IDS,
  DEMO_MENTIONS, DEMO_MESSAGES, DEMO_PROFILES, DEMO_SERVERS, DEMO_UNREADS, DEMO_WORK_MACHINES,
  DEMO_WORK_MESSAGES, DEMO_WORK_PROJECTS, DEMO_WORK_THREADS, stampDemoWorkThreads, useDemoClientNowMs,
} from "./landing-interactive-shell-data"
import { LandingBotLog } from "./landing-bot-log"
import { LandingShellBotAnnotation } from "./landing-shell-bot-annotation"
import { LandingWorkspaceSkeleton } from "./landing-workspace-skeleton"
import type { ResolvedThemeScope } from "@/lib/theme/pack-contract"
import { ThemeScopeProvider, resolveServerThemeScope, useShellThemeScope } from "@/lib/theme/theme-scope"
import styles from "./landing-interactive-shell.module.css"

const WorkspaceHome = dynamic(() => import("./landing-workspace-home").then((module) => module.WorkspaceHome), {
  loading: () => <LandingWorkspaceSkeleton />,
})

const DEMO_PINNED_DMS: InboxPinnedDm[] = [{
  channelId: "demo-dm-alli", kind: "dm", name: "Alli", userId: "demo-alli", discriminator: "6011",
  avatar: DEMO_PROFILES.get("demo-alli")?.avatar ?? "A", presence: "online",
  preview: DEMO_MESSAGES["demo-dm-alli"]?.at(-1)?.content ?? "",
  pinnedAt: "2026-10-21T02:25:00Z", activityAt: DEMO_MESSAGES["demo-dm-alli"]?.at(-1)?.createdAt ?? "2026-10-21T02:27:00Z", unread: false,
}]

export default function LandingInteractiveShell({ shellThemeScope, serverThemeMap }: { shellThemeScope?: ResolvedThemeScope; serverThemeMap?: Readonly<Record<string, string>> } = {}) {
  useDocumentAttribute("data-preview-root", "true")
  useEffect(() => { window.parent.postMessage({ type: "alook-demo-ready" }, window.location.origin) }, [])
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false, staleTime: Infinity } } }))
  const [registry] = useState(() => createCommunityDbRegistry(queryClient, null))
  const lifetimeRef = useRef({ generation: 0 })
  useEffect(() => {
    const lifetime = lifetimeRef.current
    const generation = ++lifetime.generation
    return () => queueMicrotask(() => { if (lifetime.generation === generation) void registry.cleanup().finally(() => queryClient.clear()) })
  }, [registry, queryClient])
  return <QueryClientProvider client={queryClient}><CommunityDbProvider registry={registry}>
    <CommunityPreviewProfileOwner profiles={DEMO_PROFILES}><CommunityPreviewNavigation value={true}>
      <InteractiveShell shellThemeScope={shellThemeScope} serverThemeMap={serverThemeMap} />
    </CommunityPreviewNavigation></CommunityPreviewProfileOwner>
  </CommunityDbProvider></QueryClientProvider>
}

function profileData(id: string): Profile {
  const person = DEMO_PROFILES.get(id) ?? DEMO_PROFILES.get("demo-gus")!
  return { userId: person.id, name: person.name ?? "", avatar: person.avatar ?? undefined, discriminator: person.discriminator ?? undefined,
    presence: person.presence, about: person.aboutMe ?? undefined,
    identity: person.kind === "bot" ? { kind: "bot", runtime: person.botRuntime ?? null, ownerProfile: { id: person.ownerUserId ?? "demo-gus", handle: person.ownerHandle ?? "Gus#1813" }, ownedByViewer: false } : { kind: "human" } }
}
const members: Member[] = [...DEMO_PROFILES.values()].map((person) => ({ id: person.id, userId: person.id, name: person.name!, avatar: person.avatar!, avatarVersion: 0, discriminator: person.discriminator ?? "", status: person.presence ?? "online", sub: person.aboutMe ?? "", role: person.id === "demo-gus" ? "owner" : "member" }))
const botMembers: Member[] = members.filter((member) => DEMO_PROFILES.get(member.userId)?.kind === "bot")

function InteractiveShell({ shellThemeScope, serverThemeMap }: { shellThemeScope?: ResolvedThemeScope; serverThemeMap?: Readonly<Record<string, string>> }) {
  const breakpoint = useBreakpoint()
  const clientNowMs = useDemoClientNowMs()
  const defaultShellScope = useShellThemeScope()
  const effectiveShellScope = shellThemeScope ?? defaultShellScope
  const [serverId, setServerId] = useState("demo-studio")
  const [conversation, setConversation] = useState("demo-general")
  const [homePage, setHomePage] = useState<"friends" | "bots" | "machines" | "dm" | "workbench" | null>(null)
  const [surface, setSurface] = useState<"list" | "detail">("list")
  const [messages, setMessages] = useState<Record<string, Msg[]>>(DEMO_MESSAGES)
  const [unread, setUnread] = useState(DEMO_UNREADS)
  const [workThreads, setWorkThreads] = useState<WorkThreadSummary[]>(() => [...DEMO_WORK_THREADS])
  const [workMessages, setWorkMessages] = useState<Record<string, Msg[]>>(DEMO_WORK_MESSAGES)
  const [activeWorkThreadId, setActiveWorkThreadId] = useState<string>(DEMO_WORK_THREADS[0]!.channelId)
  const [workUnreadIds, setWorkUnreadIds] = useState<ReadonlySet<string>>(() => new Set(DEMO_INITIAL_WORK_UNREAD_IDS))
  const [workRuntimeOpen, setWorkRuntimeOpen] = useState(false)
  const [workRenaming, setWorkRenaming] = useState(false)
  const [workRenameDraft, setWorkRenameDraft] = useState("")
  const [workHeaderMenuOpen, setWorkHeaderMenuOpen] = useState(false)
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null)
  const [presentVersion, setPresentVersion] = useState(0)
  const [submitVersion, setSubmitVersion] = useState(0)
  const [reply, setReply] = useState<Msg | null>(null)
  const [profile, setProfile] = useState<{ id: string; x: number; y: number } | null>(null)
  const [extension, setExtension] = useState<"none" | "inbox" | "profile">("none")
  const [inboxTab, setInboxTab] = useState<InboxTab>("unreads")
  const [membersOpen, setMembersOpen] = useState(false)
  const [marked, setMarked] = useState<Marked[]>([])
  const [pinnedDms, setPinnedDms] = useState<InboxPinnedDm[]>(DEMO_PINNED_DMS)
  const [notification, setNotification] = useState<NotifLevel | "Use Server Default">("All Messages")
  const [leftChannelIds, setLeftChannelIds] = useState<string[]>([])
  const [thread, setThread] = useState<Msg | null>(null)
  const [threadMessages, setThreadMessages] = useState<Record<string, Msg[]>>({})
  const [annotationDismissed, setAnnotationDismissed] = useState(false)
  const [annotationRemoved, setAnnotationRemoved] = useState(false)
  const { bindOverlay: bindWorkFooterOverlay, bindSpacer: bindWorkFooterSpacer } = useWorkFooterTrayInset()
  const fileUrls = useRef<string[]>([])
  useEffect(() => () => { fileUrls.current.forEach((url) => URL.revokeObjectURL(url)) }, [])
  const dismissAnnotation = useCallback(() => setAnnotationDismissed(true), [])
  useLandingAnnotationDismiss(annotationDismissed, dismissAnnotation)
  const toggleInboxShortcut = useCallback(() => setExtension((current) => (current === "inbox" ? "none" : "inbox")), [])
  useInboxShortcut(true, toggleInboxShortcut)

  const direct = homePage === "dm"
  const isWorkbench = homePage === "workbench"
  const server = DEMO_SERVERS.find((item) => item.id === serverId)!
  const categories = DEMO_CHANNELS[serverId].map((group) => ({ ...group, channels: group.channels.filter((item) => !leftChannelIds.includes(item.id)) })).filter((group) => group.channels.length > 0)
  const activeGroup = categories.find((item) => item.channels.some((room) => room.id === conversation))
  const channel = activeGroup?.channels.find((item) => item.id === conversation)
  const dm = DEMO_DMS.find((item) => item.id === conversation) ?? DEMO_DMS[0]
  const displayWorkThreads = useMemo(() => stampDemoWorkThreads(workThreads, clientNowMs), [clientNowMs, workThreads])
  const activeWorkThread = displayWorkThreads.find((item) => item.channelId === activeWorkThreadId) ?? displayWorkThreads[0]!
  const activeWorkProject = activeWorkThread.projectId ? DEMO_WORK_PROJECTS.find((project) => project.id === activeWorkThread.projectId) ?? null : null
  const activeWorkRows = workMessages[activeWorkThread.channelId] ?? []
  const allRows = messages[conversation] ?? []
  const pending = unread[conversation] ?? 0

  useEffect(() => {
    if (!scrollRoot || !pending || isWorkbench) return
    const onScroll = () => {
      if (scrollRoot.clientHeight > 0 && scrollRoot.scrollHeight - scrollRoot.scrollTop - scrollRoot.clientHeight <= 2) setUnread((current) => ({ ...current, [conversation]: 0 }))
    }
    scrollRoot.addEventListener("scroll", onScroll, { passive: true })
    return () => scrollRoot.removeEventListener("scroll", onScroll)
  }, [conversation, isWorkbench, pending, scrollRoot])

  const patchWorkThread = (channelId: string, patch: Partial<WorkThreadSummary>) =>
    setWorkThreads((items) => items.map((wt) => (wt.channelId === channelId ? { ...wt, ...patch } : wt)))
  const clearWorkUnread = (channelId: string) =>
    setWorkUnreadIds((prev) => { if (!prev.has(channelId)) return prev; const next = new Set(prev); next.delete(channelId); return next })

  const unreadWorkThreads = useMemo<UnreadWorkThread[]>(() => displayWorkThreads.flatMap((wt) => {
    const needsInput = wt.status === "waiting_input"
    if (wt.archivedAt || (!needsInput && !workUnreadIds.has(wt.channelId))) return []
    const wtRows = workMessages[wt.channelId] ?? []
    return [{
      channelId: wt.channelId, title: wt.title, status: wt.status, needsInput,
      pendingInput: wt.pendingInput ? { requestId: wt.pendingInput.requestId, turnId: wt.pendingInput.turnId, kind: wt.pendingInput.kind, title: wt.pendingInput.title } : null,
      hydratedPendingInput: wt.pendingInput ?? null, lastMessageAt: wt.lastMessageAt ?? wt.updatedAt,
      lastUnreadSeq: wtRows.length, unreadCount: 1,
    }]
  }), [displayWorkThreads, workMessages, workUnreadIds])

  const activeSessionsSnapshot = useMemo(() => buildActiveSessionsSnapshot({
    ownedBots: DEMO_ACTIVE_OWNED_BOTS, profilesByUserId: DEMO_PROFILES, botClonesById: DEMO_ACTIVE_BOT_CLONES,
    workProjects: DEMO_WORK_PROJECTS, workThreads: displayWorkThreads,
  }), [displayWorkThreads])

  const channelUnreadCount = Object.values(unread).filter((count) => count > 0).length
  const workbenchNeedsInputCount = displayWorkThreads.filter((wt) => !wt.archivedAt && wt.status === "waiting_input").length
  const workbenchUnreadCount = unreadWorkThreads.length
  const totalUnread = channelUnreadCount + workbenchUnreadCount

  const openProfile: OpenProfile = (name, event, _discriminator, id) => {
    const person = id ?? [...DEMO_PROFILES.values()].find((item) => item.name === name)?.id
    if (person) { setExtension("none"); setProfile({ id: person, x: event.clientX, y: event.clientY }) }
  }
  const clearTransient = () => { setReply(null); setProfile(null); setMembersOpen(false); setThread(null) }
  const pickConversation = (id: string) => { setConversation(id); setSurface("detail"); clearTransient() }
  const pickServer = (id: string) => { setServerId(id); setHomePage(null); pickConversation(DEMO_CHANNELS[id][0].channels[0].id); setSurface("list") }
  const pickDm = (id: string) => { setHomePage("dm"); pickConversation(id) }
  const messagePerson = (id: string) => { setExtension("none"); pickDm(DEMO_DMS.find((item) => item.userId === id)?.id ?? `demo-dm-${id.slice(5)}`) }
  const showHome = (page: "friends" | "bots" | "machines") => { setHomePage(page); setSurface("detail"); setProfile(null); setThread(null) }
  const openWorkThread = (channelId: string) => {
    setHomePage("workbench"); setActiveWorkThreadId(channelId); clearWorkUnread(channelId)
    setSurface("detail"); setExtension("none"); setWorkRenaming(false); clearTransient()
  }
  const openWorkbench = () => {
    setHomePage("workbench"); setSurface(breakpoint === "mobile" ? "list" : "detail"); setExtension("none"); setWorkRenaming(false); clearTransient()
    if (breakpoint !== "mobile") clearWorkUnread(activeWorkThreadId)
  }
  const catchUp = () => { setUnread((current) => ({ ...current, [conversation]: 0 })); setPresentVersion((value) => value + 1) }

  const makeAttachmentList = (files?: SendAttachment[]) => files?.map(({ file, width, height }) => {
    const url = URL.createObjectURL(file)
    fileUrls.current.push(url)
    return file.type.startsWith("image/")
      ? { kind: "image" as const, name: file.name, url, contentType: file.type, sizeBytes: file.size, width, height }
      : { kind: "file" as const, name: file.name, url, contentType: file.type, sizeBytes: file.size, size: `${Math.ceil(file.size / 1024)} KB` }
  })

  const buildChatMsg = (content: string, seq: number, files?: SendAttachment[], target?: Msg | null): Msg => ({
    id: crypto.randomUUID(), type: "chat", authorId: "demo-gus", content, createdAt: new Date().toISOString(), seq,
    attachments: makeAttachmentList(files),
    ...(target ? { replyTo: { id: target.id, authorId: target.authorId ?? "demo-alli", authorName: DEMO_PROFILES.get(target.authorId ?? "")?.name ?? "", text: target.content ?? "" } } : {}),
  })

  const send = (text: string, files?: SendAttachment[]) => {
    if (!text.trim() && !files?.length) return false
    setMessages((current) => ({ ...current, [conversation]: [...(current[conversation] ?? []), buildChatMsg(text.trim(), allRows.length + 1, files, reply)] }))
    setReply(null); catchUp(); setSubmitVersion((value) => value + 1)
    return true
  }

  const respondWorkInput = async (channelId: string, payload: WorkPendingInputResponse) => {
    const targetThread = workThreads.find((wt) => wt.channelId === channelId)
    const optionLabel = targetThread?.pendingInput?.options.find((opt) => opt.id === payload.optionId)?.label
    const replyContent = payload.text?.trim() || optionLabel || (payload.approved === false ? "Request changes" : "Approved")
    const now = new Date().toISOString()
    setWorkMessages((current) => ({ ...current, [channelId]: [...(current[channelId] ?? []), buildChatMsg(replyContent, (current[channelId]?.length ?? 0) + 1)] }))
    patchWorkThread(channelId, { status: "idle", activeTurnId: null, pendingInput: null, lastMessageAt: now, updatedAt: now })
    clearWorkUnread(channelId); setSubmitVersion((value) => value + 1)
  }

  const sendWork = (text: string, files?: SendAttachment[]) => {
    const trimmed = text.trim()
    if (!trimmed && !files?.length) return false
    if (activeWorkThread.status === "waiting_input" && activeWorkThread.pendingInput) {
      void respondWorkInput(activeWorkThread.channelId, { requestId: activeWorkThread.pendingInput.requestId, turnId: activeWorkThread.pendingInput.turnId, text: trimmed })
      setReply(null); return true
    }
    const now = new Date().toISOString()
    const channelId = activeWorkThread.channelId
    setWorkMessages((current) => ({ ...current, [channelId]: [...(current[channelId] ?? []), buildChatMsg(trimmed, (current[channelId]?.length ?? 0) + 1, files, reply)] }))
    patchWorkThread(channelId, { lastMessageAt: now, updatedAt: now }); setReply(null); setSubmitVersion((value) => value + 1)
    return true
  }

  const openUnread = (targetServer: string, id: string) => { setServerId(targetServer); setHomePage(null); pickConversation(id); setUnread((items) => ({ ...items, [id]: 0 })); setPresentVersion((value) => value + 1); setExtension("none") }
  const unreadMentions = (id: string) => unread[id] > 0 ? messages[id].slice(-unread[id]).filter((message) => DEMO_MENTIONS[id]?.includes(message.id)) : []
  const unreadServers: UnreadServer[] = DEMO_SERVERS.map((item) => ({ serverId: item.id, serverName: item.name,
    channels: DEMO_CHANNELS[item.id].flatMap((group) => group.channels).filter((item) => unread[item.id] > 0).map((item) => ({ channelId: item.id, channelName: item.name, type: "text" as const, lastMessageAt: messages[item.id].at(-1)!.createdAt!, lastUnreadSeq: messages[item.id].length, unreadCount: unread[item.id], mentionCount: unreadMentions(item.id).length, hasDirectUnread: true, children: [] })) })).filter((item) => item.channels.length)
  const mentions: Mention[] = unreadServers.flatMap((item) => item.channels.flatMap((room) => unreadMentions(room.channelId).map((m) => ({ id: room.channelId, server: item.serverName, serverId: item.serverId, channel: room.channelName, channelId: room.channelId, m }))))

  const inbox = <InboxPopover surface="extension" showBackdrop={breakpoint !== "desktop"} showHeaderTitle={false} viewerUserId="demo-gus"
    unreads={unreadServers} unreadDms={[]} unreadWorkThreads={unreadWorkThreads} mentions={mentions} marked={marked} pinnedDms={pinnedDms}
    hasProjectedUnreads={totalUnread > 0} hasMarkableUnreads={totalUnread > 0} hasProjectedMentions={mentions.length > 0}
    activeTab={inboxTab} onActiveTabChange={setInboxTab} onOpenChannel={(item, room) => openUnread(item.serverId, room.channelId)}
    onOpenWorkThread={(wt) => openWorkThread(wt.channelId)} onOpenPinnedDm={(item) => { setExtension("none"); pickDm(item.channelId) }}
    onUnpinDm={(id) => setPinnedDms((items) => items.filter((item) => item.channelId !== id))}
    onOpenMarked={(item) => openUnread(item.serverId ?? serverId, item.channelId)} onUnmark={(id) => setMarked((items) => items.filter((item) => item.m.id !== id))}
    renderUnreadMessages={({ channelId, onToggleReaction, onReact, onCopyMessage, onReplyMessage }) => {
      const list = workMessages[channelId] ? workMessages[channelId].slice(-1) : (messages[channelId] ?? []).slice(-(unread[channelId] ?? 0))
      return <MessageOverlayHostProvider><div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
        {list.map((message, index) => {
          const authorName = (message.authorId ? DEMO_PROFILES.get(message.authorId)?.name : undefined) ?? message.authorName ?? "Member"
          return <InboxMessagePreview key={message.id} message={{ ...message, grouped: false }} first={index === 0} viewerUserId="demo-gus"
            onToggleReaction={onToggleReaction ? (emoji) => onToggleReaction(message.id, emoji) : undefined}
            onReact={onReact ? (emoji) => onReact(message.id, emoji) : undefined}
            onCopy={onCopyMessage ? (selectedText) => onCopyMessage({ ...message, grouped: false }, selectedText) : undefined}
            onReply={onReplyMessage ? () => onReplyMessage({ id: message.id, ...(message.authorId ? { authorId: message.authorId } : {}), authorName, text: messagePreviewText(message) }) : undefined}
            resolveUserName={(id) => DEMO_PROFILES.get(id)?.name ?? "Member"} />
        })}
      </div></MessageOverlayHostProvider>
    }}
    onToggleReactionMessage={(channelId, _isDm, messageId, emoji) => setMessages((current) => ({ ...current, [channelId]: (current[channelId] ?? []).map((row) => row.id === messageId ? { ...row, reactions: applyMessageReaction(row.reactions, emoji, "demo-gus", !row.reactions?.some((reaction) => reaction.emoji === emoji && reaction.me), "demo-gus") } : row) }))}
    onReactMessage={(channelId, _isDm, messageId, emoji) => setMessages((current) => ({ ...current, [channelId]: (current[channelId] ?? []).map((row) => row.id === messageId ? { ...row, reactions: applyMessageReaction(row.reactions, emoji, "demo-gus", true, "demo-gus") } : row) }))}
    onReplyChannel={async (id, content, _nonce, options) => {
      const target = options?.replyToId ? (messages[id] ?? []).find((row) => row.id === options.replyToId) : undefined
      setMessages((current) => ({ ...current, [id]: [...(current[id] ?? []), buildChatMsg(content.trim(), (current[id]?.length ?? 0) + 1, options?.attachments, target)] }))
      setUnread((items) => ({ ...items, [id]: 0 }))
    }}
    onSendWorkTurn={async (channelId, content) => {
      setWorkMessages((current) => ({ ...current, [channelId]: [...(current[channelId] ?? []), buildChatMsg(content.trim(), (current[channelId]?.length ?? 0) + 1)] }))
      clearWorkUnread(channelId)
    }}
    onRespondWorkInput={respondWorkInput}
    onMarkChannelRead={async (id) => { setUnread((items) => ({ ...items, [id]: 0 })); clearWorkUnread(id) }}
    onMarkAllRead={() => { setUnread({}); setWorkUnreadIds(new Set()); setPresentVersion((value) => value + 1) }} />

  const selfProfile = <ProfileCard extension data={profileData("demo-gus")} x={0} y={0} bp={breakpoint} onClose={() => setExtension("none")} />
  const sidebar = isWorkbench
    ? <WorkThreadsSidebarView projects={DEMO_WORK_PROJECTS} threads={displayWorkThreads} machines={DEMO_WORK_MACHINES} activeChannelId={activeWorkThread.channelId} unreadChannelIds={workUnreadIds}
        onSelectThread={openWorkThread} onRenameThread={(id, title) => patchWorkThread(id, { title })}
        onTogglePinThread={(target) => patchWorkThread(target.channelId, { pinnedAt: target.pinnedAt ? null : new Date().toISOString() })}
        onToggleArchiveThread={(target) => patchWorkThread(target.channelId, { archivedAt: target.archivedAt ? null : new Date().toISOString() })}
        onDeleteThread={(id) => setWorkThreads((items) => items.length > 1 ? items.filter((wt) => wt.channelId !== id) : items)} />
    : homePage
      ? <DmSidebar dms={DEMO_DMS} activeDm={direct ? conversation : null} onPickDm={pickDm} onShowFriends={() => showHome("friends")} onShowBots={() => showHome("bots")} onShowMachines={() => showHome("machines")} friendsActive={homePage === "friends"} botsActive={homePage === "bots"} machinesActive={homePage === "machines"} />
      : <ChannelSidebarTreeOwner key={serverId} scopeKey={`landing:${serverId}`} categories={categories.map((group) => ({ ...group, channels: group.channels.map((item) => ({ ...item, active: item.id === conversation, unread: (unread[item.id] ?? 0) > 0 })) }))} serverName={server.name} activeChannel={conversation} setActiveChannel={pickConversation} isAdmin={false} currentUserId="demo-gus" />

  const workIsActive = isWorkThreadActiveStatus(activeWorkThread.status)
  const workIsWaitingInput = activeWorkThread.status === "waiting_input"
  const workCompactRuntime = compactRuntimeLabel(activeWorkThread.runtime)
  const workMachine = DEMO_WORK_MACHINES[0]!

  const workbenchView = <>
    <WorkThreadHeader channelId={activeWorkThread.channelId} thread={activeWorkThread} compactRuntime={workCompactRuntime}
      mobileLocationLabel={activeWorkProject?.name ?? extractLeafFolder(activeWorkThread.cwd) ?? workMachine.displayName}
      machineDisplayName={workMachine.displayName} machineOnline isActive={workIsActive} isWaitingInput={workIsWaitingInput} stopping={false}
      renaming={workRenaming} renameDraft={workRenameDraft} membersOpen={membersOpen} headerMenuOpen={workHeaderMenuOpen}
      onMobileBack={() => setSurface("list")} onOpenRuntimePicker={() => setWorkRuntimeOpen(true)}
      onStartRename={() => { setWorkRenameDraft(activeWorkThread.title); setWorkRenaming(true) }} onRenameDraftChange={setWorkRenameDraft}
      onCommitRename={() => { const next = workRenameDraft.trim(); setWorkRenaming(false); if (next) patchWorkThread(activeWorkThread.channelId, { title: next }) }}
      onCancelRename={() => setWorkRenaming(false)}
      onStopThread={() => patchWorkThread(activeWorkThread.channelId, { status: "idle", activeTurnId: null, pendingInput: null })}
      onToggleMembers={() => setMembersOpen((open) => !open)} onHeaderMenuOpenChange={setWorkHeaderMenuOpen}
      onTogglePin={() => patchWorkThread(activeWorkThread.channelId, { pinnedAt: activeWorkThread.pinnedAt ? null : new Date().toISOString() })}
      onToggleArchive={() => patchWorkThread(activeWorkThread.channelId, { archivedAt: activeWorkThread.archivedAt ? null : new Date().toISOString() })}
      onDeleteThread={() => setWorkThreads((items) => items.length > 1 ? items.filter((wt) => wt.channelId !== activeWorkThread.channelId) : items)} />
    <main data-slot="community-conversation-surface" className={`${styles.messageSurface} flex min-h-0 flex-1 flex-col`}>
      <ConversationFooterSlotProvider>
        <MessageList key={activeWorkThread.channelId} channel={activeWorkThread.title || "Thread"} variant="dm" messages={activeWorkRows}
          workAgentRuntime={activeWorkThread.runtime} alignTop={activeWorkRows.length > 0} disableForward historyStartKnown localSubmitVersion={submitVersion} viewerUserId="demo-gus"
          onOpenProfile={openProfile} onOpenThread={() => {}} onReply={(id) => setReply(activeWorkRows.find((row) => row.id === id) ?? null)}
          resolveUserName={(id) => DEMO_PROFILES.get(id)?.name ?? "Member"}
          onToggleReaction={(id, emoji) => setWorkMessages((current) => ({ ...current, [activeWorkThread.channelId]: (current[activeWorkThread.channelId] ?? []).map((row) => row.id === id ? { ...row, reactions: applyMessageReaction(row.reactions, emoji, "demo-gus", !row.reactions?.some((reaction) => reaction.emoji === emoji && reaction.me), "demo-gus") } : row) }))}
          hero={<div className="flex flex-col items-start gap-2 py-4">
            <button type="button" data-slot="work-empty-icon" disabled={workIsActive} aria-label={`Agent settings (${workCompactRuntime})`} onClick={() => setWorkRuntimeOpen(true)} className="grid size-12 cursor-pointer place-items-center rounded-xl bg-secondary text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default disabled:active:translate-y-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
              {activeWorkThread.runtime ? <ProviderLogo provider={activeWorkThread.runtime} className="size-6" /> : <Pointer className="size-6" aria-hidden="true" />}
            </button>
            <p className="text-base font-semibold tracking-tight text-foreground">{activeWorkProject?.name ?? "Ideas"}</p>
            <p className="max-w-md text-xs text-muted-foreground">{activeWorkThread.cwd ? `Running ${workCompactRuntime} directly in ${activeWorkThread.cwd}.` : `Running ${workCompactRuntime} directly on ${workMachine.displayName}.`}</p>
          </div>}
          trailingContent={<div ref={bindWorkFooterSpacer} aria-hidden="true" data-slot="work-footer-tray-spacer" className="pointer-events-none shrink-0" />} />
        <ConversationFooterShell>
          <div ref={bindWorkFooterOverlay} data-slot="work-footer-overlay" className="pointer-events-none absolute inset-x-0 bottom-full z-20 flex h-0 flex-col justify-end overflow-visible">
            {workIsWaitingInput && activeWorkThread.pendingInput && (
              <WorkPendingInputCard key={activeWorkThread.pendingInput.requestId} pendingInput={activeWorkThread.pendingInput} onRespond={(payload) => respondWorkInput(activeWorkThread.channelId, payload)} />
            )}
          </div>
          <WorkThreadRuntimeBar thread={activeWorkThread} machines={DEMO_WORK_MACHINES} canChangeAgent={false} open={workRuntimeOpen} onOpenChange={setWorkRuntimeOpen} onUpdateThread={(patch) => patchWorkThread(activeWorkThread.channelId, patch)} />
          <Composer key={activeWorkThread.channelId} channel={activeWorkThread.channelId} context="work" members={botMembers} sendContract="accepted" hideAttach={workIsWaitingInput}
            placeholder={workIsWaitingInput ? "Type your answer…" : `Ask ${workCompactRuntime}, or @bot to jump in…`} onAcceptSend={sendWork} autoFocus={false}
            replyingTo={reply ? { authorId: reply.authorId, authorName: DEMO_PROFILES.get(reply.authorId ?? "")?.name ?? "", text: reply.content ?? "" } : undefined} onCancelReply={() => setReply(null)} />
        </ConversationFooterShell>
      </ConversationFooterSlotProvider>
    </main>
  </>

  const conversationView = <>
    {direct ? <DmHeader dm={dm} titleAs="div" onBack={() => setSurface("list")} /> : <ChannelHeader channel={channel?.name ?? "general"} rightPanel={membersOpen ? "members" : null} onToggle={() => setMembersOpen((open) => !open)} mobileBack={() => setSurface("list")} tools={{ threads: false, pinned: false }} notifLevel={notification} onSetNotifLevel={setNotification} onLeave={activeGroup?.private ? () => { const fallback = categories[0]?.channels[0]?.id ?? "demo-general"; setLeftChannelIds((ids) => [...ids, conversation]); setConversation(fallback); if (breakpoint === "mobile") setSurface("list") } : undefined} />}
    <main data-slot="community-conversation-surface" className={`${styles.messageSurface} flex min-h-0 flex-1 flex-col`}>
      <ConversationFooterSlotProvider>
        <MessageList key={conversation} channel={direct ? dm.name : channel?.name ?? "general"} variant={direct ? "dm" : "channel"} messages={allRows} typingUsers={conversation === "demo-general" ? ["Alli"] : []}
          hero={direct ? <DmHero dm={dm} onOpenProfile={openProfile} /> : undefined}
          newDividerBefore={DEMO_UNREADS[conversation] ? DEMO_MESSAGES[conversation].at(-DEMO_UNREADS[conversation])?.id : undefined} initialPositionMessageId={pending ? allRows[0]?.id : undefined} historyStartKnown
          onScrollRoot={setScrollRoot} unreadCount={pending} onJumpToPresent={catchUp} presentVersion={presentVersion} localSubmitVersion={submitVersion} viewerUserId="demo-gus"
          onOpenProfile={openProfile} onOpenThread={(id) => setThread(allRows.find((row) => row.id === id) ?? null)} onCreateThread={(id) => setThread(allRows.find((row) => row.id === id) ?? null)}
          onReply={(id) => setReply(allRows.find((row) => row.id === id) ?? null)} resolveUserName={(id) => DEMO_PROFILES.get(id)?.name ?? "Member"}
          onToggleReaction={(id, emoji) => setMessages((current) => ({ ...current, [conversation]: current[conversation].map((row) => row.id === id ? { ...row, reactions: applyMessageReaction(row.reactions, emoji, "demo-gus", !row.reactions?.some((reaction) => reaction.emoji === emoji && reaction.me), "demo-gus") } : row) }))}
          onMark={(id) => { const row = allRows.find((row) => row.id === id); if (row) setMarked((items) => items.some((item) => item.m.id === id) ? items.filter((item) => item.m.id !== id) : [...items, { id, server: server.name, serverId, channel: channel?.name ?? dm.name, channelId: conversation, m: row }]) }} />
        <ConversationFooterShell><Composer key={conversation} channel={direct ? dm.name : channel?.name ?? "general"} context={direct ? "dm" : "channel"} members={members} sendContract="accepted" onAcceptSend={send} autoFocus={false}
          replyingTo={reply ? { authorId: reply.authorId, authorName: DEMO_PROFILES.get(reply.authorId ?? "")?.name ?? "", text: reply.content ?? "" } : undefined} onCancelReply={() => setReply(null)} /></ConversationFooterShell>
      </ConversationFooterSlotProvider>
    </main>
  </>

  const demoServerThemes = useMemo(() => (serverThemeMap ? Object.values(serverThemeMap) : undefined), [serverThemeMap])
  usePreloadServerThemePacks(demoServerThemes)
  const activeServerThemeRaw = !homePage ? serverThemeMap?.[serverId] : undefined
  const activeServerThemeScope = activeServerThemeRaw
    ? resolveServerThemeScope({ serverId, serverThemeRaw: activeServerThemeRaw, shellPackId: effectiveShellScope.packId, shellMode: effectiveShellScope.mode })
    : null

  return <CommunityShellLayout breakpoint={breakpoint} surface={surface} testId="landing-interactive-shell" label="Alook workspace"
    shellThemeScope={shellThemeScope} serverThemeScope={activeServerThemeScope} userBarClearancePx={COMMUNITY_USER_BAR_BASE_HEIGHT}
    rail={<ServerRail servers={DEMO_SERVERS.map((item) => ({ ...item, active: !homePage && item.id === serverId, unread: unreadServers.some((room) => room.serverId === item.id) }))} folders={[]}
      view={isWorkbench ? "threads" : homePage ? "dm" : "server"} activeServerId={homePage ? "" : serverId}
      workbenchUnreadCount={workbenchUnreadCount} workbenchNeedsInputCount={workbenchNeedsInputCount} bottomInset={COMMUNITY_USER_BAR_BASE_HEIGHT}
      footer={<ActiveSessionsRailCounterView snapshot={activeSessionsSnapshot} onOpenBot={messagePerson} onOpenThread={openWorkThread} />}
      onHome={() => { showHome("friends"); setSurface("list") }} onThreads={openWorkbench} onServerNavigate={pickServer} />}
    sidebar={sidebar}
    main={<div className="flex min-h-0 flex-1 flex-col bg-background">{isWorkbench ? workbenchView : homePage && homePage !== "dm" ? <WorkspaceHome page={homePage} onBack={() => setSurface("list")} onDm={messagePerson} onOpenProfile={openProfile} onMachines={() => showHome("machines")} /> : conversationView}</div>}
    userBar={<UserBar breakpoint={breakpoint} user={{ id: "demo-gus", name: "Gus", avatar: DEMO_PROFILES.get("demo-gus")!.avatar!, runningBotCount: activeSessionsSnapshot.botGroups.length }}
      inboxBar={<InboxDockTrigger breakpoint={breakpoint} hasUnread={totalUnread > 0} unreadCount={totalUnread} todoCount={workbenchNeedsInputCount} open={extension === "inbox"} onOpenChange={(open) => setExtension(open ? "inbox" : "none")} />}
      hasUnread={false} inboxOpen={extension === "inbox"} onInboxOpenChange={(open) => setExtension(open ? "inbox" : "none")}
      onOpenProfile={() => setExtension((current) => current === "profile" ? "none" : "profile")} onEditProfile={() => setExtension("profile")}
      extension={{ active: extension, inbox, profile: selfProfile, update: null, updateBadgePhase: null, eligibleMachines: [], onOpenUpdate: () => {}, onRequestUpdate: () => {}, onDismiss: () => setExtension("none") }} />}
    overlays={<ThemeScopeProvider scope={activeServerThemeScope} mountPortalHost={Boolean(activeServerThemeScope)}>
      {!annotationRemoved && !homePage && conversation === "demo-general" && (
        <LandingShellBotAnnotation scrollRoot={scrollRoot} visible={!annotationDismissed} onExited={() => setAnnotationRemoved(true)} />
      )}
      {profile && <ProfileCard key={profile.id} data={profileData(profile.id)} secondaryCard={DEMO_PROFILES.get(profile.id)?.kind === "bot" ? <LandingBotLog key={profile.id} botId={profile.id} /> : undefined} x={profile.x} y={profile.y} bp={breakpoint} onClose={() => setProfile(null)} canMessage={profile.id !== "demo-gus"}
        onMessage={(id, text) => { messagePerson(id); if (text.trim()) setMessages((items) => { const target = DEMO_DMS.find((item) => item.userId === id)?.id ?? `demo-dm-${id.slice(5)}`; return { ...items, [target]: [...(items[target] ?? []), { id: crypto.randomUUID(), type: "chat", authorId: "demo-gus", content: text, createdAt: new Date().toISOString() }] } }); setProfile(null) }}
        onOpenOwnerProfile={(owner) => setProfile({ ...profile, id: owner.id })} />}
      <Sheet open={membersOpen} onOpenChange={setMembersOpen}><SheetContent><SheetHeader><SheetTitle>Members</SheetTitle></SheetHeader><MemberList members={members} onOpenProfile={openProfile} /></SheetContent></Sheet>
      <Sheet open={!!thread} onOpenChange={(open) => { if (!open) setThread(null) }}><SheetContent className="flex flex-col p-0"><SheetHeader className="p-4"><SheetTitle>Thread</SheetTitle></SheetHeader>{thread && <ConversationFooterSlotProvider><MessageList channel="Thread" kind="thread" messages={[thread, ...(threadMessages[thread.id] ?? [])]} onOpenThread={() => {}} onOpenProfile={openProfile} viewerUserId="demo-gus" /><ConversationFooterShell><Composer channel="Thread" context="channel" members={members} sendContract="accepted" autoFocus={false} onAcceptSend={(text) => { if (!text.trim()) return false; setThreadMessages((items) => ({ ...items, [thread.id]: [...(items[thread.id] ?? []), { id: crypto.randomUUID(), type: "chat", authorId: "demo-gus", content: text, createdAt: new Date().toISOString() }] })); return true }} /></ConversationFooterShell></ConversationFooterSlotProvider>}</SheetContent></Sheet>
    </ThemeScopeProvider>} />
}
