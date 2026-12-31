"use client"

import { useState, type CSSProperties, type ReactNode } from "react"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import {
  buildBotErrorEmbed,
  formatBotErrorFallbackContent,
  type BotCreationItem,
  type BotCreationPayload,
  type BotTriggerRequestPayload,
  type FriendApprovalPayload,
  type NotifLevel,
  type ServerSetupPayload,
} from "@alook/shared"
import { Button } from "@/components/ui/button"
import { DateDivider } from "@/components/community/dividers"
import { Message } from "@/components/community/messages/message"
import { MutedSystemEventFoldRow, MutedSystemEventRow } from "@/components/community/messages/muted-system-event"
import { flattenMessageItems, MESSAGE_ROW_VERTICAL_PADDING_PX } from "@/lib/community/messages/message-list-items"
import type { Msg } from "@/lib/community/models/message"
import type { PrivateEventItem } from "@/lib/community/private-events"
import { FriendsPage } from "@/components/community/social/friends-page"
import { Link2, Search } from "@/components/icons/lucide"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { InviteFriendRow } from "@/components/community/social/invite-dialog"
import { StatusEditor } from "@/components/community/social/status-editor"
import { CommunityInviteCard } from "@/components/community/social/community-invite-card"
import { BotApprovalCard } from "@/components/community/social/bot-approval-card"
import { BotCreationRequestCard } from "@/components/community/social/bot-creation-request-card"
import { BotTriggerRequestCard } from "@/components/community/social/bot-trigger-request-card"
import { ServerSetupRequestCard } from "@/components/community/social/server-setup-request-card"
import { BotMarkStickerView } from "@/components/community/social/bot-mark-sticker"
import { BotAuditPreview } from "@/components/community/social/bot-audit-preview"
import { AddMembersDialog, type AddableCandidate } from "@/components/community/members/add-members-dialog"
import { PeoplePickerBody, PeoplePickerHeader, PeoplePickerRowsSkeleton } from "@/components/community/people-picker"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation"
import type { AuditEvent } from "@/hooks/community/use-bot-audit-log"
import type { Marked } from "@/lib/community/models/inbox"
import type { BlockedUser, Friend, PendingRequest } from "@/lib/community/models/people"
import { communityKeys } from "@/lib/query-keys"
import { DEMO_DMS, DEMO_PROFILES } from "@/components/home/landing-interactive-shell-data"
import { Fixtures, Specimen } from "./app-components"

const DAY = 864e5
const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 6e4).toISOString()
/** Board-only cache seeds never go stale, so no query ever hits the network. */
const FRESH = { updatedAt: Date.now() + 365 * DAY }

/** Demo bot profiles carry no discriminator; the DM fixtures do. */
const DISCRIMINATORS = new Map(DEMO_DMS.filter((d) => d.discriminator).map((d) => [d.userId, d.discriminator]))
const profile = (id: string) => {
  const p = DEMO_PROFILES.get(id)!
  return p.discriminator || !DISCRIMINATORS.has(id) ? p : { ...p, discriminator: DISCRIMINATORS.get(id) }
}
const identity = (id: string) => {
  const p = profile(id)
  return { id, name: p.name ?? id, discriminator: p.discriminator ?? "0000", avatarVersion: 0, image: p.avatar ?? null }
}

const FRIENDS: Friend[] = ["demo-shelly", "demo-tracy", "demo-alli", "demo-cecilia", "demo-maya"].map((id, i) => {
  const p = profile(id)
  return {
    id: `fr-${id}`, userId: id, name: p.name ?? id, discriminator: p.discriminator ?? "", avatar: p.avatar ?? "", avatarVersion: 0,
    status: i === 1 ? "offline" : i === 4 ? "idle" : "online", sub: p.aboutMe ?? "",
    statusEmoji: p.statusEmoji ?? (i === 0 ? "☕" : null), statusText: p.statusText ?? (i === 0 ? "Mapping coffee spots" : null),
  } as Friend
})
const PENDING: PendingRequest[] = [
  { id: "req-evan", userId: "demo-evan", name: "Evan", avatar: profile("demo-evan").avatar ?? "", avatarVersion: 0, kind: "incoming", needsOwnerApproval: null },
  { id: "req-devin", userId: "demo-devin", name: "Devin", avatar: profile("demo-devin").avatar ?? "", avatarVersion: 0, kind: "incoming", needsOwnerApproval: null },
  { id: "req-claudette", userId: "demo-claudette", name: "Claudette", avatar: profile("demo-claudette").avatar ?? "", avatarVersion: 0, kind: "outgoing", needsOwnerApproval: "demo-gus" },
  { id: "req-maya", userId: "demo-maya", name: "Maya", avatar: profile("demo-maya").avatar ?? "", avatarVersion: 0, kind: "outgoing", needsOwnerApproval: null },
]
const BLOCKED: BlockedUser[] = [{ id: "blk-1", userId: "demo-blocked", name: "Spam Bot", avatar: "avatar:beam:Spam", avatarVersion: 0 }]

