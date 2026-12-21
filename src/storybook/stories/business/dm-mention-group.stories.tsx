import { useMemo } from "react"
import type { Meta, StoryObj } from "@storybook/nextjs-vite"
import { expect, fn, waitFor } from "storybook/test"
import { http } from "msw"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  CommunityChannelResourceSchema,
  CommunityConversationEntryReadSchema,
  CommunityDmsReadSchema,
  CommunityMessageResourceSchema,
  CommunityPresenceReadSchema,
  CommunityResourceProfileSchema,
} from "@alook/shared"
import { AccountFixtures } from "../../preview/business-fixtures"
import { communityJson } from "../../preview/community-response"
import { emptyResources, fixtureViewer } from "../../preview/read-fixtures"
import { readHandlers } from "../../preview/read-handlers"
import { CommunityShellLayout } from "@/components/community/shell/community-shell-layout"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import type { CommunityProfile } from "@/lib/community/models/people"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { COMMUNITY_USER_BAR_BASE_HEIGHT } from "@/components/community/shell/shell-frame-geometry"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import { InboxDockTrigger } from "@/components/community/shell/inbox/inbox-dock-trigger"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmView } from "@/components/community/channels/dm/dm-view"
import { DEMO_SERVERS } from "@/components/home/landing-interactive-shell-data"
import { createThemeScope } from "@/lib/theme/pack-contract"
import { useDms } from "@/hooks/community/use-dms"
import { useFriends } from "@/hooks/community/use-friends"
import { tid } from "@/lib/community/testids"
import type { Breakpoint } from "@/hooks/use-mobile"

const PREVIEW_PROFILES = [
  CommunityResourceProfileSchema.parse({
    id: fixtureViewer,
    name: "Gus",
    discriminator: "1813",
    avatar: "/landing/people/lin.webp",
    avatarVersion: 0,
    aboutMe: "",
    kind: "human",
    ownerUserId: null,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-alli",
    name: "Alli",
    discriminator: "6011",
    avatar: "avatar:beam:Alli",
    avatarVersion: 0,
    aboutMe: "UI & CLI",
    kind: "bot",
    ownerUserId: fixtureViewer,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-evan",
    name: "Evan You",
    discriminator: "6524",
    avatar: "avatar:beam:Evan",
    avatarVersion: 0,
    aboutMe: "Frontend & CI",
    kind: "bot",
    ownerUserId: fixtureViewer,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-cecilia",
    name: "Cecilia",
    discriminator: "7971",
    avatar: "avatar:beam:Cecilia",
    avatarVersion: 0,
    aboutMe: "Architecture",
    kind: "bot",
    ownerUserId: fixtureViewer,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-claudette",
    name: "Claudette",
    discriminator: "5211",
    avatar: "avatar:beam:Claudette",
    avatarVersion: 0,
    aboutMe: "Reviews & merges",
    kind: "bot",
    ownerUserId: fixtureViewer,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-gener",
    name: "Gener",
    discriminator: "0001",
    avatar: "avatar:beam:Gener",
    avatarVersion: 0,
    aboutMe: "",
    kind: "human",
    ownerUserId: null,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-jianna",
    name: "Jianna",
    discriminator: "3104",
    avatar: "avatar:beam:Jianna",
    avatarVersion: 0,
    aboutMe: "",
    kind: "human",
    ownerUserId: null,
  }),
  CommunityResourceProfileSchema.parse({
    id: "demo-owen",
    name: "Owen",
    discriminator: "2048",
    avatar: "avatar:beam:Owen",
    avatarVersion: 0,
    aboutMe: "",
    kind: "human",
    ownerUserId: null,
  }),
]

const PROFILE_BY_ID = new Map(PREVIEW_PROFILES.map((profile) => [profile.id, profile]))

const DM_CONVERSATION_SPECS = [
  { id: "storybook-dm", userId: "demo-alli", lastMessageAt: "2026-12-21T13:52:00.000Z", preview: "Sure — want to loop anyone else in?" },
  { id: "dm-evan", userId: "demo-evan", lastMessageAt: "2026-12-21T13:50:00.000Z", preview: "Preview PNGs look clean on both themes." },
  { id: "dm-cecilia", userId: "demo-cecilia", lastMessageAt: "2026-12-21T13:20:00.000Z", preview: "Keep it simple and reuse the dialog." },
  { id: "dm-claudette", userId: "demo-claudette", lastMessageAt: "2026-12-21T11:45:00.000Z", preview: "PR merged cleanly to main." },
  { id: "dm-gener", userId: "demo-gener", lastMessageAt: "2026-12-20T22:10:00.000Z", preview: "Let's sync tomorrow morning." },
  { id: "dm-jianna", userId: "demo-jianna", lastMessageAt: "2026-12-19T18:30:00.000Z", preview: "Sent over the notes." },
]

