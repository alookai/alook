import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, userEvent, waitFor } from "storybook/test"
import { http } from "msw"
import { useState } from "react"
import { BUSINESS_SCHEMA_VERSION, CommunityPresenceReadSchema } from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import { emptyResources, fixtureProfiles, fixtureViewer } from "../../preview/read-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { DmFollowingBotsProvider } from "@/components/community/channels/channel-following-bots"
import { CreateGroupDmDialog, GroupDmInviteDialog } from "@/components/community/channels/dm/create-group-dm-dialog"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DateDivider } from "@/components/community/dividers"
import { MemberList } from "@/components/community/members/member-list"
import { ChannelPill } from "@/components/community/messages/markdown/inline-marks"
import { Message } from "@/components/community/messages/message"
import { MutedSystemEventFoldRow } from "@/components/community/messages/muted-system-event"
import { flattenMessageItems, MESSAGE_ROW_VERTICAL_PADDING_PX } from "@/lib/community/messages/message-list-items"
import type { Msg } from "@/lib/community/models/message"
import type { DM, GroupDmMemberPreview, Member } from "@/lib/community/models/people"

const SAMPLE_PREVIEWS: GroupDmMemberPreview[] = [
  { id: "u1", name: "Gus", avatar: "G", avatarVersion: 0, kind: "human" },
  { id: "u2", name: "Alli", avatar: "A", avatarVersion: 0, kind: "bot" },
  { id: "u3", name: "Cecilia", avatar: "C", avatarVersion: 0, kind: "human" },
  { id: "u4", name: "Maia", avatar: "M", avatarVersion: 0, kind: "bot" },
]

const SAMPLE_DMS: DM[] = [
  {
    id: "k7m3p9x2",
    userId: "",
    kind: "group_dm",
    name: "Launch Crew",
    discriminator: "",
    avatar: "L",
    avatarVersion: 0,
    creatorId: "u1",
    memberCount: 4,
    memberPreviews: SAMPLE_PREVIEWS,
    status: "offline",
    preview: "Alli: Ready for desktop + mobile QA",
    unread: true,
    lastUnreadSeq: 9,
  },
  {
    id: "dm-alice",
    userId: "u3",
    kind: "dm",
    name: "Cecilia",
    discriminator: "7971",
    avatar: "C",
    avatarVersion: 0,
    status: "online",
    preview: "Looks clean — let's merge once green.",
  },
  {
    id: "dm-alli",
    userId: "u2",
    kind: "dm",
    name: "Alli",
    discriminator: "4402",
    avatar: "A",
    avatarVersion: 0,
    status: "online",
    preview: "Uploaded the updated sidebar screenshots.",
    unread: true,
    lastUnreadSeq: 12,
  },
  {
    id: "dm-owen",
    userId: "u5",
    kind: "dm",
    name: "Owen",
    discriminator: "2048",
    avatar: "O",
    avatarVersion: 0,
    status: "offline",
    preview: "Blocked contact",
  },
]

const SAMPLE_BLOCKED_IDS = new Set(["u5"])

const SAMPLE_FOLLOWING_BOTS = {
  k7m3p9x2: [
    { id: "u2", name: "Alli", discriminator: "4402", avatar: null, running: true, lastActivityAt: "2026-12-05T10:00:00.000Z" },
    { id: "u4", name: "Maia", discriminator: "8810", avatar: null, running: true, lastActivityAt: "2026-12-05T10:01:00.000Z" },
  ],
  "dm-alice": [
    { id: "u3", name: "Cecilia", discriminator: "7971", avatar: null, running: true, lastActivityAt: "2026-12-05T10:02:00.000Z" },
  ],
}

const meta = {
  title: "Web/Business/Group DM",
  tags: ["ai-generated"],
  decorators: [(Story) => <AccountFixtures><Story /></AccountFixtures>],
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const CollageAvatars: Story = {
  render: () => (
    <div className="flex flex-wrap items-center gap-6">
      <GroupDmAvatar members={[]} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS.slice(0, 1)} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS.slice(0, 2)} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS} size={24} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS} size={32} />
      <GroupDmAvatar members={SAMPLE_PREVIEWS} size={56} />
    </div>
  ),
}