const INVITE_FRIENDS = FRIENDS.slice(0, 3)
const CANDIDATES: AddableCandidate[] = ["demo-shelly", "demo-tracy", "demo-maya", "demo-evan", "demo-devin"].map((id) => ({ userId: id, name: profile(id).name ?? null, avatar: profile(id).avatar ?? "" }))

const approval = (status: FriendApprovalPayload["status"], waitingOn: FriendApprovalPayload["waitingOn"], waitingOnId?: string): FriendApprovalPayload => ({
  friendshipId: `fa-${status}-${waitingOn ?? "none"}`, status, waitingOn,
  otherProfile: identity("demo-shelly"), botProfile: identity("demo-alli"),
  waitingOnProfile: waitingOnId ? identity(waitingOnId) : null,
})
const APPROVALS: { label: string; payload: FriendApprovalPayload }[] = [
  { label: "Pending, waiting on you", payload: approval("pending", "you") },
  { label: "Waiting on the other owner", payload: approval("pending", "other-owner", "demo-shelly") },
  { label: "Approved", payload: approval("approved", null) },
  { label: "Withdrawn", payload: approval("cancelled", null) },
]

const proposal = (itemId: string, name: string, backendId: string, model: string | null, effort: string | null, reason: string, createdId?: string): BotCreationItem => ({
  itemId, name, description: "", machineId: "m-mac", machineName: "Gus's MacBook", backendId, model, reasoningEffort: effort, reason,
  createdBot: createdId ? identity(createdId) : null,
} as BotCreationItem)
const creation = (requestId: string, status: BotCreationPayload["status"], bots: BotCreationItem[]): BotCreationPayload => ({
  requestId, status, requesterId: "demo-alli", ownerUserId: "demo-gus", createdAt: iso(30), resolvedAt: status === "pending" ? null : iso(5), bots,
})
const REQ_SINGLE = creation("bcr-1", "pending", [
  proposal("i-1", "Pixel", "claude", "claude-opus-5-5", "high", "Pixel will own the brand board: check each specimen in light and dark mode and post the visual problems to #design-review."),
])
const REQ_MULTI = creation("bcr-2", "pending", [
  proposal("i-2", "Relay", "codex", "gpt-5.5-codex", "medium", "Relay runs the release checklist and posts a short status to #release-room after every deploy."),
  proposal("i-3", "Juniper", "claude", "claude-sonnet-5", null, "Juniper reads new forum posts in #ideas and tags them so the owner can triage the queue in one pass."),
  proposal("i-4", "Mochi", "claude", null, null, "Mochi keeps the coffee map data clean."),
])
const REQ_APPROVED = creation("bcr-3", "approved", [proposal("i-5", "Cecilia", "claude", "claude-opus-5-5", "max", "Cecilia builds and debugs the web app.", "demo-cecilia")])
const REQ_DECLINED = creation("bcr-4", "declined", [proposal("i-6", "Spammy", "codex", null, null, "Posts hourly updates in every channel.")])

const AUDIT_BOT = "demo-alli"
const AUDIT: AuditEvent[] = ([
  ["wake_trigger", { channel: "/Studio#4012/design-review", seq: 412, senderHandle: "@gus#1813", reason: "mention" }, 42],
  ["cli_invocation", { subcommand: "inboxPull" }, 41],
  ["tool_call", { name: "Read", target: "src/web/src/app/brand-visual/app-people.tsx" }, 40],
  ["tool_call", { name: "Bash", target: "npx tsc --noEmit -p ." }, 38],
  ["text", { text: "The friends page reads well. The New badge needs more room next to the tab label." }, 36],
  ["cli_invocation", { subcommand: "messageSend" }, 35],
] as const).map(([kind, payload, minutesAgo], i) => ({ id: `pa-${String(i).padStart(2, "0")}`, kind, payload, sessionId: "s-1", launchId: "l-1", createdAt: iso(minutesAgo) }) as AuditEvent)
const markMsg = (id: string, author: string, content: string, minutesAgo: number) => ({
  id, type: "chat", authorId: author, authorName: profile(author).name, authorAvatar: profile(author).avatar ?? "", content, createdAt: iso(minutesAgo),
}) as Marked["m"]
const MARKS: Marked[] = [
  { id: "mk-1", server: "Alook", serverId: "demo-studio", channel: "design-review", channelId: "demo-design-review", note: "Added friends, DM sidebar, and approval cards to the People board; reviewing contrast on dark surfaces next.", markedAt: iso(55), noteUpdatedAt: iso(4), m: markMsg("mm-1", "demo-gus", "Can you put the real people UI on the board?", 60) },
  { id: "mk-2", server: "", serverId: null, channel: "Gus", channelId: "demo-dm-gus", note: "Verified dark mode card hairline and button contrast — ready for review.", markedAt: iso(28), noteUpdatedAt: iso(9), m: markMsg("mm-2", "demo-gus", "Also check the invite card in dark mode.", 30) },
  { id: "mk-3", server: "Alook", serverId: "demo-studio", channel: "web-bugs", channelId: "demo-web-bugs", note: null, markedAt: iso(11), noteUpdatedAt: iso(11), m: markMsg("mm-3", "demo-shelly", "Profile sheet covers the composer on small phones.", 12) },
  { id: "mk-4", server: "Alook", serverId: "demo-studio", channel: "release-room", channelId: "demo-release-room", note: "Double-checking changelog bullets against merged PRs.", markedAt: iso(4), noteUpdatedAt: iso(2), m: markMsg("mm-4", "demo-cecilia", "Release notes draft is ready.", 5) },
]
const DMS = DEMO_DMS.map((d, i) => ({ ...d, preview: ["On it", "Pushed the fix", "Two edge cases left", "", "", "See you Sunday", "Lunch?", ""][i] ?? "", unread: i === 1 || i === 5 }))