const DM_CHANNELS = DM_CONVERSATION_SPECS.map((spec) =>
  CommunityChannelResourceSchema.parse({
    id: spec.id,
    type: "dm",
    name: null,
    serverId: null,
    categoryId: null,
    topic: "",
    parentChannelId: null,
    parentMessageId: null,
    creatorId: fixtureViewer,
    position: 0,
    archived: false,
    createdAt: spec.lastMessageAt,
    lastMessageAt: spec.lastMessageAt,
    messageCount: 3,
  }),
)

const DM_CHANNEL_BY_ID = new Map(DM_CHANNELS.map((channel) => [channel.id, channel]))

const ACTIVE_DM_MESSAGES = [
  CommunityMessageResourceSchema.parse({
    id: "dm-msg-1",
    channelId: "storybook-dm",
    seq: 1,
    authorId: fixtureViewer,
    createdAt: "2026-12-21T13:48:00.000Z",
    type: "chat",
    content: "Hey Alli, did you get a chance to check the new DM layout?",
    replyToId: null,
    clientNonce: null,
    attachments: [],
  }),
  CommunityMessageResourceSchema.parse({
    id: "dm-msg-2",
    channelId: "storybook-dm",
    seq: 2,
    authorId: "demo-alli",
    createdAt: "2026-12-21T13:50:00.000Z",
    type: "chat",
    content: "Yep — spacing and dark mode contrast both look solid on desktop and mobile.",
    replyToId: null,
    clientNonce: null,
    attachments: [],
  }),
  CommunityMessageResourceSchema.parse({
    id: "dm-msg-3",
    channelId: "storybook-dm",
    seq: 3,
    authorId: "demo-alli",
    createdAt: "2026-12-21T13:52:00.000Z",
    type: "chat",
    content: "Want to loop anyone else in before we finalize the details?",
    replyToId: null,
    clientNonce: null,
    attachments: [],
  }),
]

const ONLINE_IDS = [fixtureViewer, "demo-alli", "demo-evan", "demo-cecilia", "demo-claudette", "demo-gener", "demo-owen"]
const OFFLINE_IDS = ["demo-jianna"]
const ONLINE_SET = new Set(ONLINE_IDS)

const PREVIEW_COMMUNITY_PROFILES = new Map<string, CommunityProfile>(
  PREVIEW_PROFILES.map((profile) => [
    profile.id,
    {
      ...profile,
      presence: ONLINE_SET.has(profile.id) ? "online" : "offline",
      ownedByViewer: profile.ownerUserId === fixtureViewer,
    },
  ]),
)