export const SidebarHeaderAndPill: Story = {
  render: () => (
    <div className="flex flex-wrap items-start gap-8">
      <div className="flex h-124 w-full max-w-sm flex-col border border-border bg-sidebar sm:w-60">
        <DmFollowingBotsProvider enabled={false} previewChannels={SAMPLE_FOLLOWING_BOTS}>
          <DmSidebar
            dms={SAMPLE_DMS}
            activeDm="k7m3p9x2"
            blockedUserIds={SAMPLE_BLOCKED_IDS}
            onPickDm={fn()}
            onCreateGroupDm={fn()}
            onShowFriends={fn()}
            friendRequestCount={3}
            onShowMachines={fn()}
            onShowBots={fn()}
            onShowSchedule={fn()}
            onShowPrivacy={fn()}
          />
        </DmFollowingBotsProvider>
      </div>
      <div className="flex w-full max-w-lg flex-col gap-4">
        <div className="border border-border bg-background">
          <ChannelHeader
            channel="Launch Crew"
            leadingIcon={<GroupDmAvatar members={SAMPLE_PREVIEWS} size={24} />}
            badge={<Badge variant="secondary" className="tabular-nums text-muted-foreground">4 / 32</Badge>}
            rightPanel={null}
            onToggle={fn()}
            tools={{ threads: false, pinned: false, members: true }}
            allowFreeformRename
            renameTitle="Rename Group"
            onRename={fn()}
            onLeave={fn()}
            onDissolve={fn()}
            noServerDefaultNotif
            notifLevel="All Messages"
            onSetNotifLevel={fn()}
          />
        </div>
        <div className="flex flex-wrap gap-3">
          <ChannelPill state="ready" icon="group" onClick={fn()}>Launch Crew</ChannelPill>
          <ChannelPill state="ready" icon="group" seqSuffix={42} onClick={fn()}>Launch Crew</ChannelPill>
        </div>
      </div>
    </div>
  ),
}

function InteractiveGroupDmDialogs() {
  const [createOpen, setCreateOpen] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  return (
    <div className="flex flex-wrap gap-3">
      <Button variant="outline" size="sm" onClick={() => setCreateOpen(true)}>Open Create Dialog</Button>
      <Button variant="outline" size="sm" onClick={() => setInviteOpen(true)}>Open Invite Dialog</Button>
      <CreateGroupDmDialog open={createOpen} onOpenChange={setCreateOpen} onCreated={fn()} />
      <GroupDmInviteDialog channelId="k7m3p9x2" open={inviteOpen} onOpenChange={setInviteOpen} existingMemberIds={new Set(["u1", "u2"])} currentMemberCount={4} />
    </div>
  )
}

const SAMPLE_DIALOG_PROFILES = fixtureProfiles.filter((profile) => profile.id !== fixtureViewer).slice(0, 4)

const SAMPLE_DIALOG_HANDLERS = [
  http.get("*/api/community/friends/accepted", () => communityJson({
    contractVersion: BUSINESS_SCHEMA_VERSION,
    friends: SAMPLE_DIALOG_PROFILES.map((profile) => ({
      id: profile.kind === "bot" && profile.ownerUserId === fixtureViewer ? `selfbot:${profile.id}` : `rel-${profile.id}`,
      userId: profile.id,
      sub: profile.aboutMe ?? "",
    })),
    resources: {
      ...emptyResources(),
      profiles: SAMPLE_DIALOG_PROFILES,
    },
  })),
  http.get("*/api/community/friends/presence", () => communityJson(CommunityPresenceReadSchema.parse({
    online: SAMPLE_DIALOG_PROFILES.slice(0, 2).map((profile) => profile.id),
    offline: SAMPLE_DIALOG_PROFILES.slice(2).map((profile) => profile.id),
  }))),
]

export const InteractiveDialogs: Story = {
  parameters: { msw: { handlers: [...SAMPLE_DIALOG_HANDLERS, ...readHandlers] } },
  render: () => <InteractiveGroupDmDialogs />,
}

const SAMPLE_TIMELINE_MESSAGES: Msg[] = [
  {
    id: "sys-1",
    type: "system",
    authorId: "u1",
    authorName: "gus",
    content: "Created the group and added Gener, Claudette",
    createdAt: "2026-12-03T19:00:00.000Z",
    seq: 1,
  },
  {
    id: "sys-2",
    type: "system",
    authorId: "u1",
    authorName: "gus",
    content: "Added Nova, Orion to the group",
    createdAt: "2026-12-03T19:01:00.000Z",
    seq: 2,
  },
  {
    id: "sys-3",
    type: "system",
    authorId: "u1",
    authorName: "gus",
    content: 'Renamed the group to "Launch Crew"',
    createdAt: "2026-12-03T19:02:00.000Z",
    seq: 3,
  },
  {
    id: "sys-4",
    type: "system",
    authorId: "u4",
    authorName: "Nova",
    content: "Nova left the group",
    createdAt: "2026-12-03T19:03:00.000Z",
    seq: 4,
  },
  {
    id: "chat-1",
    type: "chat",
    authorId: "u1",
    authorName: "gus",
    authorAvatar: "G",
    content: "有感觉吗",
    createdAt: "2026-12-03T19:04:00.000Z",
    seq: 5,
  },
]