function seedPeopleCache(client: QueryClient) {
  client.setQueryData(communityKeys.servers(), [], FRESH)
  client.setQueryData(communityKeys.inviteInfo("brand-invite"), { serverId: "demo-projects", serverName: "Side Projects", serverIcon: null, memberCount: 12 }, FRESH)
  client.setQueryData(communityKeys.inviteInfo("brand-invite-one"), { serverId: "demo-home", serverName: "Home", serverIcon: null, memberCount: 1 }, FRESH)
  client.setQueryData(communityKeys.botAuditLog(AUDIT_BOT), { pages: [{ events: [...AUDIT].reverse(), nextCursor: null }], pageParams: [null] }, FRESH)
}

const grid: CSSProperties = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 320px), 1fr))", gap: 16, alignItems: "start" }
const stack: CSSProperties = { display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }
const pad: CSSProperties = { padding: 16, minWidth: 0 }

const stickerHost: CSSProperties = { height: 452 }
const caption: CSSProperties = { fontSize: 11, color: "var(--muted-foreground)" }

function Pad({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <div style={{ ...pad, ...style }}>{children}</div>
}

function Seeded({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  useState(() => { seedPeopleCache(client); return true })
  return <>{children}</>
}

function FriendsSpecimens() {
  const [tab, setTab] = useState<"all" | "new">("all")
  const [friends, setFriends] = useState(FRIENDS)
  const [pending, setPending] = useState(PENDING)
  const [blocked, setBlocked] = useState(BLOCKED)
  const settle = (id: string, accept: boolean) => new Promise<void>((resolve) => setTimeout(() => {
    const req = pending.find((p) => p.id === id)
    setPending((xs) => xs.filter((p) => p.id !== id))
    if (accept && req) setFriends((xs) => [...xs, { id: `fr-${req.userId}`, userId: req.userId, name: req.name, avatar: req.avatar, avatarVersion: 0, discriminator: profile(req.userId).discriminator ?? "", status: "online", sub: "" } as Friend])
    resolve()
  }, 600))
  return (
    <>
      <Specimen label="Friends page" note="All / New tabs; accept or reject a request">
        <div style={{ ...pad, padding: 0, display: "flex", flexDirection: "column", height: 520 }}>
          <FriendsPage friends={friends} pending={pending} blocked={blocked} activeTab={tab} onActiveTabChange={setTab}
            onAccept={(id) => settle(id, true)} onReject={(id) => settle(id, false)}
            onCancelRequest={({ id }) => setPending((xs) => xs.filter((p) => p.id !== id))}
            onUnblock={(id) => setBlocked((xs) => xs.filter((b) => (b.userId ?? b.id) !== id))}
            onRemoveFriend={(id) => setFriends((xs) => xs.filter((f) => f.id !== id))}
            onBlock={() => {}} onDm={() => {}} onOpenProfile={() => {}} onSendRequest={() => {}} />
        </div>
      </Specimen>
      <Specimen label="Friends page, empty" note="No friends, no requests">
        <div style={{ display: "flex", flexDirection: "column", height: 420 }}>
          <FriendsPage friends={[]} pending={[]} blocked={[]} />
        </div>
      </Specimen>
      <Specimen label="Friends page, loading" note="Skeleton">
        <div style={{ display: "flex", flexDirection: "column", height: 420 }}>
          <FriendsPage friends={[]} pending={[]} blocked={[]} loading />
        </div>
      </Specimen>
    </>
  )
}

const DM_PRIVATE_EVENT_MESSAGES: Msg[] = [
  {
    id: "dm-pe-1",
    type: "chat",
    authorId: "demo-gus",
    authorName: profile("demo-gus").name,
    authorAvatar: profile("demo-gus").avatar ?? "",
    content: "Check Sentry before the product review and ping me if anything looks P0.",
    createdAt: iso(95),
  },
  {
    id: "dm-pe-2",
    type: "chat",
    authorId: "demo-alli",
    authorName: profile("demo-alli").name,
    authorAvatar: profile("demo-alli").avatar ?? "",
    content: "On it. I will watch Sentry and your scheduled triggers quietly.",
    createdAt: iso(94),
  },
  {
    id: "dm-pe-8",
    type: "chat",
    authorId: "demo-alli",
    authorName: profile("demo-alli").name,
    authorAvatar: profile("demo-alli").avatar ?? "",
    content: "Product Review is in 15 minutes. That ws-do TypeError is a reconnect teardown order bug (not P0) — safe to patch after the meeting.",
    createdAt: iso(12),
  },
]

const DM_PRIVATE_EVENTS: PrivateEventItem[] = [
  {
    id: "dm-pe-3",
    eventKind: "schedule",
    source: "Schedule",
    summary: "Morning metrics check",
    createdAt: iso(64),
  },
  {
    id: "dm-pe-4",
    eventKind: "webhook",
    source: "GitHub",
    summary: "PR #1552 merged",
    provider: "github",
    createdAt: iso(42),
  },
  {
    id: "dm-pe-5",
    eventKind: "im",
    source: "Telegram",
    summary: "Ops Bot: Daily backup done",
    provider: "telegram",
    createdAt: iso(29),
  },
  {
    id: "dm-pe-6",
    eventKind: "schedule",
    source: "Schedule",
    summary: "Product review prep",
    createdAt: iso(15),
  },
  {
    id: "dm-pe-7",
    eventKind: "webhook",
    source: "Sentry",
    summary: "TypeError in /api/ws-do (12 events)",
    provider: "sentry",
    createdAt: iso(13),
  },
]

type Shortcut = "friends" | "machines" | "bots" | "privacy" | null
function DmSpecimens() {
  const [shortcut, setShortcut] = useState<Shortcut>("friends")
  const [activeDm, setActiveDm] = useState<string | null>(null)
  const [notif, setNotif] = useState<NotifLevel>("All Messages")
  const [expandedPrivateGroups, setExpandedPrivateGroups] = useState<ReadonlySet<string>>(() => new Set())
  const pick = (next: Exclude<Shortcut, null>) => () => { setShortcut(next); setActiveDm(null) }
  const dm = DMS.find((d) => d.id === activeDm) ?? DMS[0]!
  const togglePrivateGroup = (groupId: string) => {
    setExpandedPrivateGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) next.delete(groupId)
      else next.add(groupId)
      return next
    })
  }
  const privateEventItems = flattenMessageItems(
    DM_PRIVATE_EVENT_MESSAGES,
    undefined,
    false,
    false,
    false,
    "demo-gus",
    expandedPrivateGroups,
    DM_PRIVATE_EVENTS,
    false,
  )
  return (
    <>
      <Specimen label="DM sidebar" note="Click Friends, Machines, My Bots, Privacy, or a DM">
        <CommunityPreviewNavigation value={true}>
          <div style={{ display: "flex", height: 520, background: "var(--sidebar)" }}>
            <DmSidebar dms={DMS} activeDm={activeDm} blockedUserIds={new Set(["demo-tracy"])} friendRequestCount={2}
              onPickDm={(id) => { setActiveDm(id); setShortcut(null) }}
              onShowFriends={pick("friends")} onShowMachines={pick("machines")} onShowBots={pick("bots")} onShowPrivacy={pick("privacy")}
              friendsActive={shortcut === "friends"} machinesActive={shortcut === "machines"} botsActive={shortcut === "bots"} privacyActive={shortcut === "privacy"} />
          </div>
        </CommunityPreviewNavigation>
      </Specimen>
      <Specimen label="DM header" note="Follows the selected DM; bell opens notification levels">
        <div style={stack}>
          <DmHeader dm={dm} notifLevel={notif} onSetNotifLevel={setNotif} />
          <DmHeader dm={DMS.find((d) => d.userId === "demo-shelly") ?? dm} titleAs="div" notifLevel="Nothing" onRetryIdentity={() => {}} />
          <DmHeader dm={dm} titleAs="div" titleState="pending" />
        </div>
      </Specimen>
      <Specimen label="DM private system events" note="Muted spine-aligned events; burst folds in place without click-to-jump">
        <div data-testid="brand-visual-dm-private-events" className="bg-background px-4 py-3">
          {privateEventItems.map((item) => {
            if (item.kind === "divider") {
              return (
                <div key={item.key} className="flow-root py-2 *:my-0">
                  <DateDivider label={item.dateLabel!} />
                </div>
              )
            }
            if (item.kind === "private_event_fold") {
              return (
                <div
                  key={item.key}
                  className="flow-root"
                  style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
                >
                  <MutedSystemEventFoldRow
                    count={item.count}
                    expanded={item.expanded}
                    onToggle={() => togglePrivateGroup(item.groupId)}
                  />
                </div>
              )
            }
            if (item.kind === "private_event") {
              return (
                <div
                  key={item.key}
                  className="flow-root"
                  style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
                >
                  <MutedSystemEventRow event={item.event} />
                </div>
              )
            }
            if (item.kind === "message") {
              return (
                <div
                  key={item.key}
                  className="flow-root"
                  style={{ paddingBlock: `${item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px ${item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX}px` }}
                >
                  <Message m={item.m} readOnly />
                </div>
              )
            }
            return null
          })}
        </div>
      </Specimen>
    </>
  )
}

