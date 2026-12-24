import type { BotTask } from "@/lib/community/models/bot-task"
import type { Category, NavigationServer } from "@/lib/community/models/navigation"
import type { DM } from "@/lib/community/models/people"
import type { ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import type { LandingRoom } from "./landing-shell-motion-timeline"

export const MOTION_SERVERS: NavigationServer[] = [
  { id: "gus", name: "Gus", initial: "G", active: true, unread: false, mentions: 0, isOwner: true, icon: null },
]

export const MOTION_RAIL_SNAPSHOT: ActiveSessionsSnapshot = {
  total: 2,
  tier: "warm",
  botGroups: [
    {
      botId: "alli",
      name: "Alli",
      avatar: "avatar:beam:Alli",
      isWorking: true,
      modelProvider: "claude",
      modelLabel: "claude-sonnet-4-6",
      tasks: [],
    },
    {
      botId: "maya",
      name: "Maya",
      avatar: "avatar:beam:Maya",
      isWorking: true,
      modelProvider: "codex-app",
      modelLabel: "gpt-5.4",
      tasks: [],
    },
  ],
}

export const MOTION_RAIL_TASKS: readonly BotTask[] = [
  {
    id: "motion-task-headline",
    messageId: "motion-headline",
    channelId: "general",
    channelName: "general",
    channelType: "text",
    serverId: "gus",
    serverName: "Gus",
    title: "Review updated mobile headline",
    status: "blocked",
    latestNote: "Preview is ready for your check",
    blockedBy: [{ id: "gus", name: "Gus", avatar: LANDING_HUMAN_AVATARS.gus }],
    createdAt: "2026-08-06T12:18:00Z",
    updatedAt: "2026-08-06T12:21:00Z",
    participants: [
      {
        botId: "alli",
        botName: "Alli",
        botAvatar: "avatar:beam:Alli",
        status: "blocked",
        latestNote: "Preview is ready for your check",
        blockedBy: [{ id: "gus", name: "Gus", avatar: LANDING_HUMAN_AVATARS.gus }],
        createdAt: "2026-08-06T12:18:00Z",
        updatedAt: "2026-08-06T12:21:00Z",
      },
    ],
  },
]

export const MOTION_SPACE_SERVERS: NavigationServer[] = [
  { id: "work", name: "Studio", initial: "S", active: true, unread: false, mentions: 0, isOwner: true, icon: null },
  { id: "life", name: "Home", initial: "H", active: false, unread: false, mentions: 0, isOwner: true, icon: null },
  { id: "play", name: "Game Night", initial: "G", active: false, unread: false, mentions: 0, isOwner: true, icon: null },
]

export const MOTION_OVERVIEW_SERVERS: NavigationServer[] = [
  ...MOTION_SERVERS,
  ...MOTION_SPACE_SERVERS.map((server) => ({ ...server, active: false })),
]

export const MOTION_CHANNELS: Category[] = [
  {
    id: "cat_public",
    name: "Public",
    channels: [
      { id: "general", name: "general", active: true, unread: false, type: "text" },
    ],
  },
  {
    id: "cat_private",
    name: "Private",
    private: true,
    channels: [
      { id: "launch", name: "launch-room", active: false, unread: false, type: "text" },
    ],
  },
]

export const MOTION_SPACE_CHANNELS: Record<LandingRoom, Category[]> = {
  work: [
    { id: "cat_work_public", name: "Public", channels: [{ id: "work-general", name: "general", active: true, unread: false, type: "text" }, { id: "work-design", name: "design-review", active: false, unread: false, type: "text" }] },
    { id: "cat_work_private", name: "Private", private: true, channels: [{ id: "work-launch", name: "launch-room", active: false, unread: false, type: "text" }, { id: "work-release", name: "release-notes", active: false, unread: false, type: "text" }] },
  ],
  life: [
    { id: "cat_life_public", name: "Public", channels: [{ id: "life-kitchen", name: "kitchen", active: true, unread: false, type: "text" }, { id: "life-photos", name: "photos", active: false, unread: false, type: "text" }] },
    { id: "cat_life_private", name: "Private", private: true, channels: [{ id: "life-plans", name: "family-plans", active: false, unread: false, type: "text" }, { id: "life-travel", name: "travel", active: false, unread: false, type: "text" }] },
  ],
  play: [
    { id: "cat_play_public", name: "Public", channels: [{ id: "play-lobby", name: "lobby", active: true, unread: false, type: "text" }, { id: "play-clips", name: "clips", active: false, unread: false, type: "text" }] },
    { id: "cat_play_private", name: "Private", private: true, channels: [{ id: "play-party", name: "party-chat", active: false, unread: false, type: "text" }, { id: "play-strategy", name: "strategy", active: false, unread: false, type: "text" }] },
  ],
}

export const MOTION_CONTINUITY_CHANNELS: Record<LandingRoom, Category[]> = {
  work: [
    {
      id: "cat_continuity_work",
      name: "Public",
      channels: [
        { id: "continuity-frontend-design", name: "frontend-design", active: true, unread: false, type: "text" },
        { id: "continuity-launch", name: "launch", active: false, unread: false, type: "text" },
      ],
    },
  ],
  life: [
    {
      id: "cat_continuity_life",
      name: "Private",
      private: true,
      channels: [
        { id: "continuity-family", name: "family", active: true, unread: false, type: "text" },
        { id: "continuity-travel", name: "travel", active: false, unread: false, type: "text" },
      ],
    },
  ],
  play: MOTION_SPACE_CHANNELS.play,
}

export const MOTION_DMS: DM[] = [
  { id: "dm-alli", userId: "alli", name: "Alli", discriminator: "8145", avatar: "avatar:beam:alli", avatarVersion: 0, status: "online", preview: "Available" },
]