const SAMPLE_MEMBERS: Member[] = [
  { id: "m1", userId: "u1", name: "gus", discriminator: "1813", avatar: "G", avatarVersion: 0, status: "online", sub: "", role: "member", source: "explicit", isCreator: true, kind: "human" },
  { id: "m2", userId: "u3", name: "Gener", discriminator: "0001", avatar: "G", avatarVersion: 0, status: "online", sub: "Invited by gus", role: "member", source: "explicit", isCreator: false, kind: "human" },
  { id: "m3", userId: "u2", name: "Claudette", discriminator: "5211", avatar: "C", avatarVersion: 0, status: "online", sub: "Invited by gus", role: "member", source: "explicit", isCreator: false, kind: "bot" },
]

function SystemEventsAndMembersSpecimen() {
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set())
  const [query, setQuery] = useState("")
  const items = flattenMessageItems(SAMPLE_TIMELINE_MESSAGES, undefined, false, false, false, "u1", expandedGroups)
  const filteredMembers = query.trim()
    ? SAMPLE_MEMBERS.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()))
    : SAMPLE_MEMBERS

  return (
    <div className="flex flex-wrap items-start gap-8">
      <div className="w-full max-w-lg rounded-lg border border-border bg-background p-4">
        {items.map((item) => {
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
                  onToggle={() => setExpandedGroups((prev) => {
                    const next = new Set(prev)
                    if (next.has(item.groupId)) next.delete(item.groupId)
                    else next.add(item.groupId)
                    return next
                  })}
                />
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
      <div className="h-96 w-95 overflow-hidden rounded-lg border border-border bg-background">
        <MemberList
          scopeId="story-group-dm"
          members={filteredMembers}
          onSearch={setQuery}
          onAddMember={fn()}
          manageContext={{
            viewerUserId: "u1",
            viewerIsCreator: true,
            unitLabel: "Launch Crew",
            unitKind: "channel",
            onLeave: fn(),
            onRemove: fn(),
          }}
        />
      </div>
    </div>
  )
}

export const SystemEventsAndMembers: Story = {
  render: () => <SystemEventsAndMembersSpecimen />,
}

export const NarrowContactsAndPlusMenu: Story = {
  render: () => (
    <div className="alook-tn flex flex-wrap items-start gap-8 p-4">
      <div
        data-testid="narrow-contacts-sidebar"
        style={{ width: 152 }}
        className="flex h-112 shrink-0 flex-col border border-border bg-sidebar"
      >
        <DmFollowingBotsProvider enabled={false} previewChannels={SAMPLE_FOLLOWING_BOTS}>
          <DmSidebar
            dms={SAMPLE_DMS}
            activeDm="k7m3p9x2"
            blockedUserIds={SAMPLE_BLOCKED_IDS}
            onPickDm={fn()}
            onCreateGroupDm={fn()}
            onNewFriend={fn()}
            onNewBot={fn()}
            onShowFriends={fn()}
            friendRequestCount={3}
            onShowMachines={fn()}
            onShowBots={fn()}
            onShowSchedule={fn()}
            onShowPrivacy={fn()}
          />
        </DmFollowingBotsProvider>
      </div>
    </div>
  ),
  play: async ({ canvasElement }) => {
    await document.fonts.ready
    const header = canvasElement.querySelector<HTMLElement>('[data-slot="dm-sidebar-contacts-header"]')!
    const label = header.querySelector("span")!
    const plusBtn = header.querySelector<HTMLElement>("button")!
    await expect(label.textContent).toBe("Contacts")
    await expect(label.getBoundingClientRect().right).toBeLessThanOrEqual(plusBtn.getBoundingClientRect().left)

    await userEvent.click(plusBtn)
    await waitFor(async () => {
      const menu = document.querySelector('[data-testid="dm-sidebar-contacts-menu"]')
      await expect(menu).not.toBeNull()
      await expect(menu?.textContent).toContain("New Friend")
      await expect(menu?.textContent).toContain("New Bot")
      await expect(menu?.textContent).toContain("New Group")
    })
  },
}