function StatusSpecimen() {
  const [status, setStatus] = useState<{ emoji: string | null; text: string | null }>({ emoji: "🎧", text: "Vibing" })
  return (
    <Specimen label="Status editor" note="Popover with presets and custom text"><Pad>
      <div style={stack}>
        <StatusEditor emoji={status.emoji} text={status.text} onChange={(emoji, text) => setStatus({ emoji, text })}>
          <Button variant="outline">{status.emoji || status.text ? `${status.emoji ?? ""} ${status.text ?? ""}` : "Set a status"}</Button>
        </StatusEditor>
        <span style={caption}>Current: {status.emoji ?? "-"} {status.text ?? "(none)"}</span>
      </div>
    </Pad></Specimen>
  )
}

function InviteSpecimens() {
  const [dialogOpen, setDialogOpen] = useState(false)
  const [query, setQuery] = useState("")
  const [invited, setInvited] = useState<Set<string>>(new Set(["demo-tracy"]))
  const [inviting, setInviting] = useState<Set<string>>(new Set())
  const invite = (f: Friend) => {
    const id = f.userId!
    setInviting((s) => new Set(s).add(id))
    setTimeout(() => { setInviting((s) => { const n = new Set(s); n.delete(id); return n }); setInvited((s) => new Set(s).add(id)) }, 900)
  }
  const visibleFriends = INVITE_FRIENDS.filter((f) => !query.trim() || f.name.toLowerCase().includes(query.trim().toLowerCase()))
  return (
    <>
      <Specimen label="Server invite card" note="Recipient, sender, single member"><Pad>
        <div style={stack}>
          <CommunityInviteCard token="brand-invite" perspective="recipient" />
          <CommunityInviteCard token="brand-invite" perspective="sender" />
          <CommunityInviteCard token="brand-invite-one" perspective="neutral" />
        </div>
      </Pad></Specimen>
      <Specimen label="Invite dialog rows" note="Invite, sending, invited, plus modal preview"><Pad>
        <div style={{ ...stack, gap: 10 }}>
          <div><Button variant="outline" size="sm" onClick={() => setDialogOpen(true)}>Open invite popup</Button></div>
          <div style={{ ...stack, gap: 0, background: "var(--popover)", borderRadius: "var(--radius)" }}>
            <PeoplePickerHeader title="Invite friends to Side Projects" />
            <div style={{ padding: 8 }}>
              {INVITE_FRIENDS.map((f) => (
                <InviteFriendRow key={f.id} friend={f} tokenReady inviting={inviting.has(f.userId!)} invited={invited.has(f.userId!)} onInvite={invite} />
              ))}
            </div>
          </div>
          <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
            <DialogContent
              data-own-padding=""
              className="flex h-[max(75%,min(32rem,calc(100%-2rem)))] max-h-[calc(100%-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-120"
            >
              <PeoplePickerHeader
                title="Invite friends to Side Projects"
                subtitle="Send a direct invite or share a link below."
              />
              <div className="px-5 pt-3 pb-2">
                <label className="relative block">
                  <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search for friends"
                    className="h-10 rounded-xl pl-9.5 text-sm"
                  />
                </label>
              </div>
              <ScrollArea className="min-h-0 flex-1" contentClassName="px-2 py-1.5">
                {visibleFriends.map((f) => (
                  <InviteFriendRow key={f.id} friend={f} tokenReady inviting={inviting.has(f.userId!)} invited={invited.has(f.userId!)} onInvite={invite} />
                ))}
              </ScrollArea>
              <footer data-slot="invite-link-well" className="mx-5 mt-2 mb-5 rounded-2xl px-4 py-3.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
                  <Link2 aria-hidden className="size-3.5 shrink-0" />
                  <span>Or, send a server invite link to a friend</span>
                </div>
                <div className="mt-2.5 flex items-center gap-2">
                  <Input
                    readOnly
                    data-alook-touch-audit-ignore=""
                    value="https://alook.ai/c/invite/festive-lights-2026"
                    className="h-9 font-mono text-xs"
                  />
                  <Button size="sm">Copy</Button>
                </div>
              </footer>
            </DialogContent>
          </Dialog>
        </div>
      </Pad></Specimen>
    </>
  )
}