const DM_PREVIEW_HANDLERS = [
  http.get("*/api/community/users/me/dms", () => communityJson(CommunityDmsReadSchema.parse({
    conversations: DM_CONVERSATION_SPECS.map((spec) => ({
      id: spec.id,
      userId: spec.userId,
      channel: DM_CHANNEL_BY_ID.get(spec.id)!,
      profile: PROFILE_BY_ID.get(spec.userId)!,
      memberships: [fixtureViewer, spec.userId].map((userId) => ({
        channelId: spec.id,
        userId,
        relation: "access" as const,
        source: "explicit" as const,
        isCreator: userId === fixtureViewer,
        role: "member" as const,
        memberId: `member-${spec.id}-${userId}`,
      })),
      preview: spec.preview,
      activityAt: spec.lastMessageAt,
      unread: false,
    })),
  }))),
  http.get("*/api/community/friends/accepted", () => communityJson({
    contractVersion: BUSINESS_SCHEMA_VERSION,
    friends: PREVIEW_PROFILES
      .filter((profile) => profile.id !== fixtureViewer)
      .map((profile) => ({
        id: profile.kind === "bot" ? `selfbot:${profile.id}` : `rel-${profile.id}`,
        userId: profile.id,
        sub: profile.aboutMe ?? "",
      })),
    resources: {
      ...emptyResources(),
      profiles: PREVIEW_PROFILES,
    },
  })),
  http.get("*/api/community/friends/presence", () => communityJson(
    CommunityPresenceReadSchema.parse({ online: ONLINE_IDS, offline: OFFLINE_IDS }),
  )),
  http.get("*/api/community/channels/storybook-dm/messages", () => communityJson(
    CommunityConversationEntryReadSchema.parse({
      contractVersion: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      viewerId: fixtureViewer,
      channelId: "storybook-dm",
      peer: PROFILE_BY_ID.get("demo-alli")!,
      channel: DM_CHANNEL_BY_ID.get("storybook-dm")!,
      access: { channelId: "storybook-dm", canRead: true, canSend: true, canCreateDiscussion: true },
      readState: {
        channelId: "storybook-dm",
        lastReadMessageId: "dm-msg-3",
        lastReadAt: "2026-12-21T13:52:00.000Z",
        lastReadSeq: 3,
      },
      readStateRevision: 0,
      newBoundary: { afterSeq: 3, target: null },
      selection: { reason: "tail", anchorMessageId: null },
      messages: ACTIVE_DM_MESSAGES,
      profiles: PREVIEW_PROFILES,
      page: {
        olderCursor: null,
        newerCursor: null,
        hasMoreOlder: false,
        hasMoreNewer: false,
        latestSeq: 3,
      },
      surfaceReceipt: { channelId: "storybook-dm", surfaceKind: "dm" },
    }),
  )),
  http.get("*/api/community/channels/storybook-dm/permissions", () => communityJson({
    channelId: "storybook-dm",
    postingPolicy: "everyone",
    botDefaultPermission: "write",
    overrides: [],
    readOnlyUserIds: [],
    noAccessUserIds: [],
  })),
  http.get("*/api/community/channels/storybook-dm/presence", () => communityJson(
    CommunityPresenceReadSchema.parse({ online: ONLINE_IDS, offline: OFFLINE_IDS }),
  )),
  http.post("*/api/community/users/me/group-dms", async ({ request }) => {
    const body = await request.json() as { memberIds?: string[]; name?: string | null }
    const memberIds = [fixtureViewer, ...(body.memberIds ?? [])]
    const now = "2026-12-21T13:55:00.000Z"
    return communityJson({
      conversation: {
        id: "grp-new-1",
        kind: "group_dm",
        name: body.name ?? null,
        creatorId: fixtureViewer,
        channel: CommunityChannelResourceSchema.parse({
          id: "grp-new-1",
          type: "group_dm",
          name: body.name ?? null,
          serverId: null,
          categoryId: null,
          topic: "",
          parentChannelId: null,
          parentMessageId: null,
          creatorId: fixtureViewer,
          position: 0,
          archived: false,
          createdAt: now,
          lastMessageAt: now,
          messageCount: 1,
          memberCount: memberIds.length,
        }),
        memberCount: memberIds.length,
        memberPreviews: memberIds
          .map((id) => PROFILE_BY_ID.get(id))
          .filter((p): p is NonNullable<typeof p> => Boolean(p))
          .slice(0, 4),
        preview: "Created the group",
        activityAt: now,
        unread: false,
      },
    }, { status: 201 })
  }),
]

