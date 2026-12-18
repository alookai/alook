import {
  buildDecisionCardEmbed,
  DecisionCardInputSchema,
} from "@alook/shared"
import { fixtureMachine } from "../../preview/machine-fixture"
import type { UserBarUpdateState } from "@/components/community/shell/user-bar/user-bar-extension-state"
import { DEMO_PROFILES } from "@/components/home/landing-interactive-shell-data"
import type { ActionableFriendRequest } from "@/hooks/community/use-friend-request-action-state"
import type { InboxFriendRequest, InboxPinnedDm, InboxTodo, UnreadDm, UnreadServer } from "@/lib/community/models/inbox"
import type { ForumThread, RenderMsg } from "@/lib/community/models/message"

export const SAMPLE_FRIEND_REQUESTS: Array<ActionableFriendRequest<InboxFriendRequest>> = [
  {
    row: {
      id: "fr-tracy",
      userId: "demo-tracy",
      name: "Tracy",
      avatar: "avatar:beam:Tracy",
      avatarVersion: 0,
      createdAt: "2026-12-15T09:00:00.000Z",
    },
  },
]

export const SAMPLE_FRIEND_SCENARIO_DMS: UnreadDm[] = [
  {
    channelId: "demo-dm-shelly",
    otherUserId: "demo-shelly",
    otherUserName: "Shelly",
    otherUserDiscriminator: "2048",
    otherUserAvatar: "avatar:beam:Shelly",
    otherUserAvatarVersion: 0,
    unreadCount: 1,
    lastUnreadSeq: 12,
    lastMessageAt: "2026-12-15T09:14:00.000Z",
  },
  {
    channelId: "demo-dm-maya",
    otherUserId: "demo-maya",
    otherUserName: "Maya",
    otherUserDiscriminator: "4208",
    otherUserAvatar: "avatar:beam:Maya",
    otherUserAvatarVersion: 0,
    unreadCount: 2,
    lastUnreadSeq: 8,
    lastMessageAt: "2026-12-15T09:08:00.000Z",
  },
]

export function createSampleTodos(): InboxTodo[] {
  const card = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary: "Confirm Inbox dock & Server Rail DM badge polish",
      questions: [
        {
          id: "placement",
          header: "Placement",
          question: "Should Inbox live as a calm dedicated bar right above UserBar?",
          options: [
            { id: "above-user-bar", label: "Calm bar above UserBar", description: "Always visible, zero top-layout disruption, upward deck continuity", recommended: true },
            { id: "inside-user-bar", label: "Compact UserBar icon", description: "Keep tucked next to Settings" },
          ],
        },
      ],
    }),
    [{ userId: "demo-viewer", handle: "maya#1001" }],
  )
  return [
    {
      id: "question:todo-inbox-1",
      messageId: "todo-inbox-1",
      channelId: "ch-design-review",
      serverId: "demo-studio",
      server: "Alook",
      channel: "design-review",
      parentChannelId: null,
      createdAt: "2026-12-14T09:10:00.000Z",
      m: {
        id: "todo-inbox-1",
        type: "question",
        seq: 42,
        authorId: "demo-aria",
        authorName: "Aria",
        createdAt: "2026-12-14T09:10:00.000Z",
        content: "Confirm Inbox dock & Server Rail DM badge polish",
        decisionCard: card,
      },
    },
  ]
}