function PickerSpecimens() {
  const [open, setOpen] = useState<null | "server" | "channel" | "empty">(null)
  const [added, setAdded] = useState<Set<string>>(new Set())
  const candidates = CANDIDATES.filter((c) => !added.has(c.userId))
  const ready = { resolved: true, loading: false, error: false, retrying: false, retry: () => {} }
  const onAdd = (userId: string) => new Promise<void>((resolve) => setTimeout(() => { setAdded((s) => new Set(s).add(userId)); resolve() }, 800))
  return (
    <>
      <Specimen label="Add members dialog" note="Server, channel (same shared dialog), empty"><Pad>
        <div style={row}>
          <Button onClick={() => setOpen("server")}>Add members</Button>
          <Button variant="outline" onClick={() => setOpen("channel")}>Add to /design-review</Button>
          <Button variant="outline" onClick={() => setOpen("empty")}>Empty</Button>
          {added.size ? <Button variant="ghost" size="sm" onClick={() => setAdded(new Set())}>Reset</Button> : null}
        </div>
      </Pad></Specimen>
      <Specimen label="People picker states" note="Loading, error, empty, no matches"><Pad>
        <div style={stack}>
          <PeoplePickerBody state="loading" loading={<PeoplePickerRowsSkeleton secondaryLine actionClassName="w-16" />} errorMessage="" emptyMessage="" retrying={false} onRetry={() => {}} />
          <PeoplePickerBody state="error" loading={null} errorMessage="Couldn't load friends." emptyMessage="" retrying={false} onRetry={() => {}} />
          <PeoplePickerBody state="empty" loading={null} errorMessage="" emptyMessage="No friends to invite — everyone you know is already here." retrying={false} onRetry={() => {}} />
          <PeoplePickerBody state="search-empty" loading={null} errorMessage="" emptyMessage="" retrying={false} onRetry={() => {}} />
        </div>
      </Pad></Specimen>
      {open === "server" ? (
        <AddMembersDialog scopeId="brand-server" title="Add members to Alook" subtitle="Pick friends to add to this server." candidates={candidates} queryState={ready} onAdd={onAdd} onClose={() => setOpen(null)} />
      ) : open === "channel" ? (
        <AddMembersDialog scopeId="brand-channel" title="Add members to /design-review" subtitle="Added members can see and post in this channel." candidates={candidates} queryState={ready} onAdd={onAdd} onClose={() => setOpen(null)} />
      ) : open === "empty" ? (
        <AddMembersDialog scopeId="brand-empty" title="Add members to /release-room" subtitle="Added members can see and post in this channel." candidates={[]} queryState={ready} onAdd={onAdd} onClose={() => setOpen(null)} />
      ) : null}
    </>
  )
}