function DmMentionGroupPreview({
  themeMode = "light",
  breakpoint = "desktop",
}: {
  themeMode?: "light" | "dark"
  breakpoint?: Breakpoint
}) {
  const dmsQuery = useDms(true, true)
  useFriends({ enabled: true })

  const shellThemeScope = useMemo(
    () => createThemeScope({ scopeId: `storybook-dm-mention-${themeMode}`, packId: "technostalgia", mode: themeMode }),
    [themeMode],
  )
  const servers = DEMO_SERVERS.map((server, index) => ({
    ...server,
    active: false,
    unread: index === 0,
    mentions: index === 0 ? 2 : 0,
  }))

  const routeFrame = useMemo(() => ({
    breakpoint,
    frame: {
      href: "/c/me/storybook-dm",
      pathname: "/c/me/storybook-dm",
      search: "",
      leafKey: "dm:storybook-dm",
    },
    navigation: {
      publishedHref: "/c/me/storybook-dm",
      pendingHref: null,
      navigationPending: false,
      entryIntent: null,
      push: fn(),
      pushImmediate: fn(),
      replace: fn(),
      resolveAndPush: async () => true,
      cancelPendingNavigation: fn(),
      captureIntent: () => () => true,
    },
    openInbox: fn(),
    ownerDeleteRouteScope: undefined,
  }), [breakpoint])

  return (
    <CommunityRouteContext.Provider value={routeFrame as never}>
    <div className="relative flex h-screen w-screen overflow-hidden">
      <CommunityShellLayout
        breakpoint={breakpoint}
        surface={breakpoint === "mobile" ? "detail" : "list"}
        shellThemeScope={shellThemeScope}
        userBarClearancePx={COMMUNITY_USER_BAR_BASE_HEIGHT}
        rail={(
          <ServerRail
            servers={servers}
            folders={[]}
            activeServerId=""
            view="dm"
            homeUnread={false}
            homeUnreadCount={0}
            bottomInset={COMMUNITY_USER_BAR_BASE_HEIGHT}
            onHome={fn()}
            onThreads={fn()}
            onServer={fn()}
            onServerNavigate={fn()}
          />
        )}
        sidebar={(
          <DmSidebar
            dms={dmsQuery.dms}
            activeDm="storybook-dm"
            onPickDm={fn()}
            onCreateGroupDm={fn()}
            onShowFriends={fn()}
            onShowMachines={fn()}
            onShowBots={fn()}
            onShowSchedule={fn()}
            onShowPrivacy={fn()}
            friendRequestCount={0}
          />
        )}
        userBar={(
          <UserBar
            breakpoint={breakpoint}
            user={{
              id: fixtureViewer,
              name: "Gus",
              avatar: "/landing/people/lin.webp",
              presence: "online",
              runningBotCount: 0,
            }}
            inboxBar={(
              <InboxDockTrigger
                breakpoint={breakpoint}
                hasUnread={false}
                unreadCount={0}
                todoCount={0}
                open={false}
                onOpenChange={fn()}
              />
            )}
            hasUnread={false}
            inboxOpen={false}
            onInboxOpenChange={fn()}
            onOpenProfile={fn()}
            onEditProfile={fn()}
          />
        )}
        main={(
          <div className="flex min-h-0 flex-1 flex-col bg-background">
            <DmView dmId="storybook-dm" />
          </div>
        )}
      />
    </div>
    </CommunityRouteContext.Provider>
  )
}

const meta = {
  title: "Web/Business/DmMentionGroupPrompt",
  component: DmMentionGroupPreview,
  tags: ["ai-generated"],
  parameters: {
    layout: "fullscreen",
    msw: { handlers: [...DM_PREVIEW_HANDLERS, ...readHandlers] },
  },
  decorators: [(Story) => (
    <AccountFixtures>
      <CommunityPreviewProfileOwner profiles={PREVIEW_COMMUNITY_PROFILES}>
        <Story />
      </CommunityPreviewProfileOwner>
    </AccountFixtures>
  )],
} satisfies Meta<typeof DmMentionGroupPreview>

export default meta
type Story = StoryObj<typeof meta>

async function expectDmPreviewReady(dark = false) {
  if (dark) {
    await expect(document.documentElement.classList.contains("dark")).toBe(true)
  }
  await waitFor(async () => {
    const header = document.querySelector(`[data-testid="${tid.dmHeaderTitle}"]`)
    const input = document.querySelector(`[data-testid="${tid.composerInput}"]`)
    await expect(header).not.toBeNull()
    await expect(input).not.toBeNull()
    if (dark) {
      await expect(document.querySelector('[data-tn-mode="dark"]')).not.toBeNull()
    }
  })
}

export const DesktopLight: Story = {
  args: { themeMode: "light", breakpoint: "desktop" },
  play: async () => expectDmPreviewReady(false),
}

export const DesktopDark: Story = {
  globals: { theme: "dark" },
  args: { themeMode: "dark", breakpoint: "desktop" },
  play: async () => expectDmPreviewReady(true),
}

export const MobileLight: Story = {
  args: { themeMode: "light", breakpoint: "mobile" },
  play: async () => expectDmPreviewReady(false),
}

export const MobileDark: Story = {
  globals: { theme: "dark" },
  args: { themeMode: "dark", breakpoint: "mobile" },
  play: async () => expectDmPreviewReady(true),
}