export const SAMPLE_UNREADS: UnreadServer[] = [
  {
    serverId: "demo-studio",
    serverName: "Alook",
    channels: [
      {
        channelId: "ch-design-review",
        channelName: "design-review",
        type: "text",
        lastMessageAt: "2026-12-14T09:12:00.000Z",
        lastUnreadSeq: 43,
        unreadCount: 3,
        mentionCount: 1,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-release-notes",
        channelName: "release-notes",
        type: "text",
        lastMessageAt: "2026-12-14T09:04:00.000Z",
        lastUnreadSeq: 18,
        unreadCount: 2,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

export const SAMPLE_FORUM_UNREADS: UnreadServer[] = [
  {
    serverId: "demo-studio",
    serverName: "Alook",
    channels: [
      {
        channelId: "ch-fixes",
        channelName: "fixes",
        type: "forum",
        lastMessageAt: "2026-12-14T09:14:00.000Z",
        lastUnreadSeq: 652,
        unreadCount: 3,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
        forumOpeners: [
          {
            channelId: "post-active-652",
            channelName: "Improve keyboard navigation in stacked Inbox deck",
            type: "thread",
            lastMessageAt: "2026-12-14T09:14:00.000Z",
            mentionCount: 0,
            parentChannelId: "ch-fixes",
            openerMessageId: "op-652",
            openerSeq: 652,
            openerUnread: true,
          },
          {
            channelId: "post-archived-651",
            channelName: "Weekly release room recap",
            type: "thread",
            lastMessageAt: "2026-12-14T08:42:00.000Z",
            mentionCount: 0,
            parentChannelId: "ch-fixes",
            openerMessageId: "op-651",
            openerSeq: 651,
            openerUnread: true,
          },
          {
            channelId: "post-archived-649",
            channelName: "Audit archived forum post hydration and focus geometry on narrow mobile screens",
            type: "thread",
            lastMessageAt: "2026-12-14T07:15:00.000Z",
            mentionCount: 0,
            parentChannelId: "ch-fixes",
            openerMessageId: "op-649",
            openerSeq: 649,
            openerUnread: true,
          },
        ],
      },
      {
        channelId: "ch-design-review",
        channelName: "design-review",
        type: "text",
        lastMessageAt: "2026-12-14T09:04:00.000Z",
        lastUnreadSeq: 43,
        unreadCount: 1,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

export const SAMPLE_INBOX_FORUM_POSTS: ForumThread[] = (() => {
  const profiles = [...DEMO_PROFILES.values()]
  const authorA = profiles[0]
  const authorB = profiles[1] ?? authorA
  const authorC = profiles[2] ?? authorA
  const toParticipant = (profile: typeof authorA) => ({
    id: profile?.id ?? "demo-aria",
    name: profile?.name ?? "Aria",
    avatar: profile?.avatar ?? "A",
    avatarVersion: 0,
  })
  const now = Date.now()
  return [
    {
      id: "post-active-652",
      name: "Improve keyboard navigation in stacked Inbox deck",
      authorId: authorA?.id ?? "demo-gus",
      authorAvatar: authorA?.avatar ?? "G",
      authorAvatarVersion: 0,
      openerMessageId: "op-652",
      parentSeq: 652,
      archived: false,
      tags: ["inbox", "ui"],
      preview: "Keep card focus and swipe velocity consistent across desktop and narrow mobile panes.",
      parent: { authorId: authorA?.id, authorName: authorA?.name ?? "Gus", text: "Keep card focus and swipe velocity consistent across desktop and narrow mobile panes." },
      lastMessageAt: new Date(now - 5 * 60_000).toISOString(),
      messageCount: 5,
      participants: [authorA, authorB, authorC].filter(Boolean).map(toParticipant),
      participantCount: 3,
    },
    {
      id: "post-archived-651",
      name: "Weekly release room recap",
      authorId: authorB?.id ?? "demo-shelly",
      authorAvatar: authorB?.avatar ?? "S",
      authorAvatarVersion: 0,
      openerMessageId: "op-651",
      parentSeq: 651,
      archived: true,
      tags: ["release", "archived"],
      preview: "Shipped the unified Inbox dock and frameless dialogs across desktop and mobile.",
      parent: { authorId: authorB?.id, authorName: authorB?.name ?? "Shelly", text: "Shipped the unified Inbox dock and frameless dialogs across desktop and mobile." },
      lastMessageAt: new Date(now - 42 * 60_000).toISOString(),
      messageCount: 4,
      participants: [authorB, authorC].filter(Boolean).map(toParticipant),
      participantCount: 2,
    },
    {
      id: "post-archived-649",
      name: "Audit archived forum post hydration and focus geometry on narrow mobile screens",
      authorId: authorC?.id ?? "demo-alli",
      authorAvatar: authorC?.avatar ?? "A",
      authorAvatarVersion: 0,
      openerMessageId: "op-649",
      parentSeq: 649,
      archived: true,
      tags: ["bug", "mobile", "archived"],
      preview: "Verified live entry proof and zero sidebar leakage when archived posts stay unread.",
      parent: { authorId: authorC?.id, authorName: authorC?.name ?? "Alli", text: "Verified live entry proof and zero sidebar leakage when archived posts stay unread." },
      lastMessageAt: new Date(now - 3 * 3600_000).toISOString(),
      messageCount: 7,
      participants: profiles.slice(0, 4).map(toParticipant),
      participantCount: 4,
    },
  ]
})()

export const SAMPLE_UNREAD_DMS: UnreadDm[] = [
  {
    channelId: "dm-aria",
    otherUserId: "demo-aria",
    otherUserName: "Aria",
    otherUserDiscriminator: "1024",
    otherUserAvatar: "avatar:beam:Aria",
    otherUserAvatarVersion: 0,
    unreadCount: 3,
    lastUnreadSeq: 12,
    lastMessageAt: "2026-12-14T09:14:00.000Z",
  },
  {
    channelId: "dm-liam",
    otherUserId: "demo-liam",
    otherUserName: "Liam",
    otherUserDiscriminator: "2048",
    otherUserAvatar: "avatar:beam:Liam",
    otherUserAvatarVersion: 0,
    unreadCount: 2,
    lastUnreadSeq: 8,
    lastMessageAt: "2026-12-14T09:08:00.000Z",
  },
]

export const SAMPLE_TRIAGE_OVERFLOW_DMS: UnreadDm[] = [
  ...SAMPLE_UNREAD_DMS,
  {
    channelId: "dm-nora",
    otherUserId: "demo-nora",
    otherUserName: "Nora",
    otherUserDiscriminator: "3102",
    otherUserAvatar: "avatar:beam:Nora",
    otherUserAvatarVersion: 0,
    unreadCount: 4,
    lastUnreadSeq: 21,
    lastMessageAt: "2026-12-14T09:02:00.000Z",
  },
  {
    channelId: "dm-devin",
    otherUserId: "demo-devin",
    otherUserName: "Devin",
    otherUserDiscriminator: "4412",
    otherUserAvatar: "avatar:beam:Devin",
    otherUserAvatarVersion: 0,
    unreadCount: 1,
    lastUnreadSeq: 15,
    lastMessageAt: "2026-12-14T08:54:00.000Z",
  },
]

export const SAMPLE_TRIAGE_OVERFLOW_UNREADS: UnreadServer[] = [
  {
    serverId: "demo-studio",
    serverName: "Alook",
    channels: [
      {
        channelId: "ch-design-review",
        channelName: "design-review",
        type: "text",
        lastMessageAt: "2026-12-14T09:12:00.000Z",
        lastUnreadSeq: 43,
        unreadCount: 3,
        mentionCount: 1,
        hasDirectUnread: true,
        children: [
          {
            channelId: "th-triage-copy",
            channelName: "Inbox triage copy review",
            type: "thread",
            lastMessageAt: "2026-12-14T09:11:00.000Z",
            lastUnreadSeq: 9,
            unreadCount: 2,
            mentionCount: 1,
            parentChannelId: "ch-design-review",
          },
        ],
      },
      {
        channelId: "ch-release-notes",
        channelName: "release-notes",
        type: "text",
        lastMessageAt: "2026-12-14T09:04:00.000Z",
        lastUnreadSeq: 18,
        unreadCount: 2,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-engineering",
        channelName: "engineering",
        type: "text",
        lastMessageAt: "2026-12-14T08:58:00.000Z",
        lastUnreadSeq: 76,
        unreadCount: 6,
        mentionCount: 2,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-bug-triage",
        channelName: "bug-triage",
        type: "text",
        lastMessageAt: "2026-12-14T08:49:00.000Z",
        lastUnreadSeq: 31,
        unreadCount: 4,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-ship-log",
        channelName: "ship-log",
        type: "text",
        lastMessageAt: "2026-12-14T08:30:00.000Z",
        lastUnreadSeq: 12,
        unreadCount: 1,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
      {
        channelId: "ch-mobile-qa",
        channelName: "mobile-qa",
        type: "text",
        lastMessageAt: "2026-12-14T08:15:00.000Z",
        lastUnreadSeq: 19,
        unreadCount: 3,
        mentionCount: 1,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

export const SAMPLE_INBOX_MESSAGES: Record<string, RenderMsg[]> = {
  "demo-dm-shelly": [
    {
      id: "msg-shelly-1",
      type: "chat",
      seq: 12,
      authorId: "demo-shelly",
      authorName: "Shelly",
      createdAt: "2026-12-15T09:14:00.000Z",
      content: "Just shared the updated mobile triage notes — take a look when you have a minute!",
      grouped: false,
    },
  ],
  "dm-aria": [
    {
      id: "msg-dm-1",
      type: "chat",
      seq: 11,
      authorId: "demo-aria",
      authorName: "Aria",
      createdAt: "2026-12-14T09:12:00.000Z",
      content: "Server Rail Home DM badge is wired directly to attentionScopes with 99+ cap.",
      grouped: false,
    },
    {
      id: "msg-dm-2",
      type: "chat",
      seq: 12,
      authorId: "demo-aria",
      authorName: "Aria",
      createdAt: "2026-12-14T09:14:00.000Z",
      content: "Ready for full-surface desktop and mobile review whenever you are.",
      grouped: true,
    },
  ],
  "ch-design-review": [
    {
      id: "msg-ch-1",
      type: "chat",
      seq: 43,
      authorId: "demo-noah",
      authorName: "Noah",
      createdAt: "2026-12-14T09:12:00.000Z",
      content: "Unified bottom-left Inbox dock keeps top headers aligned across every workspace.",
      grouped: false,
    },
  ],
}

export const SAMPLE_MAIN_MESSAGES = [
  {
    id: "m1",
    authorId: "demo-aria",
    authorName: "Aria",
    avatar: "avatar:beam:Aria",
    time: "09:10",
    body: "DM unreads now show a crisp numeric count badge right on the Home icon in Server Rail — matching servers 1:1.",
  },
  {
    id: "m2",
    authorId: "demo-noah",
    authorName: "Noah",
    avatar: "avatar:beam:Noah",
    time: "09:12",
    body: "And placing a calm matte Inbox bar directly above UserBar separates triage from Settings without disrupting the top headers.",
  },
  {
    id: "m3",
    authorId: "demo-liam",
    authorName: "Liam",
    avatar: "avatar:beam:Liam",
    time: "09:14",
    body: "Press ⌘I anywhere outside an editor to open the fanned triage deck without losing your active thread.",
  },
]

export function createSamplePinnedDms(): InboxPinnedDm[] {
  const now = Date.now()
  return [
    {
      channelId: "dm-aria",
      kind: "dm",
      name: "Aria",
      userId: "demo-aria",
      discriminator: "1024",
      avatar: "avatar:beam:Aria",
      presence: "online",
      preview: "Pinned tab now lives right inside Inbox with previews and timestamps.",
      activityAt: new Date(now - 2 * 60_000).toISOString(),
      pinnedAt: new Date(now - 60 * 60_000).toISOString(),
      unread: true,
      unreadCount: 3,
    },
    {
      channelId: "dm-liam",
      kind: "dm",
      name: "Liam",
      userId: "demo-liam",
      discriminator: "2048",
      avatar: "avatar:beam:Liam",
      presence: "online",
      preview: "Zero vertical line peeking through between Inbox and UserBar now.",
      activityAt: new Date(now - 18 * 60_000).toISOString(),
      pinnedAt: new Date(now - 2 * 60 * 60_000).toISOString(),
      unread: true,
    },
    {
      channelId: "dm-group-design",
      kind: "group_dm",
      name: "Design Craft Crew",
      userId: "",
      avatar: "",
      memberCount: 4,
      memberPreviews: [
        { id: "demo-aria", name: "Aria", avatar: "avatar:beam:Aria", avatarVersion: 0 },
        { id: "demo-noah", name: "Noah", avatar: "avatar:beam:Noah", avatarVersion: 0 },
        { id: "demo-liam", name: "Liam", avatar: "avatar:beam:Liam", avatarVersion: 0 },
      ],
      preview: "Noah: Keeping the dock strictly 2-tier saves 64px on mobile.",
      activityAt: new Date(now - 2 * 60 * 60_000).toISOString(),
      pinnedAt: new Date(now - 5 * 60 * 60_000).toISOString(),
      unread: false,
    },
    {
      channelId: "dm-devin",
      kind: "dm",
      name: "Devin",
      userId: "demo-devin",
      discriminator: "4412",
      avatar: "avatar:beam:Devin",
      presence: "offline",
      preview: "Pushed the ServerRail unread projection contract test.",
      activityAt: new Date(now - 26 * 60 * 60_000).toISOString(),
      pinnedAt: new Date(now - 24 * 60 * 60_000).toISOString(),
      unread: false,
    },
  ]
}

export const SAMPLE_UPDATE_STATE: UserBarUpdateState = {
  phase: "expanded",
  targetMachineIds: [fixtureMachine.id],
  acceptedMachineIds: [],
  failedMachineIds: [],
  pendingMachineIds: [],
}