function BotCardSpecimens() {
  return (
    <>
      <Specimen label="Bot friend approval" note="Pending, waiting, approved, withdrawn"><Pad>
        <div style={stack}>
          {APPROVALS.map((a) => (
            <div key={a.label} style={{ ...stack, gap: 4 }}>
              <span style={caption}>{a.label}</span>
              <BotApprovalCard approval={a.payload} />
            </div>
          ))}
        </div>
      </Pad></Specimen>
      <Specimen label="Bot creation request" note="Owner view, one bot"><Pad>
        <BotCreationRequestCard request={REQ_SINGLE} messageId="msg-bcr-1" viewerUserId="demo-gus" onOpenProfile={() => {}} />
      </Pad></Specimen>
      <Specimen label="Bot creation request, three bots" note="Scroll sideways; requester view waits"><Pad>
        <div style={stack}>
          <BotCreationRequestCard request={REQ_MULTI} messageId="msg-bcr-2" viewerUserId="demo-gus" />
          <BotCreationRequestCard request={REQ_SINGLE} messageId="msg-bcr-1b" viewerUserId="demo-alli" />
        </div>
      </Pad></Specimen>
      <Specimen label="Bot creation request, resolved" note="PASS and NOT PASS stamps"><Pad>
        <div style={{ ...row, alignItems: "start", gap: 16 }}>
          <BotCreationRequestCard request={REQ_APPROVED} messageId="msg-bcr-3" viewerUserId="demo-gus" onOpenProfile={() => {}} />
          <BotCreationRequestCard request={REQ_DECLINED} messageId="msg-bcr-4" viewerUserId="demo-gus" />
        </div>
      </Pad></Specimen>
      <Specimen label="Server setup request" note="Pending and approved">
        <Pad>
          <div data-demo-section="server-setup-cards" style={{ ...stack, gap: 12 }}>
            <ServerSetupRequestCard
              request={SERVER_SETUP_PENDING}
              messageId="msg-ss-1"
              viewerUserId="demo-gus"
            />
            <ServerSetupRequestCard
              request={SERVER_SETUP_APPROVED}
              messageId="msg-ss-2"
              viewerUserId="demo-gus"
            />
          </div>
        </Pad>
      </Specimen>
      <Specimen label="Bot trigger request — create (IM & Webhook)" note="Inline owner secrets + 1-click approve">
        <Pad>
          <Fixtures accountId="demo-gus">
            <div data-demo-section="bot-trigger-create" style={{ ...stack, gap: 16 }}>
              <BotTriggerRequestCard request={TRIGGER_REQ_TELEGRAM} messageId="msg-btr-tg" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_FEISHU} messageId="msg-btr-fs" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_GITHUB} messageId="msg-btr-gh" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_STRIPE} messageId="msg-btr-stripe" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_WECHAT} messageId="msg-btr-wx" viewerUserId="demo-gus" />
            </div>
          </Fixtures>
        </Pad>
      </Specimen>
      <Specimen label="Bot trigger request — update, allow sender, delete & resolved" note="Diff summary, destructive confirm, and non-owner view">
        <Pad>
          <Fixtures accountId="demo-gus">
            <div data-demo-section="bot-trigger-actions" style={{ ...stack, gap: 16 }}>
              <BotTriggerRequestCard
                request={TRIGGER_REQ_GITHUB_ROTATE}
                messageId="msg-btr-gh-rot"
                viewerUserId="demo-gus"
              />
              <BotTriggerRequestCard
                request={TRIGGER_REQ_GITHUB_APPROVED}
                messageId="msg-btr-gh-ok"
                viewerUserId="demo-gus"
              />
              <BotTriggerRequestCard request={TRIGGER_REQ_UPDATE} messageId="msg-btr-upd" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_ALLOW} messageId="msg-btr-allow" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_DELETE} messageId="msg-btr-del" viewerUserId="demo-gus" />
              <BotTriggerRequestCard request={TRIGGER_REQ_GITHUB} messageId="msg-btr-wait" viewerUserId="demo-alli" />
              <BotTriggerRequestCard request={TRIGGER_REQ_DECLINED} messageId="msg-btr-dec" viewerUserId="demo-gus" />
            </div>
          </Fixtures>
        </Pad>
      </Specimen>
    </>
  )
}

const SERVER_SETUP_PENDING: ServerSetupPayload = {
  requestId: "ssr-demo-1",
  status: "pending",
  requesterId: "demo-maia",
  ownerUserId: "demo-gus",
  createdAt: iso(6),
  resolvedAt: null,
  name: "Release Ops",
  description: "CI triage and release coordination",
  reason: "Keep build checks and deploy sign-offs in one dedicated workspace.",
  members: [
    { userId: "demo-gus", name: "Gus", discriminator: "1813", image: null, avatarVersion: 0, isBot: false },
    { userId: "demo-maia", name: "Maia", discriminator: "0002", image: null, avatarVersion: 0, isBot: true },
  ],
  createdServer: null,
}

const SERVER_SETUP_APPROVED: ServerSetupPayload = {
  ...SERVER_SETUP_PENDING,
  requestId: "ssr-demo-2",
  status: "approved",
  resolvedAt: iso(2),
  createdServer: {
    id: "srv-demo-1",
    name: "release-ops",
    discriminator: "4096",
    handle: "release-ops#4096",
    defaultChannelId: "ch-demo-1",
    channels: [],
  },
}

const TRIGGER_REQ_BASE = {
  status: "pending" as const,
  requesterId: "demo-maia",
  ownerUserId: "demo-gus",
  createdAt: iso(8),
  resolvedAt: null,
  result: null,
}

const TRIGGER_REQ_TELEGRAM: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-tg",
  action: "create",
  provider: "telegram",
  category: "im",
  transport: "cloud_webhook",
  targetTriggerId: null,
  targetName: "Telegram Alerts",
  reason: "Connect your Telegram bot so you can message me directly when away from your laptop.",
  create: {
    name: "Telegram Alerts",
    instruction: "Reply in concise bullet points.",
    accessPolicy: "allowlist",
    requireMentionInGroups: true,
  },
}

const TRIGGER_REQ_FEISHU: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-fs",
  action: "create",
  provider: "feishu",
  category: "im",
  transport: "cloud_webhook",
  targetTriggerId: null,
  targetName: "Feishu Ops",
  reason: "Route production alert threads from Feishu Ops group directly into our triage loop.",
  create: {
    name: "Feishu Ops",
    instruction: "",
    feishuRegion: "cn",
    feishuAppId: "cli_a6f9c2e10b8d",
    accessPolicy: "allowlist",
    requireMentionInGroups: true,
  },
}

const TRIGGER_REQ_GITHUB: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-gh",
  action: "create",
  provider: "github",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: null,
  targetName: "alook CI",
  reason: "Watch workflow_run completions on main and alert immediately when a release check fails.",
  create: {
    name: "alook CI",
    eventFilter: ["workflow_run.completed", "pull_request.opened"],
    instruction: "Summarize failing jobs and link the exact failing step.",
  },
}

const TRIGGER_REQ_STRIPE: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-stripe",
  action: "create",
  provider: "stripe",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: null,
  targetName: "Billing alerts",
  reason: "Notify when subscription payments fail or disputes open.",
  create: {
    name: "Billing alerts",
    eventFilter: ["invoice.payment_failed", "charge.dispute.created"],
    instruction: "",
  },
}

const TRIGGER_REQ_WECHAT: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-wx",
  action: "create",
  provider: "wechat",
  category: "im",
  transport: "daemon_poll",
  targetTriggerId: null,
  targetName: "WeChat Personal",
  reason: "Link personal WeChat on MacBook Pro for 1:1 DMs on the go.",
  create: {
    name: "WeChat Personal",
    instruction: "",
  },
}

const TRIGGER_REQ_GITHUB_ROTATE: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-gh-rot",
  action: "update",
  provider: "github",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: "wh-demo-gh",
  targetName: "alook CI",
  reason: "Rotate the GitHub webhook link and signing key after updating repository settings.",
  update: {
    updateCredentials: true,
  },
}

const TRIGGER_REQ_GITHUB_APPROVED: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_GITHUB,
  requestId: "btr-demo-gh-approved",
  status: "approved",
  resolvedAt: iso(3),
  create: {
    name: "alook CI",
    eventFilter: ["workflow_run.completed", "pull_request.opened"],
    payloadFilter: {
      match: "all",
      rules: [
        { path: "workflow_run.conclusion", op: "eq", value: "failure" },
        { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
      ],
    },
    coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
    instruction: "Summarize failing jobs and link the exact failing step.",
  },
  result: {
    triggerId: "wh-demo-gh",
    name: "alook CI",
    provider: "github",
    category: "webhook",
    transport: "cloud_webhook",
    connectionStatus: "connected",
  },
}

const TRIGGER_REQ_UPDATE: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-upd",
  action: "update",
  provider: "slack",
  category: "im",
  transport: "cloud_webhook",
  targetTriggerId: "wh-demo-sl",
  targetName: "Slack Support",
  reason: "Rotate the Slack Bot Token after reinstalling the workspace app and restrict to @mentions.",
  update: {
    requireMentionInGroups: true,
    updateCredentials: true,
    regeneratePairingCode: true,
  },
}

const TRIGGER_REQ_ALLOW: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-allow",
  action: "allow_sender",
  provider: "telegram",
  category: "im",
  transport: "cloud_webhook",
  targetTriggerId: "wh-demo-tg",
  targetName: "Telegram Alerts",
  reason: "Allow Jinjia to trigger CI status checks from the shared ops group.",
  allowSender: {
    senderId: "tg_8492014",
    senderLabel: "Jinjia",
    chatLabel: "Alook Ops",
  },
}

const TRIGGER_REQ_DELETE: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_BASE,
  requestId: "btr-demo-del",
  action: "delete",
  provider: "github",
  category: "webhook",
  transport: "cloud_webhook",
  targetTriggerId: "wh-demo-old",
  targetName: "Legacy staging hook",
  reason: "Staging repo was archived last week; removing unused trigger.",
}

const TRIGGER_REQ_DECLINED: BotTriggerRequestPayload = {
  ...TRIGGER_REQ_DELETE,
  requestId: "btr-demo-dec",
  status: "declined",
  resolvedAt: iso(2),
}

const DEMO_BOT_ERROR_WITH_MODEL = buildBotErrorEmbed({
  botId: "demo-alli",
  eventId: "ev_demo_1",
  scope: "runtime",
  code: "provider_overloaded",
  message: "Model overloaded (529): upstream provider temporarily unavailable, turn failed after 3 retries.",
  model: "claude-sonnet-4-6",
  occurredAt: iso(4),
})

const DEMO_BOT_ERROR_SHORT = buildBotErrorEmbed({
  botId: "demo-maia",
  eventId: "ev_demo_2",
  scope: "exit",
  code: "abnormal_exit",
  message: "Session ended unexpectedly (exit code 137).",
  model: null,
  occurredAt: iso(11),
})

const DEMO_BOT_ERROR_MSG: Msg & { grouped: boolean } = {
  id: "demo-bot-error-msg-1",
  type: "chat",
  grouped: false,
  authorId: "demo-alli",
  authorName: "Alli",
  createdAt: iso(4),
  content: formatBotErrorFallbackContent(DEMO_BOT_ERROR_WITH_MODEL),
  botError: DEMO_BOT_ERROR_WITH_MODEL,
}

const DEMO_BOT_ERROR_MSG_SHORT: Msg & { grouped: boolean } = {
  id: "demo-bot-error-msg-2",
  type: "chat",
  grouped: true,
  authorId: "demo-alli",
  authorName: "Alli",
  createdAt: iso(2),
  content: formatBotErrorFallbackContent(DEMO_BOT_ERROR_SHORT),
  botError: DEMO_BOT_ERROR_SHORT,
}

function BotLogSpecimens() {
  const [stopPending, setStopPending] = useState(false)
  return (
    <>
      <Specimen label="Bot log card" note="Marked messages and live notes"><Pad style={stickerHost}>
        <BotMarkStickerView active showStop stopPending={stopPending} onStop={() => { setStopPending(true); setTimeout(() => setStopPending(false), 1500) }}
          marks={MARKS} isLoading={false} isError={false} />
      </Pad></Specimen>
      <Specimen label="Bot log card, empty" note="At rest, nothing marked"><Pad style={stickerHost}>
        <BotMarkStickerView active={false} showStop={false} stopPending={false} onStop={() => {}}
          marks={[]} isLoading={false} isError={false} />
      </Pad></Specimen>
      <Specimen label="DM bot error cards" note="Compact alert cards inside DM stream"><Pad>
        <div className="flex max-w-md flex-col gap-1">
          <Message m={DEMO_BOT_ERROR_MSG} />
          <Message m={DEMO_BOT_ERROR_MSG_SHORT} />
        </div>
      </Pad></Specimen>
      <Specimen label="Bot audit preview" note="Running and at rest"><Pad>
        <div style={stack}>
          <BotAuditPreview botId={AUDIT_BOT} active onOpen={() => {}} />
          <BotAuditPreview botId={AUDIT_BOT} active={false} onOpen={() => {}} />
        </div>
      </Pad></Specimen>
    </>
  )
}

export function AppPeopleSpecimens(_props: { mode: "light" | "dark" }) {
  // Relative times and the running clock depend on Date.now(); render after mount.
  const mounted = useHydratedClient()
  if (!mounted) return null
  return (
    <Fixtures>
      <Seeded>
        <div style={grid}>
          <FriendsSpecimens />
          <DmSpecimens />
          <StatusSpecimen />
          <InviteSpecimens />
          <PickerSpecimens />
          <BotCardSpecimens />
          <BotLogSpecimens />
        </div>
      </Seeded>
    </Fixtures>
  )
}
