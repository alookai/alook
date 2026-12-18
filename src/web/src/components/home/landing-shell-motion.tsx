"use client"

import "@/app/community-preview.css"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createPortal } from "react-dom"
import { createCommunityDbRegistry, type CommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { MousePointer2 } from "lucide-react";
import { Activity, BarChart3, Bot, Check, Monitor, MoreVertical, RotateCcw, Search, UserPlus } from "@/components/icons/lucide";
import type {
  BotTriggerRequestPayload,
  BotWebhookDelivery,
  BotWebhookSummary,
  CommunityMachineSummary,
} from "@alook/shared"
import { AgentAvatar, type AvatarDraft } from "@/components/avatar"
import { Button } from "@/components/ui/button"
import { ComposerPreview } from "@/components/community/messages/composer/composer-preview"
import { BotCardView } from "@/components/community/bots/bot-card-view"
import { Input } from "@/components/ui/input"
import { AppSurface } from "@/components/ui/app-surface"
import { SheetBody, SheetFooter, SheetHeader } from "@/components/ui/sheet"
import { Shell } from "@/components/community/shell/shell"
import { ServerRail } from "@/components/community/shell/rail/server-rail"
import { ChannelSidebarTreeOwner } from "@/components/community/channels/sidebar/channel-sidebar-tree-owner"
import { DmSidebar } from "@/components/community/channels/dm/dm-sidebar"
import { DmHeader } from "@/components/community/channels/dm/dm-header"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { Avatar } from "@/components/community/community-avatar"
import { Message } from "@/components/community/messages/message"
import { ComposerAccessoryRail } from "@/components/community/messages/composer/composer-accessory-rail"
import { ConversationFooterShell, ConversationFooterSlotProvider, useConversationFooterSlot } from "@/components/community/messages/composer/conversation-footer-shell"
import { InboxPopover } from "@/components/community/shell/inbox/community-inbox-popover"
import { InboxMessagePreview } from "@/components/community/shell/inbox/inbox-message-preview"
import { MachineCard } from "@/components/community/machines/machine-card"
import { PairMachineSteps } from "@/components/community/machines/pair-machine-sheet"
import { ConnectTile } from "@/components/community/onboarding-tiles/connect-tile"
import { BotFormFields } from "@/components/community/bots/bot-form-fields"
import { BotRuntimeFields } from "@/components/community/bots/bot-runtime-fields"
import { BotActiveSummary } from "@/components/community/bots/bot-active-summary"
import {
  BotTriggerHistoryList,
  BotTriggersListPanel,
} from "@/components/community/bots/bot-triggers-list-panel"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { addLocalDays, formatMonthHeadingParts, startOfLocalDay } from "@/components/community/schedule/schedule-date"
import { ScheduleAgendaView } from "@/components/community/schedule/schedule-agenda-view"
import type { ScheduleActor, ScheduleOccurrenceItem } from "@/components/community/schedule/schedule-types"
import { UserBar } from "@/components/community/shell/user-bar/user-bar"
import type { Category, NavigationServer } from "@/lib/community/models/navigation"
import type { CommunityProfile, DM } from "@/lib/community/models/people"
import type { RenderMsg } from "@/lib/community/models/message"
import type { UnreadServer } from "@/lib/community/models/inbox"
import { serializeBeamSeed } from "@/lib/avatar/seed-url"
import { tid } from "@/lib/community/testids"
import { CommunityPreviewProfileOwner } from "@/stores/community/profile-preview"
import {
  LANDING_MACHINE_RUNTIMES,
  LANDING_IDENTITY_MAYA,
  SCENE_BEAT_DURATION_MS,
  SCENE_FINAL_HOLD_MS,
  SCENE_MAX_BEAT,
  galleryCameraTransform,
  sceneSnapshot,
  type LandingScene,
  type LandingRoom,
  type SceneSnapshot,
} from "./landing-shell-motion-timeline"
import styles from "./landing-shell-motion.module.css"
import { LANDING_DEMO_REQUESTS } from "./landing-demo-copy"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import { useLandingMotionPlayback } from "./use-landing-motion-playback"

const SERVERS: NavigationServer[] = [
  { id: "gus", name: "Gus", initial: "G", active: true, unread: false, mentions: 0, isOwner: true, icon: null },
]

const SPACE_SERVERS: NavigationServer[] = [
  { id: "work", name: "Studio", initial: "S", active: true, unread: false, mentions: 0, isOwner: true, icon: null },
  { id: "life", name: "Home", initial: "H", active: false, unread: false, mentions: 0, isOwner: true, icon: null },
  { id: "play", name: "Game Night", initial: "G", active: false, unread: false, mentions: 0, isOwner: true, icon: null },
]

const OVERVIEW_SERVERS: NavigationServer[] = [
  ...SERVERS,
  ...SPACE_SERVERS.map((server) => ({ ...server, active: false })),
]

const CHANNELS: Category[] = [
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

const SPACE_CHANNELS: Record<LandingRoom, Category[]> = {
  work: [
    {
      id: "cat_work_public",
      name: "Public",
      channels: [
        { id: "work-general", name: "general", active: true, unread: false, type: "text" },
        { id: "work-design", name: "design-review", active: false, unread: false, type: "text" },
      ],
    },
    {
      id: "cat_work_private",
      name: "Private",
      private: true,
      channels: [
        { id: "work-launch", name: "launch-room", active: false, unread: false, type: "text" },
        { id: "work-release", name: "release-notes", active: false, unread: false, type: "text" },
      ],
    },
  ],
  life: [
    {
      id: "cat_life_public",
      name: "Public",
      channels: [
        { id: "life-kitchen", name: "kitchen", active: true, unread: false, type: "text" },
        { id: "life-photos", name: "photos", active: false, unread: false, type: "text" },
      ],
    },
    {
      id: "cat_life_private",
      name: "Private",
      private: true,
      channels: [
        { id: "life-plans", name: "family-plans", active: false, unread: false, type: "text" },
        { id: "life-travel", name: "travel", active: false, unread: false, type: "text" },
      ],
    },
  ],
  play: [
    {
      id: "cat_play_public",
      name: "Public",
      channels: [
        { id: "play-lobby", name: "lobby", active: true, unread: false, type: "text" },
        { id: "play-clips", name: "clips", active: false, unread: false, type: "text" },
      ],
    },
    {
      id: "cat_play_private",
      name: "Private",
      private: true,
      channels: [
        { id: "play-party", name: "party-chat", active: false, unread: false, type: "text" },
        { id: "play-strategy", name: "strategy", active: false, unread: false, type: "text" },
      ],
    },
  ],
}

const CONTINUITY_CHANNELS: Record<LandingRoom, Category[]> = {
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
  play: SPACE_CHANNELS.play,
}

const DMS: DM[] = [
  { id: "dm-alli", userId: "alli", name: "Alli", discriminator: "8145", avatar: "avatar:beam:alli", avatarVersion: 0, status: "online", preview: "Available" },
]

const MESSAGES: RenderMsg[] = [
  {
    id: "m-gus",
    type: "chat",
    authorId: "gus",
    authorName: "Gus",
    authorAvatar: LANDING_HUMAN_AVATARS.gus,
    content: LANDING_DEMO_REQUESTS.server,
    createdAt: "2026-08-06T04:20:00.000Z",
    seq: 425,
    grouped: false,
  },
  {
    id: "m-alli",
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "I’ve made it larger and checked the phone layout. The updated preview is ready for review.",
    createdAt: "2026-08-06T04:21:00.000Z",
    seq: 426,
    grouped: false,
  },
  {
    id: "m-ruth",
    type: "chat",
    authorId: "ruth",
    authorName: "Ruthann",
    authorAvatar: LANDING_HUMAN_AVATARS.ruth,
    content: "The headline is clearer. Can you update the button text to match?",
    createdAt: "2026-08-06T04:22:00.000Z",
    seq: 427,
    grouped: false,
  },
  {
    id: "m-shelly",
    type: "chat",
    authorId: "shelly",
    authorName: "Shelly",
    authorAvatar: LANDING_HUMAN_AVATARS.shelly,
    content: "I’ve reviewed the updated page. It’s ready to use.",
    createdAt: "2026-08-06T04:23:00.000Z",
    seq: 428,
    grouped: false,
  },
]

const SPACE_MESSAGES: Record<LandingRoom, RenderMsg[]> = {
  work: [
    {
      id: "space-work-gus",
      type: "chat",
      authorId: "gus",
      authorName: "Gus",
      authorAvatar: LANDING_HUMAN_AVATARS.gus,
      content: "The new gallery story is ready.",
      createdAt: "2026-08-06T06:00:00.000Z",
      seq: 501,
      grouped: false,
    },
    {
      id: "space-work-shelly",
      type: "chat",
      authorId: "shelly",
      authorName: "Shelly",
      authorAvatar: LANDING_HUMAN_AVATARS.shelly,
      content: "I’ll ship it after review.",
      createdAt: "2026-08-06T06:00:05.000Z",
      seq: 502,
      grouped: false,
    },
  ],
  life: [
    {
      id: "space-life-gus",
      type: "chat",
      authorId: "gus-life",
      authorName: "Gus",
      authorAvatar: LANDING_HUMAN_AVATARS.gus,
      content: "Dinner at seven?",
      createdAt: "2026-08-06T06:01:00.000Z",
      seq: 503,
      grouped: false,
    },
    {
      id: "space-life-alli",
      type: "chat",
      authorId: "alli-life",
      authorName: "Alli",
      authorAvatar: "avatar:beam:alli",
      content: "I’ll remind everyone.",
      createdAt: "2026-08-06T06:01:04.000Z",
      seq: 504,
      grouped: false,
    },
    {
      id: "space-life-maya",
      type: "chat",
      authorId: "maya",
      authorName: "Maya",
      authorAvatar: "avatar:beam:maya",
      content: "I’m in — I’ll bring dessert.",
      createdAt: "2026-08-06T06:01:08.000Z",
      seq: 505,
      grouped: false,
    },
  ],
  play: [
    {
      id: "space-play-noah",
      type: "chat",
      authorId: "noah",
      authorName: "Noah",
      authorAvatar: LANDING_HUMAN_AVATARS.noah,
      content: "Game night at eight.",
      createdAt: "2026-08-06T06:02:00.000Z",
      seq: 506,
      grouped: false,
    },
    {
      id: "space-play-quest",
      type: "chat",
      authorId: "quest",
      authorName: "Quest Bot",
      authorAvatar: "avatar:beam:quest",
      content: "The room and teams are ready.",
      createdAt: "2026-08-06T06:02:04.000Z",
      seq: 507,
      grouped: false,
    },
    {
      id: "space-play-gus",
      type: "chat",
      authorId: "gus-play",
      authorName: "Gus",
      authorAvatar: LANDING_HUMAN_AVATARS.gus,
      content: "Let’s go.",
      createdAt: "2026-08-06T06:02:08.000Z",
      seq: 508,
      grouped: false,
    },
  ],
}

const IDENTITY_MESSAGES: Record<LandingRoom, RenderMsg[]> = Object.fromEntries(
  (["work", "life", "play"] as const).map((room, index) => [
    room,
    [{
      id: `identity-${room}-maya`,
      type: "chat" as const,
      ...LANDING_IDENTITY_MAYA,
      createdAt: `2026-08-06T06:0${index}:08.000Z`,
      seq: 520 + index,
      grouped: false,
    }],
  ]),
) as Record<LandingRoom, RenderMsg[]>

const DM_MESSAGES: RenderMsg[] = [
  {
    id: "dm-message-gus",
    type: "chat",
    authorId: "gus",
    authorName: "Gus",
    authorAvatar: LANDING_HUMAN_AVATARS.gus,
    content: LANDING_DEMO_REQUESTS.provider,
    createdAt: "2026-08-06T04:21:00.000Z",
    seq: 429,
    grouped: false,
  },
  {
    id: "dm-message-alli",
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "Hi Gus — I’m running on Codex.",
    createdAt: "2026-08-06T04:21:04.000Z",
    seq: 430,
    grouped: false,
  },
]

const CONTINUITY_DM_MESSAGES: RenderMsg[] = [
  {
    id: "continuity-dm-gus",
    type: "chat",
    authorId: "gus",
    authorName: "Gus",
    authorAvatar: LANDING_HUMAN_AVATARS.gus,
    content: LANDING_DEMO_REQUESTS.continuity,
    createdAt: "2026-08-07T08:30:00.000Z",
    seq: 610,
    grouped: false,
  },
  {
    id: "continuity-dm-alli",
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "I’ll check the page with Shelly, then ask Tracy about the weekend plan.",
    createdAt: "2026-08-07T08:30:04.000Z",
    seq: 611,
    grouped: false,
  },
]

export const CONTINUITY_WORK_MESSAGES: RenderMsg[] = [
  {
    id: "continuity-work-alli",
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "@Shelly#3863 Have you checked the updated page on your phone?",
    createdAt: "2026-08-07T08:31:00.000Z",
    seq: 612,
    grouped: false,
  },
  {
    id: "continuity-work-shelly",
    type: "chat",
    authorId: "shelly",
    authorName: "Shelly",
    authorAvatar: LANDING_HUMAN_AVATARS.shelly,
    content: "Yes. The headline is clearer. The button text still needs an update.",
    createdAt: "2026-08-07T08:31:05.000Z",
    seq: 613,
    grouped: false,
  },
]

const CONTINUITY_LIFE_MESSAGES: RenderMsg[] = [
  {
    id: "continuity-life-alli",
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "@Tracy#2048 Can we confirm the Saturday plan we discussed?",
    createdAt: "2026-08-07T08:32:00.000Z",
    seq: 614,
    grouped: false,
  },
  {
    id: "continuity-life-tracy",
    type: "chat",
    authorId: "tracy",
    authorName: "Tracy",
    authorAvatar: LANDING_HUMAN_AVATARS.tracy,
    content: "Saturday at six works. I’ve added the address to our plan.",
    createdAt: "2026-08-07T08:32:05.000Z",
    seq: 615,
    grouped: false,
  },
]

export const LANDING_PREVIEW_PROFILES = new Map<string, CommunityProfile>(
  [
    ...MESSAGES,
    ...Object.values(SPACE_MESSAGES).flat(),
    ...Object.values(IDENTITY_MESSAGES).flat(),
    ...DM_MESSAGES,
    ...CONTINUITY_DM_MESSAGES,
    ...CONTINUITY_WORK_MESSAGES,
    ...CONTINUITY_LIFE_MESSAGES,
  ].flatMap((message): [string, CommunityProfile][] => {
    if (!message.authorId || !message.authorName) return []
    return [[message.authorId, {
      id: message.authorId,
      name: message.authorName,
      avatar: message.authorAvatar,
    }]]
  }),
)

const CONTINUITY_WORK_UNREAD: UnreadServer[] = [
  {
    serverId: "work",
    serverName: "Studio",
    channels: [
      {
        channelId: "continuity-frontend-design",
        channelName: "frontend-design",
        type: "text",
        lastMessageAt: "2026-08-07T08:31:05.000Z",
        lastUnreadSeq: 613,
        unreadCount: CONTINUITY_WORK_MESSAGES.length,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

const CONTINUITY_LIFE_UNREAD: UnreadServer[] = [
  {
    serverId: "life",
    serverName: "Home",
    channels: [
      {
        channelId: "continuity-family",
        channelName: "family",
        type: "text",
        lastMessageAt: "2026-08-07T08:32:05.000Z",
        lastUnreadSeq: 615,
        unreadCount: CONTINUITY_LIFE_MESSAGES.length,
        mentionCount: 0,
        hasDirectUnread: true,
        children: [],
      },
    ],
  },
]

const CONTINUITY_UNREAD_MESSAGES: Record<string, RenderMsg[]> = {
  "continuity-frontend-design": CONTINUITY_WORK_MESSAGES,
  "continuity-family": CONTINUITY_LIFE_MESSAGES,
}

const ONLINE_MACHINE: CommunityMachineSummary = {
  id: "machine-studio",
  hostname: "gus-macbook",
  displayName: "Gus’s MacBook Pro",
  platform: "darwin",
  arch: "arm64",
  osRelease: "15.6",
  daemonVersion: "0.0.160",
  lastSeenAt: "2026-08-06T04:20:00.000Z",
  status: "online",
  availableRuntimes: [
    { id: LANDING_MACHINE_RUNTIMES[0], status: "healthy", version: "2.1.220 (Claude Code)" },
    { id: LANDING_MACHINE_RUNTIMES[1], status: "healthy", version: "codex-cli 0.146.0" },
    { id: LANDING_MACHINE_RUNTIMES[2], status: "healthy", version: "2026.08.04-aaa8809" },
    { id: LANDING_MACHINE_RUNTIMES[3], status: "healthy", version: "1.17.20" },
    { id: LANDING_MACHINE_RUNTIMES[4], status: "healthy", version: "0.80.3" },
  ],
  createdAt: "2026-08-06T04:20:00.000Z",
  updatedAt: "2026-08-06T04:20:00.000Z",
}

const RUNTIME_OPTIONS = ONLINE_MACHINE.availableRuntimes.map((runtime) => ({
  id: runtime.id,
  unhealthy: runtime.status !== "healthy",
}))

const BOT_AVATAR_DRAFT: AvatarDraft = {
  kind: "procedural",
  image: serializeBeamSeed("alli"),
}

const PAIR_COMMAND =
  "npx --yes @alook/daemon@latest daemon start --machine-key cmk_demo"


function useTargetCursor(
  cameraRef: RefObject<HTMLDivElement | null>,
  targetId: string | null,
  stageScale: number,
) {
  const [cursor, setCursor] = useAtom(useCreateAtom({
    x: 0,
    y: 0,
    visible: false,
    targetId: null as string | null,
  }))

  useLayoutEffect(() => {
    const camera = cameraRef.current
    if (!camera || !targetId) {
      setCursor((current) =>
        current.visible || current.targetId
          ? { ...current, visible: false, targetId: null }
          : current,
      )
      return
    }

    setCursor((current) =>
      current.targetId === targetId
        ? current
        : { ...current, visible: false, targetId: null },
    )

    const sync = () => {
      const target = camera.querySelector<HTMLElement>(
        `[data-motion-target="${targetId}"], [data-testid="${targetId}"]`,
      )
      if (!target) {
        setCursor((current) =>
          current.visible || current.targetId
            ? { ...current, visible: false, targetId: null }
            : current,
        )
        return
      }
      const cameraRect = camera.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      const scale = cameraRect.width / camera.offsetWidth || stageScale || 1
      const anchorX = Number(target.dataset.motionAnchorX ?? "0.5")
      const anchorY = Number(target.dataset.motionAnchorY ?? "0.5")
      setCursor({
        x: (targetRect.left - cameraRect.left + targetRect.width * anchorX) / scale,
        y: (targetRect.top - cameraRect.top + targetRect.height * anchorY) / scale,
        visible: true,
        targetId,
      })
    }

    const firstFrame = window.requestAnimationFrame(() => {
      window.requestAnimationFrame(sync)
    })
    const observer = new ResizeObserver(sync)
    observer.observe(camera)
    camera.addEventListener("scroll", sync, true)
    return () => {
      window.cancelAnimationFrame(firstFrame)
      observer.disconnect()
      camera.removeEventListener("scroll", sync, true)
    }
  }, [cameraRef, setCursor, stageScale, targetId])

  return cursor
}

function useVisualFocus(scene: LandingScene, focus: string | null) {
  const [visualFocus, setVisualFocus] = useAtom(useCreateAtom<string | null>(null))

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setVisualFocus(focus))
    return () => window.cancelAnimationFrame(frame)
  }, [focus, scene, setVisualFocus])

  return visualFocus
}

function usePreviewDbLifetime(registry: CommunityDbRegistry, queryClient: QueryClient) {
  const disposeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (disposeTimer.current !== null) {
      clearTimeout(disposeTimer.current)
      disposeTimer.current = null
    }
    return () => {
      disposeTimer.current = setTimeout(() => {
        disposeTimer.current = null
        void registry.cleanup().finally(() => queryClient.clear())
      }, 0)
    }
  }, [registry, queryClient])
}

export function LandingShellMotion({
  scene,
  machineIntroDescription,
  overviewDetails = false,
  beat: controlledBeat,
  children,
  dms,
  activeDm,
  previewServers,
  previewChannels,
  userAvatar,
}: {
  scene: LandingScene
  machineIntroDescription?: string
  overviewDetails?: boolean
  beat?: number
  children?: ReactNode
  dms?: DM[]
  activeDm?: string
  previewServers?: NavigationServer[]
  previewChannels?: Category[]
  userAvatar?: string
}) {
  const [localBeat, setLocalBeat] = useAtom(useCreateAtom(0))
  const {
    targetRef: playbackRef,
    isPlaying,
    shouldReset,
  } = useLandingMotionPlayback<HTMLDivElement>()
  const stageRef = useRef<HTMLDivElement>(null)
  const cameraRef = useRef<HTMLDivElement>(null)
  const [stageScale, setStageScale] = useAtom(useCreateAtom(1))
  const reducedMotion = useReducedMotion()
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }),
  )
  const [registry] = useState(() => createCommunityDbRegistry(queryClient, null))
  usePreviewDbLifetime(registry, queryClient)
  const maxBeat = SCENE_MAX_BEAT[scene]
  const beat = controlledBeat ?? localBeat

  useEffect(() => {
    if (controlledBeat === undefined) {
      setLocalBeat(reducedMotion ? maxBeat : 0)
    }
  }, [controlledBeat, scene, maxBeat, reducedMotion, setLocalBeat])

  useEffect(() => {
    if (controlledBeat === undefined && !reducedMotion && shouldReset) {
      setLocalBeat(0)
    }
  }, [controlledBeat, reducedMotion, setLocalBeat, shouldReset])

  useEffect(() => {
    if (controlledBeat !== undefined || reducedMotion || !isPlaying) return
    const delay = beat >= maxBeat ? SCENE_FINAL_HOLD_MS : SCENE_BEAT_DURATION_MS
    const timer = window.setTimeout(() => {
      setLocalBeat((current) => (current >= maxBeat ? 0 : current + 1))
    }, delay)
    return () => window.clearTimeout(timer)
  }, [beat, controlledBeat, isPlaying, maxBeat, reducedMotion, setLocalBeat])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const sync = () => setStageScale(stage.clientWidth / 1120)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [setStageScale])

  const snapshot = sceneSnapshot(scene, beat)
  const visualFocus = useVisualFocus(scene, snapshot.focus)
  const visualSnapshot = { ...snapshot, focus: visualFocus }
  const cursor = useTargetCursor(cameraRef, visualFocus, stageScale)
  const cameraReady = Boolean(
    snapshot.focus &&
    visualFocus === snapshot.focus &&
    cursor.visible &&
    cursor.targetId === snapshot.focus,
  )
  const camera = galleryCameraTransform(
    snapshot.camera,
    cameraReady ? cursor : null,
  )

  return (
    <div ref={playbackRef} className={styles.root}>
      <div
        ref={stageRef}
        className={styles.stage}
        data-testid="landing-motion-stage"
        data-scene={scene}
        data-beat={snapshot.beat}
        aria-hidden
        inert
      >
        <div
          className={styles.canvas}
          style={{ "--stage-scale": stageScale } as CSSProperties}
        >
          <div
            ref={cameraRef}
            className={styles.camera}
            data-camera-scale={camera.scale}
            style={
              {
                "--camera-scale": camera.scale,
                "--camera-origin-x": `${camera.x}px`,
                "--camera-origin-y": `${camera.y}px`,
              } as CSSProperties
            }
          >
            <CommunityPreviewProfileOwner profiles={LANDING_PREVIEW_PROFILES}>
              <QueryClientProvider client={queryClient}>
                <CommunityDbProvider registry={registry}>
                <PrototypeShell
                  scene={scene}
                  userAvatar={userAvatar}
                  previewServers={previewServers}
                  previewChannels={previewChannels}
                  dms={dms}
                  activeDm={activeDm}
                  snapshot={visualSnapshot}
                  machineIntroDescription={machineIntroDescription}
                  overviewDetails={overviewDetails}
                >{children}</PrototypeShell>
                </CommunityDbProvider>
              </QueryClientProvider>
            </CommunityPreviewProfileOwner>
            <MousePointer2
              aria-hidden
              data-testid="landing-motion-cursor"
              className={styles.cursor}
              data-cursor-target={visualFocus ?? undefined}
              style={{ left: cursor.x, top: cursor.y, opacity: cameraReady ? 1 : 0 }}
              fill="var(--background)"
              strokeWidth={1.8}
            />
          </div>
        </div>
      </div>
    </div>
  )
}

export function LandingMobileChatMotion({ beat }: { beat: number }) {
  const snapshot = sceneSnapshot("server", beat)
  const stageRef = useRef<HTMLDivElement>(null)
  const [stageScale, setStageScale] = useAtom(useCreateAtom(1))
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }),
  )
  const [registry] = useState(() => createCommunityDbRegistry(queryClient, null))
  usePreviewDbLifetime(registry, queryClient)

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const sync = () => setStageScale(stage.clientWidth / 390)
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(stage)
    return () => observer.disconnect()
  }, [setStageScale])

  return (
    <div
      ref={stageRef}
      className={styles.mobileStage}
      data-testid={tid.landingMobileMotionStage}
      data-beat={snapshot.beat}
      aria-hidden
      inert
    >
      <div
        className={styles.mobileCanvas}
        style={{ "--mobile-stage-scale": stageScale } as CSSProperties}
      >
        <div className={styles.mobileTop}>
          <span>9:41</span>
          <span>Phone</span>
        </div>
        <CommunityPreviewProfileOwner profiles={LANDING_PREVIEW_PROFILES}>
          <QueryClientProvider client={queryClient}>
            <CommunityDbProvider registry={registry}>
            <div className={styles.mobileSurface}>
              <ChannelHeader
                channel="general"
                kind="text"
                rightPanel={null}
                onToggle={() => {}}
                mobileBack={() => {}}
                mobileBackDisplay="always"
                tools={{ threads: false, pinned: false, members: false }}
              />
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div className={`${styles.mobileMessages} flex-1 overflow-hidden px-2 py-2`}>
                  {MESSAGES.map((message, index) => (
                    <div
                      key={message.id}
                      data-visible={index < snapshot.visibleMessages}
                      className={styles.messageSlot}
                    >
                      <div
                        className={targetClass(snapshot, `message-${message.authorId}`)}
                      >
                        <Message m={message} onOpenThread={() => {}} />
                      </div>
                    </div>
                  ))}
                </div>
                <PrototypeComposer
                  snapshot={snapshot}
                  target="composer"
                  placeholder="Message /general"
                />
              </div>
            </div>
            </CommunityDbProvider>
          </QueryClientProvider>
        </CommunityPreviewProfileOwner>
      </div>
    </div>
  )
}

function PrototypeShell({
  scene,
  snapshot,
  machineIntroDescription,
  overviewDetails,
  children,
  dms,
  activeDm,
  previewServers,
  previewChannels,
  userAvatar,
}: {
  scene: LandingScene
  snapshot: SceneSnapshot
  machineIntroDescription?: string
  overviewDetails: boolean
  children?: ReactNode
  dms?: DM[]
  activeDm?: string
  previewServers?: NavigationServer[]
  previewChannels?: Category[]
  userAvatar?: string
}) {
  const continuityRoom = scene === "continuity" && snapshot.beat >= 7
    ? snapshot.room
    : null
  const serverView =
    scene === "server" ||
    scene === "spaces" ||
    scene === "identity" ||
    continuityRoom !== null
  const room = scene === "spaces" || scene === "identity" ? snapshot.room : continuityRoom
  const channelTreeScopeKey = landingChannelTreeScopeKey({
    scene,
    room,
    overviewDetails,
  })
  const servers = previewServers ?? (overviewDetails && scene === "server"
    ? OVERVIEW_SERVERS
    : scene === "continuity"
    ? SPACE_SERVERS.map((server) => ({ ...server, active: server.id === room }))
    : room
    ? SPACE_SERVERS.map((server) => ({ ...server, active: server.id === room }))
    : SERVERS)
  return (
    <Shell className={styles.productShell}>
      <PrototypeServerRail
        servers={servers}
        activeServerId={previewServers?.find(server => server.active)?.id ?? room ?? "gus"}
        serverView={serverView}
      />
      <div className="relative flex min-w-0 flex-1 flex-col pt-2">
        <AppSurface className={`${serverView ? "rounded-tl-xl" : "rounded-tl-none"} rounded-tr-none rounded-br-none rounded-bl-none border-l border-t border-border/40 shadow-none ring-0`}>
          <div className="flex min-h-0 flex-1">
            <div
              key={`sidebar-${scene}-${room ?? "default"}`}
              className={`flex w-60 shrink-0 flex-col bg-sidebar pb-14 ${styles.sceneEnter}`}
            >
              {serverView ? (
                <PrototypeChannelSidebar
                  room={room}
                  serverNameOverride={previewServers?.find(server => server.active)?.name}
                  treeScopeKey={channelTreeScopeKey}
                  channels={scene === "continuity" ? CONTINUITY_CHANNELS : SPACE_CHANNELS}
                  rootChannels={previewChannels ?? (overviewDetails && scene === "server" ? SPACE_CHANNELS.work : CHANNELS)}
                />
              ) : (
                <PrototypeDmSidebar scene={scene} snapshot={snapshot} dms={dms} activeDm={activeDm} />
              )}
            </div>
            <div
              key={`content-${scene}-${room ?? "default"}`}
              className={`flex min-w-0 flex-1 flex-col bg-background ${styles.sceneEnter}`}
            >
              {children ?? <PrototypeSceneContent scene={scene} snapshot={snapshot} machineIntroDescription={machineIntroDescription} overviewDetails={overviewDetails} />}
            </div>
          </div>
        </AppSurface>
        <div className="absolute bottom-0 left-0 z-10 -ml-14 w-74">
          <PrototypeUserBar scene={scene} snapshot={snapshot} userAvatar={userAvatar} />
        </div>
      </div>
    </Shell>
  )
}

function PrototypeSceneContent({ scene, snapshot, machineIntroDescription, overviewDetails }: {
  scene: LandingScene
  snapshot: SceneSnapshot
  machineIntroDescription?: string
  overviewDetails: boolean
}) {
  if (scene === "server") return <ServerScene snapshot={snapshot} showTypingPill={overviewDetails} />
  if (scene === "machine") return <MachineScene snapshot={snapshot} introDescription={machineIntroDescription} />
  if (scene === "provider") return <ProviderScene snapshot={snapshot} />
  if (scene === "spaces") return <SpacesScene snapshot={snapshot} />
  if (scene === "identity") return <IdentityScene snapshot={snapshot} />
  if (scene === "automation") return <AutomationScene snapshot={snapshot} />
  if (scene === "schedules") return <SchedulesScene snapshot={snapshot} />
  if (scene === "chat-apps") return <ChatAppsScene snapshot={snapshot} />
  return <ContinuityScene snapshot={snapshot} />
}

export function landingChannelTreeScopeKey({
  scene,
  room,
  overviewDetails,
}: {
  scene: LandingScene
  room: LandingRoom | null
  overviewDetails: boolean
}) {
  if (room) {
    return scene === "continuity"
      ? `landing:continuity:${room}`
      : `landing:space:${room}`
  }
  return overviewDetails && scene === "server"
    ? "landing:root:overview-work"
    : "landing:root:default"
}

function PrototypeUserBar({
  scene,
  snapshot,
  userAvatar,
}: {
  scene: LandingScene
  snapshot: SceneSnapshot
  userAvatar?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const continuityBeat = scene === "continuity" ? snapshot.beat : -1
  const workUnread = continuityBeat === 5 || continuityBeat === 6
  const lifeUnread = continuityBeat === 10 || continuityBeat === 11
  const hasUnread = workUnread || lifeUnread
  const inboxOpen = continuityBeat === 6 || continuityBeat === 11
  const inboxTarget = workUnread
    ? "continuity-inbox-row-work"
    : "continuity-inbox-row-life"
  const inboxChannelId = workUnread ? "continuity-frontend-design" : "continuity-family"
  const unreads = workUnread ? CONTINUITY_WORK_UNREAD : CONTINUITY_LIFE_UNREAD

  useLayoutEffect(() => {
    const root = rootRef.current
    const trigger = root?.querySelector<HTMLElement>(`[data-testid="${tid.inboxTrigger}"]`)
    trigger?.setAttribute("data-motion-target", "continuity-inbox")

    const row = root?.querySelector<HTMLElement>(`[data-testid="${tid.inboxUnreadChannel(inboxChannelId)}"]`)
    row?.setAttribute("data-motion-target", inboxTarget)

    return () => {
      trigger?.removeAttribute("data-motion-target")
      row?.removeAttribute("data-motion-target")
    }
  }, [inboxChannelId, inboxOpen, inboxTarget])

  return (
    <div ref={rootRef} className="relative">
      {inboxOpen && (
        <div className={styles.inboxSurface}>
          <InboxPopover
            surface="extension"
            unreads={unreads}
            unreadDms={[]}
            mentions={[]}
            marked={[]}
            viewerUserId="gus"
            hasProjectedUnreads={unreads.length > 0}
            hasProjectedMentions={false}
            renderUnreadMessages={({ channelId }) => (
              <div data-slot="inbox-card-messages" className="flex min-w-0 flex-col gap-1">
                {(CONTINUITY_UNREAD_MESSAGES[channelId] ?? []).map((message, index) => (
                  <InboxMessagePreview
                    key={message.id}
                    message={message}
                    first={index === 0}
                    viewerUserId="gus"
                  />
                ))}
              </div>
            )}
            onMarkChannelRead={async () => {}}
            onMarkAllRead={() => {}}
            onReplyChannel={async () => {}}
          />
        </div>
      )}
      <UserBar
        breakpoint="desktop"
        user={{ id: "gus", name: "Gus", avatar: userAvatar ?? LANDING_HUMAN_AVATARS.gus, runningBotCount: 1 }}
        onEditProfile={() => {}}
        inbox={scene === "continuity" || scene === "server" || scene === "machine" || scene === "automation" || scene === "schedules" || scene === "chat-apps" ? <span /> : undefined}
        hasUnread={hasUnread}
        inboxOpen={false}
        onInboxOpenChange={() => {}}
      />
    </div>
  )
}

function PrototypeServerRail({
  servers,
  activeServerId,
  serverView,
}: {
  servers: NavigationServer[]
  activeServerId: string
  serverView: boolean
}) {
  const railRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const rail = railRef.current
    const targets = ["life", "play"] as const
    for (const id of targets) {
      rail
        ?.querySelector<HTMLElement>(`[data-testid="${tid.serverIcon(id)}"]`)
        ?.setAttribute("data-motion-target", `server-${id}`)
    }
    return () => {
      for (const id of targets) {
        rail
          ?.querySelector<HTMLElement>(`[data-testid="${tid.serverIcon(id)}"]`)
          ?.removeAttribute("data-motion-target")
      }
    }
  }, [servers])

  return (
    <div ref={railRef} className="contents">
      <ServerRail
        servers={servers}
        folders={[]}
        activeServerId={activeServerId}
        view={serverView ? "server" : "dm"}
        bottomInset={60}
        onHome={() => {}}
        onServer={() => {}}
        onServerNavigate={() => {}}
      />
    </div>
  )
}

function PrototypeChannelSidebar({
  room,
  serverNameOverride,
  treeScopeKey,
  channels = SPACE_CHANNELS,
  rootChannels = CHANNELS,
}: {
  room: LandingRoom | null
  serverNameOverride?: string
  treeScopeKey: string
  channels?: Record<LandingRoom, Category[]>
  rootChannels?: Category[]
}) {
  const categories = room ? channels[room] : rootChannels
  const serverName = serverNameOverride ?? (room
    ? SPACE_SERVERS.find((server) => server.id === room)?.name ?? ""
    : "Gus")
  const activeChannel = categories.flatMap((category) => category.channels).find((channel) => channel.active)?.id ?? categories[0]?.channels[0]?.id ?? "general"
  const sidebarRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!room) return
    const sidebar = sidebarRef.current
    const serverNameElement = sidebar?.querySelector<HTMLElement>('[data-slot="community-sidebar-server-name"]')
    const channelElement = sidebar?.querySelector<HTMLElement>(
      `[data-testid="${tid.channelRow(activeChannel)}"]`,
    )
    serverNameElement?.setAttribute(
      "data-motion-target",
      `space-server-name-${room}`,
    )
    channelElement?.setAttribute("data-motion-target", `space-channel-${room}`)
    return () => {
      serverNameElement?.removeAttribute("data-motion-target")
      channelElement?.removeAttribute("data-motion-target")
    }
  }, [activeChannel, room, serverName])

  return (
    <div ref={sidebarRef} className="relative flex min-h-0 flex-1 flex-col">
      <ChannelSidebarTreeOwner
        key={treeScopeKey}
        scopeKey={treeScopeKey}
        categories={categories}
        serverName={serverName}
        activeChannel={activeChannel}
        setActiveChannel={() => {}}
        isAdmin={false}
        currentUserId="gus"
      />
      {(room || serverNameOverride) && (
        // eslint-disable-next-line alook/require-icon-button-tooltip -- decorative non-interactive landing motion mockup
        <Button
          variant="ghost"
          size="icon"
          data-motion-target="invite-life"
          className="absolute right-2 top-2 grid size-7 place-items-center rounded-md text-muted-foreground"
          aria-label="Invite to server"
        >
          <UserPlus className="size-4" />
        </Button>
      )}
    </div>
  )
}

function PrototypeDmSidebar({
  scene,
  snapshot,
  dms = DMS,
  activeDm,
}: {
  scene: LandingScene
  snapshot: SceneSnapshot
  dms?: DM[]
  activeDm?: string
}) {
  const sidebarRef = useRef<HTMLDivElement>(null)
  const dmOpen =
    (scene === "provider" && snapshot.beat >= 6) ||
    (scene === "continuity" && snapshot.beat < 5) ||
    ((scene === "automation" || scene === "chat-apps") && snapshot.beat < 4) ||
    (scene === "schedules" && snapshot.beat < 3)

  useLayoutEffect(() => {
    const row = sidebarRef.current?.querySelector<HTMLElement>(
      `[data-testid="${tid.dmRow("dm-alli")}"]`,
    )
    const botsRow = sidebarRef.current?.querySelector<HTMLElement>(
      'a[href="/c/me/bots"]',
    )
    const scheduleRow = sidebarRef.current?.querySelector<HTMLElement>(
      `[data-testid="${tid.scheduleShortcut}"]`,
    )
    row?.setAttribute("data-motion-target", "dm-alli")
    botsRow?.setAttribute("data-motion-target", "my-bots-shortcut")
    scheduleRow?.setAttribute("data-motion-target", "schedule-shortcut")
    return () => {
      row?.removeAttribute("data-motion-target")
      botsRow?.removeAttribute("data-motion-target")
      scheduleRow?.removeAttribute("data-motion-target")
    }
  }, [])

  return (
    <div ref={sidebarRef} className="flex min-h-0 flex-1 flex-col">
      <DmSidebar
        dms={dms}
        activeDm={activeDm ?? (dmOpen ? "dm-alli" : null)}
        onPickDm={() => {}}
        onShowFriends={() => {}}
        onShowMachines={() => {}}
        onShowBots={() => {}}
        onShowSchedule={() => {}}
        machinesActive={scene === "machine"}
        botsActive={
          (scene === "provider" && !dmOpen && !activeDm) ||
          ((scene === "automation" || scene === "chat-apps") && !dmOpen)
        }
        scheduleActive={scene === "schedules" && !dmOpen}
      />
    </div>
  )
}

function targetClass(snapshot: SceneSnapshot, id: string, className?: string) {
  return [
    styles.motionTarget,
    snapshot.focus === id ? styles.focus : snapshot.focus ? styles.recede : undefined,
    className,
  ]
    .filter(Boolean)
    .join(" ")
}

export function PrototypeSheet({
  children,
  label,
  open = true,
}: {
  children: ReactNode
  label: string
  open?: boolean
}) {
  return (
    <aside
      aria-label={label}
      aria-hidden={!open}
      data-slot="sheet-content"
      data-open={open}
      className={styles.sheetSurface}
    >
      {children}
    </aside>
  )
}

function ServerScene({
  snapshot,
  showTypingPill,
}: {
  snapshot: SceneSnapshot
  showTypingPill: boolean
}) {
  return (
    <>
      <ChannelHeader
        channel="general"
        kind="text"
        rightPanel={null}
        onToggle={() => {}}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="relative flex-1 overflow-hidden px-4 py-3">
          {MESSAGES.map((message, index) => (
            <div
              key={message.id}
              data-visible={index < snapshot.visibleMessages}
              className={`${styles.messageSlot} max-w-lg`}
            >
              <div
                data-motion-target={`message-${message.authorId}`}
                className={targetClass(snapshot, `message-${message.authorId}`)}
              >
                <Message m={message} onOpenThread={() => {}} />
              </div>
            </div>
          ))}
        </div>
        {showTypingPill ? <OverviewComposer snapshot={snapshot} /> : (
          <PrototypeComposer
            snapshot={snapshot}
            target="composer"
            placeholder="Message /general"
          />
        )}
      </div>
    </>
  )
}

function OverviewComposer({ snapshot }: { snapshot: SceneSnapshot }) {
  return (
    <ConversationFooterSlotProvider>
      <OverviewTypingAccessory />
      <ConversationFooterShell>
        <PrototypeComposer snapshot={snapshot} target="composer" placeholder="Message /general" />
      </ConversationFooterShell>
    </ConversationFooterSlotProvider>
  )
}

function OverviewTypingAccessory() {
  const target = useConversationFooterSlot()?.accessoryTarget
  return target ? createPortal(
    <ComposerAccessoryRail
      typingNames={[DMS[0].name]}
      scrollCount={0}
      scrollMode="scroll"
      onScroll={() => {}}
    />,
    target,
  ) : null
}

function SpacesScene({ snapshot }: { snapshot: SceneSnapshot }) {
  const room = snapshot.room
  const channel = SPACE_CHANNELS[room][0]?.channels[0]
  const messages = SPACE_MESSAGES[room]

  return (
    <>
      <ChannelHeader
        channel={channel?.name ?? "general"}
        kind={channel?.type ?? "text"}
        rightPanel={null}
        onToggle={() => {}}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 overflow-hidden px-4 py-3">
          {messages.map((message, index) => {
            const target = `space-message-${message.authorId}`
            return (
              <div
                key={message.id}
                data-visible={index < snapshot.visibleMessages}
                className={styles.messageSlot}
              >
                <div
                  data-motion-target={target}
                  className={targetClass(snapshot, target)}
                >
                  <Message m={message} onOpenThread={() => {}} />
                </div>
              </div>
            )
          })}
        </div>
        <PrototypeComposer
          snapshot={snapshot}
          target="spaces-composer"
          placeholder={`Message /${channel?.name ?? "general"}`}
        />
      </div>
      <PrototypeInviteSurface snapshot={snapshot} />
    </>
  )
}

function IdentityScene({ snapshot }: { snapshot: SceneSnapshot }) {
  const room = snapshot.room
  const channel = SPACE_CHANNELS[room][0]?.channels[0]

  return (
    <>
      <ChannelHeader
        channel={channel?.name ?? "general"}
        kind={channel?.type ?? "text"}
        rightPanel={null}
        onToggle={() => {}}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 overflow-hidden px-4 py-3">
          {IDENTITY_MESSAGES[room].map((message, index) => (
            <div
              key={message.id}
              data-visible={index < snapshot.visibleMessages}
              className={styles.messageSlot}
            >
              <div
                data-motion-target="identity-message-maya"
                className={targetClass(snapshot, "identity-message-maya")}
              >
                <Message m={message} onOpenThread={() => {}} />
              </div>
            </div>
          ))}
        </div>
        <PrototypeComposer
          snapshot={snapshot}
          target="identity-composer"
          placeholder={`Message /${channel?.name ?? "general"}`}
        />
      </div>
    </>
  )
}

const NOOP = () => {}

function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString()
}

const TRIGGER_SCENE_BOTS = [
  { id: "alli", name: "Alli", image: "avatar:beam:alli", runtime: "claude", modelName: "claude-sonnet-4-6" },
  { id: "maya", name: "Maya", image: "avatar:beam:maya", runtime: "codex-app", modelName: "gpt-5.4" },
] as const

function makeTriggerSummary(
  overrides: Pick<BotWebhookSummary, "id" | "name" | "provider" | "category"> & Partial<BotWebhookSummary>,
): BotWebhookSummary {
  const updatedAt = overrides.lastTriggeredAt ?? isoMinutesAgo(5)
  return {
    botId: "alli",
    transport: "cloud_webhook",
    connectionStatus: "connected",
    hasSigningSecret: true,
    hasOutboundCredentials: overrides.category === "im",
    accessPolicy: "allowlist",
    allowedSenders: [],
    requireMentionInGroups: true,
    pairingCode: null,
    pairingExpiresAt: null,
    botUsername: null,
    botAccountLabel: null,
    region: null,
    feishuAppId: null,
    machineName: "Gus’s MacBook",
    machineOnline: true,
    daemonLastError: null,
    eventFilter: null,
    payloadFilter: null,
    coalesce: null,
    instruction: "",
    enabled: true,
    lastTriggeredAt: updatedAt,
    createdAt: isoMinutesAgo(60 * 24),
    updatedAt,
    lastDelivery: null,
    ...overrides,
  }
}

function makeDelivery(
  overrides: Pick<BotWebhookDelivery, "id" | "webhookId" | "direction" | "eventType" | "summary" | "externalDeliveryId"> & Partial<BotWebhookDelivery>,
): BotWebhookDelivery {
  const ts = overrides.createdAt ?? isoMinutesAgo(4)
  return {
    senderId: null,
    senderLabel: null,
    chatLabel: null,
    status: "dispatched",
    lastError: null,
    createdAt: ts,
    dispatchedAt: ts,
    ...overrides,
  }
}

function buildTriggerSceneFixtures() {
  const imTriggers: BotWebhookSummary[] = [
    makeTriggerSummary({ id: "im-demo-tg", name: "Telegram", provider: "telegram", category: "im", allowedSenders: ["123456"], botUsername: "alli_alook_bot", lastTriggeredAt: isoMinutesAgo(3) }),
    makeTriggerSummary({ id: "im-demo-slack", name: "Slack", provider: "slack", category: "im", allowedSenders: ["U01GUS"], lastTriggeredAt: isoMinutesAgo(18) }),
    makeTriggerSummary({ id: "im-demo-wx", name: "WeChat", provider: "wechat", category: "im", transport: "daemon_poll", hasSigningSecret: false, hasOutboundCredentials: false, accessPolicy: "anyone", requireMentionInGroups: false, botAccountLabel: "gus@im.bot", lastTriggeredAt: isoMinutesAgo(42) }),
  ]
  const webhookTriggers: BotWebhookSummary[] = [
    makeTriggerSummary({ id: "wh-demo-ci", name: "alook CI", provider: "github", category: "webhook", eventFilter: ["workflow_run.completed", "pull_request.opened"], instruction: "Inspect failing CI logs and summarize what broke.", lastTriggeredAt: isoMinutesAgo(5) }),
    makeTriggerSummary({ id: "wh-demo-linear", name: "Triage inbox", provider: "linear", category: "webhook", eventFilter: ["Issue.create"], instruction: "Draft a repro checklist and tag the right owner.", lastTriggeredAt: isoMinutesAgo(26) }),
    makeTriggerSummary({ id: "wh-demo-sentry", name: "Production alerts", provider: "sentry", category: "webhook", eventFilter: ["event_alert.triggered"], instruction: "Check stack trace and link the suspect commit.", lastTriggeredAt: isoMinutesAgo(64) }),
  ]
  const deliveriesById: Record<string, BotWebhookDelivery[]> = {
    "wh-demo-ci": [
      makeDelivery({ id: "whd-demo-ci-1", webhookId: "wh-demo-ci", direction: "inbound", eventType: "workflow_run.completed", summary: "alookai/alook: CI failed on #2309 — Alli pushed fix", externalDeliveryId: "gh-1", createdAt: isoMinutesAgo(5) }),
    ],
    "im-demo-tg": [
      makeDelivery({ id: "whd-demo-tg-in", webhookId: "im-demo-tg", direction: "inbound", senderId: "123456", senderLabel: "Gus", chatLabel: "DM", eventType: "im.message", summary: "Did the mobile pricing layout pass QA before my call?", externalDeliveryId: "tg-10", createdAt: isoMinutesAgo(4) }),
      makeDelivery({ id: "whd-demo-tg-out", webhookId: "im-demo-tg", direction: "outbound", chatLabel: "DM", eventType: "im.reply", summary: "All green — pulled the latest screenshots from #design-review.", externalDeliveryId: "tg-11", createdAt: isoMinutesAgo(3) }),
    ],
  }
  return { imTriggers, webhookTriggers, deliveriesById }
}

const SCHEDULE_ACTORS: readonly ScheduleActor[] = [
  { id: "alli", name: "Alli", kind: "bot", avatarUrl: "avatar:beam:alli" },
  { id: "maya", name: "Maya", kind: "bot", avatarUrl: "avatar:beam:maya" },
]

function localSlotIso(day: Date, hours: number, minutes: number): string {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes, 0, 0).toISOString()
}

function buildLandingScheduleFixtures(): { anchorDate: Date; occurrences: ScheduleOccurrenceItem[] } {
  const today = startOfLocalDay(new Date())
  const tomorrow = addLocalDays(today, 1)
  const slot = (
    id: string,
    day: Date,
    h: number,
    m: number,
    creator: ScheduleActor,
    title: string,
    description: string,
    channelLabel: string,
    recurrence: { label: string; ruleText: string },
    completed?: { ackMin: number; ackResult: string },
  ): ScheduleOccurrenceItem => {
    const startAt = localSlotIso(day, h, m)
    const runStatus = completed ? "completed" : "pending"
    return {
      occurrenceKey: id,
      eventId: id,
      startAt,
      endAt: localSlotIso(day, h, m + 45),
      runStatus,
      ...(completed ? { ackedAt: localSlotIso(day, h, m + completed.ackMin), ackResult: completed.ackResult } : {}),
      event: {
        id,
        title,
        description,
        creator,
        startAt,
        durationMinutes: 45,
        timeZone: "UTC",
        recurrence: { recurring: true, ...recurrence },
        sourceMessage: { messageId: `${id}-src`, accessible: true, status: "active", channelLabel },
        lastExecution: { status: runStatus },
      },
    }
  }
  return {
    anchorDate: today,
    occurrences: [
      slot("sched-overnight-pr", today, 7, 30, SCHEDULE_ACTORS[0], "Overnight PR & mobile QA summary", "Audit merged pull requests and summarize visual regressions before standup.", "#release-room", { label: "Weekdays", ruleText: "Mon–Fri" }, { ackMin: 4, ackResult: "Reviewed 4 merged PRs, checked 390px mobile layout, and posted the morning summary in #release-room." }),
      slot("sched-customer-digest", today, 9, 0, SCHEDULE_ACTORS[1], "Daily customer feedback digest", "Summarize incoming support threads and highlight top user requests.", "#customer-notes", { label: "Daily", ruleText: "Every day" }, { ackMin: 2, ackResult: "Grouped 12 new customer notes into 3 themes and flagged 1 onboarding question for Shelly." }),
      slot("sched-release-check", tomorrow, 10, 0, SCHEDULE_ACTORS[0], "Weekly release readiness check", "Verify open blockers, changelog highlights, and desktop installer builds.", "#general", { label: "Weekly", ruleText: "Every week" }),
    ],
  }
}

function makeTriggerRequestPayload(category: "webhook" | "im", approved: boolean): BotTriggerRequestPayload {
  const isWebhook = category === "webhook"
  const provider = isWebhook ? "github" : "telegram"
  const targetName = isWebhook ? "alook CI" : "Telegram"
  return {
    requestId: isWebhook ? "landing-req-github" : "landing-req-telegram",
    status: approved ? "approved" : "pending",
    requesterId: "alli",
    ownerUserId: "gus",
    createdAt: "2026-12-18T02:10:00.000Z",
    resolvedAt: approved ? "2026-12-18T02:10:12.000Z" : null,
    action: "create",
    provider,
    category,
    transport: "cloud_webhook",
    targetTriggerId: null,
    targetName,
    reason: isWebhook ? "Watch GitHub PRs and Sentry alerts for this repo." : "Connect Telegram so you can message Alli on the go.",
    create: isWebhook
      ? { name: targetName, eventFilter: ["workflow_run.completed", "pull_request.opened"], instruction: "Inspect failing CI logs and summarize what broke." }
      : { name: targetName, instruction: "", accessPolicy: "allowlist", requireMentionInGroups: true },
    result: approved
      ? { triggerId: isWebhook ? "wh-demo-ci" : "im-demo-tg", name: targetName, provider, category, transport: "cloud_webhook", connectionStatus: "connected" }
      : null,
  }
}

function buildAgentSetupDmMessages(kind: "automation" | "schedules" | "chat-apps", approved: boolean): RenderMsg[] {
  const chatMsg = (id: string, author: "gus" | "alli", content: string, seq: number): RenderMsg => ({
    id,
    type: "chat",
    authorId: author,
    authorName: author === "gus" ? "Gus" : "Alli",
    authorAvatar: author === "gus" ? LANDING_HUMAN_AVATARS.gus : "avatar:beam:alli",
    content,
    createdAt: `2026-12-18T02:10:${String(seq % 60).padStart(2, "0")}.000Z`,
    seq,
    grouped: false,
  })
  if (kind === "schedules") {
    return [
      chatMsg("sched-dm-gus", "gus", "Check merged PRs and mobile layout every weekday at 7:30 AM.", 701),
      chatMsg("sched-dm-alli", "alli", "Done — added to your Schedule for weekdays at 7:30 AM.", 702),
    ]
  }
  const isWebhook = kind === "automation"
  const triggerCardMsg: RenderMsg = {
    id: `${kind}-dm-card`,
    type: "chat",
    authorId: "alli",
    authorName: "Alli",
    authorAvatar: "avatar:beam:alli",
    content: "",
    botTrigger: makeTriggerRequestPayload(isWebhook ? "webhook" : "im", approved),
    createdAt: "2026-12-18T02:10:06.000Z",
    seq: 802,
    grouped: false,
  }
  return [
    chatMsg(`${kind}-dm-gus`, "gus", isWebhook ? "Watch GitHub PRs and Sentry alerts for this repo." : "Connect my Telegram and Slack so I can message you on the go.", 801),
    triggerCardMsg,
    chatMsg(`${kind}-dm-alli`, "alli", isWebhook ? "All set — GitHub and Sentry triggers are live." : "Connected — you can message me from Telegram and Slack now.", 803),
  ]
}

function AgentSetupDmView({ snapshot, messages }: { snapshot: SceneSnapshot; messages: readonly RenderMsg[] }) {
  return (
    <>
      <DmHeader dm={DMS[0]} titleAs="div" />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 overflow-hidden px-4 py-3">
          {messages.map((message, index) => (
            <div key={message.id} data-visible={index < snapshot.visibleMessages} className={styles.messageSlot}>
              <Message m={message} viewerUserId="gus" onOpenThread={NOOP} />
            </div>
          ))}
        </div>
        <PrototypeComposer snapshot={snapshot} target="agent-setup-composer" placeholder="Message @Alli" />
      </div>
    </>
  )
}

function BotTriggersScene({
  snapshot,
  sceneKind,
  category,
  expandedId,
}: {
  snapshot: SceneSnapshot
  sceneKind: "automation" | "chat-apps"
  category: "webhook" | "im"
  expandedId: string
}) {
  const fixtures = useMemo(() => buildTriggerSceneFixtures(), [])
  const verifyAct = snapshot.beat >= 4
  const approved = snapshot.beat >= 2
  const dmMessages = useMemo(() => buildAgentSetupDmMessages(sceneKind, approved), [sceneKind, approved])

  return (
    <>
      <div className={`${styles.stateStack} min-h-0 flex-1`}>
        <div
          data-visible={!verifyAct}
          className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
        >
          <AgentSetupDmView snapshot={snapshot} messages={dmMessages} />
        </div>
        <div
          data-visible={verifyAct}
          className={`${styles.stateLayer} flex min-w-0 flex-col gap-6 overflow-hidden p-6`}
        >
          <header className="flex items-center justify-between gap-4">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="font-heading text-xl font-medium leading-tight tracking-tight text-foreground">
                My Bots
              </div>
              <BotActiveSummary
                onViewPlan={NOOP}
                summary={{ isFounder: true, plan: { id: "founder", displayName: "Founder" }, limit: 10, ownedCount: 2, activeCount: 2 }}
                isFounder
              />
            </div>
          </header>
          <Tabs value="manage" className="gap-5">
            <TabsList aria-label="My Bots sections" className="h-auto w-fit shrink-0 scrollbar-none">
              <TabsTrigger value="manage" className="min-h-9 px-4">
                <Bot aria-hidden="true" className="size-4" />
                Manage
              </TabsTrigger>
              <TabsTrigger value="usage" className="min-h-9 px-4">
                <BarChart3 aria-hidden="true" className="size-4" />
                Usage
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Monitor className="size-3.5" aria-hidden="true" />
              <span>Gus’s MacBook</span>
              <span className="inline-block size-1.5 rounded-full bg-status-online" aria-hidden="true" />
            </div>
            {TRIGGER_SCENE_BOTS.map((bot) => (
              <BotCardView key={bot.id} bot={bot} online statusKnown statusLabel="Online" />
            ))}
          </div>
        </div>
      </div>

      <PrototypeSheet label="Triggers" open={verifyAct}>
        <SheetHeader>
          <div className="font-heading text-lg leading-tight font-semibold tracking-tight">
            Triggers
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
            <AgentAvatar name="Alli" avatarUrl="avatar:beam:alli" seed="alli" size={24} />
            <span className="min-w-0 truncate">Alli</span>
          </div>
        </SheetHeader>
        <SheetBody className="flex flex-col gap-5">
          <div className="flex flex-col gap-5">
            <BotTriggersListPanel
              botName="Alli"
              activeTab={category}
              onTabChange={NOOP}
              imTriggers={fixtures.imTriggers}
              webhookTriggers={fixtures.webhookTriggers}
              expandedDeliveriesId={expandedId}
              onOpenCreate={NOOP}
              renderHistory={(webhook) => (
                <BotTriggerHistoryList
                  webhook={webhook}
                  deliveries={fixtures.deliveriesById[webhook.id] ?? []}
                />
              )}
            />
          </div>
        </SheetBody>
      </PrototypeSheet>
    </>
  )
}

function AutomationScene({ snapshot }: { snapshot: SceneSnapshot }) {
  return <BotTriggersScene snapshot={snapshot} sceneKind="automation" category="webhook" expandedId="wh-demo-ci" />
}

function ChatAppsScene({ snapshot }: { snapshot: SceneSnapshot }) {
  return <BotTriggersScene snapshot={snapshot} sceneKind="chat-apps" category="im" expandedId="im-demo-tg" />
}

function SchedulesScene({ snapshot }: { snapshot: SceneSnapshot }) {
  const fixtures = useMemo(() => buildLandingScheduleFixtures(), [])
  const dmMessages = useMemo(() => buildAgentSetupDmMessages("schedules", false), [])
  const verifyAct = snapshot.beat >= 3

  const headingParts = useMemo(
    () => formatMonthHeadingParts([fixtures.anchorDate, addLocalDays(fixtures.anchorDate, 6)], fixtures.anchorDate),
    [fixtures.anchorDate],
  )
  return (
    <div className={`${styles.stateStack} min-h-0 flex-1`}>
      <div
        data-visible={!verifyAct}
        className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
      >
        <AgentSetupDmView snapshot={snapshot} messages={dmMessages} />
      </div>
      <div
        data-visible={verifyAct}
        className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
      >
        <section
          data-alook="schedule-workspace"
          data-testid={tid.schedulePage}
          className="@container flex min-h-0 flex-1 flex-col bg-background"
        >
          <header className="relative shrink-0 border-b border-border/55 bg-background px-6 py-3">
            <div className="flex items-center justify-between gap-4">
              <div className="flex flex-col items-start gap-0.5">
                <div className="inline-flex items-center gap-1.5">
                  <span className="truncate text-xl leading-tight font-semibold tracking-tight text-foreground">
                    <span>{headingParts.month}</span>{" "}
                    <span className="ml-1.5 font-normal text-muted-foreground tabular-nums">
                      {headingParts.year}
                    </span>
                  </span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-xs leading-none tabular-nums text-muted-foreground">
                  <span>{headingParts.rangeShort}</span>
                  <span aria-hidden="true" className="text-border">·</span>
                  <span>{fixtures.occurrences.length} tasks</span>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="inline-flex h-8 items-center rounded-lg border border-border/70 bg-background px-3 text-xs font-medium text-foreground shadow-xs">
                  Today
                </span>
                <div className="inline-flex items-center rounded-lg border border-border/60 bg-muted/45 p-0.5 text-xs font-medium">
                  <span className="rounded-md bg-background px-2.5 py-1 text-foreground shadow-xs">Agenda</span>
                  <span className="px-2.5 py-1 text-muted-foreground">Week</span>
                </div>
              </div>
            </div>
          </header>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <ScheduleAgendaView
              occurrences={fixtures.occurrences}
              selectedOccurrenceKey={null}
              onSelectOccurrence={NOOP}
            />
          </div>
        </section>
      </div>
    </div>
  )
}

function ContinuityScene({ snapshot }: { snapshot: SceneSnapshot }) {
  if (snapshot.beat < 7) {
    return (
      <>
        <DmHeader dm={DMS[0]} titleAs="div" />
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="flex-1 overflow-hidden px-4 py-3">
            {CONTINUITY_DM_MESSAGES.map((message, index) => (
              <div
                key={message.id}
                data-visible={index < snapshot.visibleMessages}
                className={styles.messageSlot}
              >
                <div
                  data-motion-target={message.id}
                  className={targetClass(snapshot, message.id)}
                >
                  <Message m={message} onOpenThread={() => {}} />
                </div>
              </div>
            ))}
          </div>
          <PrototypeComposer
            snapshot={snapshot}
            target="continuity-dm-composer"
            placeholder="Message @Alli"
          />
        </div>
      </>
    )
  }

  const room = snapshot.room
  const channel = CONTINUITY_CHANNELS[room][0]?.channels[0]
  const messages = room === "life"
    ? CONTINUITY_LIFE_MESSAGES
    : CONTINUITY_WORK_MESSAGES

  return (
    <>
      <ChannelHeader
        channel={channel?.name ?? "general"}
        kind={channel?.type ?? "text"}
        rightPanel={null}
        onToggle={() => {}}
      />
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex-1 overflow-hidden px-4 py-3">
          {messages.map((message, index) => (
            <div
              key={message.id}
              data-visible={index < snapshot.visibleMessages}
              className={styles.messageSlot}
            >
              <div
                data-motion-target={message.id}
                className={targetClass(snapshot, message.id)}
              >
                <Message m={message} onOpenThread={() => {}} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </>
  )
}

export function PrototypeInviteSurface({ snapshot, serverName = "Home", inviteLink = "alook.ai/c/invite/home", children }: { snapshot: SceneSnapshot; serverName?: string; inviteLink?: string; children?: ReactNode }) {
  return (
    <aside
      aria-label={`Invite friends to ${serverName}`}
      data-slot="dialog-content"
      aria-hidden={!snapshot.inviteOpen}
      data-open={snapshot.inviteOpen}
      className={styles.inviteSurface}
    >
      <header className="border-b border-border/50 px-4 py-3">
        <div className="truncate font-heading text-sm font-semibold leading-snug tracking-tight">
          Invite friends to {serverName}
        </div>
      </header>
      <div className="px-4 pt-3">
        <label className="relative block">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input readOnly placeholder="Search for friends" className="pl-9" />
        </label>
      </div>
      <div className="px-2 py-2">
        {children ?? <div className="flex items-center gap-3 rounded-md px-2 py-2">
          <Avatar label="Maya" seed="maya" size={32} presence="online" ringColor="var(--popover)" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium">Maya</div>
            <div className="truncate text-xs text-muted-foreground">Free for dinner</div>
          </div>
          <Button
            size="sm"
            variant={snapshot.inviteSent ? "secondary" : "default"}
            data-motion-target="invite-maya"
            className={targetClass(snapshot, "invite-maya")}
          >
            {snapshot.inviteSent ? (
              <>
                <Check className="size-3.5" />
                Invited
              </>
            ) : (
              "Invite"
            )}
          </Button>
        </div>}
      </div>
      <footer className="border-t border-border/50 px-4 py-3">
        <div className="text-xs font-medium text-muted-foreground">
          Or, send a server invite link to a friend
        </div>
        <div className="mt-2 flex items-center gap-2">
          <Input readOnly value={inviteLink} className="font-mono text-xs" />
          <Button size="sm" data-invite-copy>Copy</Button>
        </div>
      </footer>
    </aside>
  )
}

export function PrototypeComposer({
  snapshot,
  target,
  placeholder,
}: {
  snapshot: SceneSnapshot
  target: string
  placeholder: string
}) {
  return (
    <div className={targetClass(snapshot, target)}>
      <ComposerPreview hasText={Boolean(snapshot.composerText)}>
        <div
          data-motion-target={target}
          data-motion-anchor-x="0.24"
          className="relative grid min-h-6 text-base chat-input-line-height"
        >
          <span
            data-visible={!snapshot.composerText}
            className={`${styles.composerLayer} text-muted-foreground`}
          >
            {placeholder}
          </span>
          <span
            data-visible={Boolean(snapshot.composerText)}
            className={styles.composerLayer}
          >
            {snapshot.composerText && (
              <span
                className={styles.typingText}
                style={{ "--typing-steps": snapshot.composerText.length } as CSSProperties}
              >
                {snapshot.composerText}
                {/* eslint-disable-next-line alook/no-custom-divider -- animated typing caret in landing mockup */}
                <span data-composer-caret className="ml-0.5 inline-block h-5 w-px bg-foreground align-middle" />
              </span>
            )}
            {!snapshot.composerText && (
              // eslint-disable-next-line alook/no-custom-divider -- animated typing caret in landing mockup
              <span data-composer-caret className="ml-0.5 inline-block h-5 w-px bg-foreground align-middle" />
            )}
          </span>
        </div>
      </ComposerPreview>
    </div>
  )
}

function MachineScene({
  snapshot,
  introDescription,
}: {
  snapshot: SceneSnapshot
  introDescription?: string
}) {
  const online = snapshot.machineState === "online"
  const pairOpen = snapshot.pairSheet !== "closed"
  const pairConnected = snapshot.pairSheet === "connected"
  const step2Target = pairConnected ? "pair-connected" : "pair-step-2"
  return (
    <>
      <div className={`${styles.stateStack} min-h-0 flex-1`}>
        <div
          data-visible={!online}
          className={`${styles.stateLayer} flex min-w-0 flex-col`}
        >
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-12 text-center">
            <div className="w-full max-w-70 overflow-hidden rounded-xl">
              <div className="aspect-200/130 w-full">
                <ConnectTile idPrefix="landing-motion-connect" />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <div className="font-heading text-lg font-medium leading-snug tracking-tight text-foreground">
                No machines yet
              </div>
              <p className="max-w-md text-sm text-muted-foreground">
                {introDescription ?? (
                  <>
                    Connect a machine and your bots run on it always-on — reach them from
                    your phone or anywhere, wherever you sign in.
                  </>
                )}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button
                data-onboarding-target="connect-machine"
                data-motion-target="connect"
                className={targetClass(snapshot, "connect")}
              >
                Connect a machine
              </Button>
              <Button variant="ghost">Guide me</Button>
            </div>
          </div>
        </div>

        <div
          data-visible={online}
          className={`${styles.stateLayer} flex min-w-0 flex-col gap-6 overflow-hidden p-6`}
        >
          <header className="flex items-center justify-between">
            <div>
              <div className="font-heading text-xl font-medium leading-tight tracking-tight text-foreground">
                Machines
              </div>
              <p className="text-sm text-muted-foreground">
                Your computers running the alook daemon.
              </p>
            </div>
            <Button>Connect a machine</Button>
          </header>

          <div
            data-motion-target="machine"
            className={targetClass(snapshot, "machine")}
          >
            <MachineCard machine={ONLINE_MACHINE} onDelete={() => {}} onReconnect={() => {}} />
          </div>
        </div>
      </div>

      <PrototypeSheet label="Connect a machine" open={pairOpen}>
        <SheetHeader>
          <div className="font-heading text-lg leading-tight font-semibold tracking-tight">
            Connect a machine
          </div>
        </SheetHeader>
          <SheetBody className="flex flex-col gap-6">
            <PairMachineSteps
              command={PAIR_COMMAND}
              generating={false}
              onCopy={() => {}}
              connectedHostname={pairConnected ? ONLINE_MACHINE.displayName : null}
              step1MotionTarget="pair-step-1"
              step2MotionTarget={step2Target}
              step1ClassName={targetClass(snapshot, "pair-step-1")}
              step2ClassName={targetClass(snapshot, step2Target)}
              headingAs="div"
            />
          </SheetBody>
          <SheetFooter>
            <Button variant="secondary">Done</Button>
          </SheetFooter>
      </PrototypeSheet>
    </>
  )
}

function ProviderScene({ snapshot }: { snapshot: SceneSnapshot }) {
  const sheetBodyRef = useRef<HTMLDivElement>(null)
  const dmOpen = snapshot.beat >= 6
  const sheetOpen = snapshot.beat >= 3 && snapshot.beat < 5
  const botMenuOpen = snapshot.beat === 2

  useEffect(() => {
    const body = sheetBodyRef.current
    if (!body) return
    if (snapshot.beat === 0) {
      body.scrollTo({ top: 0 })
      return
    }
    if (snapshot.beat !== 3) return
    const targetId = "runtime-codex"
    const frame = window.requestAnimationFrame(() => {
      const target = body.querySelector<HTMLElement>(
        `[data-motion-target="${targetId}"]`,
      )
      if (!target) return
      const bodyRect = body.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      const scale = body.offsetHeight > 0 && bodyRect.height > 0 ? bodyRect.height / body.offsetHeight : 1
      body.scrollTo({
        top:
          body.scrollTop +
          (targetRect.top - bodyRect.top) / scale -
          (body.clientHeight - targetRect.height / scale) / 2,
        behavior: "smooth",
      })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [snapshot.beat])

  return (
    <>
      <div className={`${styles.stateStack} min-h-0 flex-1`}>
        <div
          data-visible={!dmOpen}
          className={`${styles.stateLayer} flex min-w-0 flex-col gap-6 overflow-hidden p-6`}
        >
          <header>
            <div className="font-heading text-xl font-medium leading-tight tracking-tight text-foreground">
              My Bots
            </div>
          </header>
          <div className="max-w-lg">
            <BotCard
              runtime={snapshot.runtime}
              model={snapshot.model}
              status="Online"
              snapshot={snapshot}
              menuOpen={botMenuOpen}
            />
          </div>
        </div>
        <div
          data-visible={dmOpen}
          className={`${styles.stateLayer} flex min-w-0 flex-col overflow-hidden`}
        >
          <DmHeader dm={DMS[0]} titleAs="div" />
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex-1 overflow-hidden px-4 py-3">
              {DM_MESSAGES.map((message, index) => (
                <div
                  key={message.id}
                  data-visible={index < snapshot.visibleMessages}
                  className={styles.messageSlot}
                >
                  <div
                    data-motion-target={`dm-message-${message.authorId}`}
                    className={targetClass(snapshot, `dm-message-${message.authorId}`)}
                  >
                    <Message m={message} onOpenThread={() => {}} />
                  </div>
                </div>
              ))}
            </div>
            <PrototypeComposer
              snapshot={snapshot}
              target="dm-composer"
              placeholder="Message @Alli"
            />
          </div>
        </div>
      </div>

      <PrototypeSheet label="Edit Alli" open={sheetOpen}>
        <SheetHeader>
          <div className="font-heading text-lg leading-tight font-semibold tracking-tight">Edit Alli</div>
        </SheetHeader>
        <SheetBody ref={sheetBodyRef} className="flex flex-col gap-6">
          <BotFormFields
            avatarDraft={BOT_AVATAR_DRAFT}
            onAvatarChange={() => {}}
            name="Alli"
            setName={() => {}}
            onShuffle={() => {}}
            description=""
            setDescription={() => {}}
          />
          <div>
            <BotRuntimeFields
              options={RUNTIME_OPTIONS}
              runtime={snapshot.runtime}
              model={snapshot.model}
              onRuntimeChange={() => {}}
              onModelChange={() => {}}
              radioName="landing-motion-runtime"
              motionTargetPrefix="runtime"
              modelMotionTarget="model"
              runtimeOptionClassName={(runtime) =>
                targetClass(snapshot, `runtime-${runtime}`)
              }
              modelClassName={targetClass(snapshot, "model")}
            />
          </div>
        </SheetBody>
        <SheetFooter>
          <Button variant="outline">Cancel</Button>
          <Button
            data-motion-target="save-provider"
            className={targetClass(snapshot, "save-provider")}
          >
            Save
          </Button>
        </SheetFooter>
      </PrototypeSheet>
    </>
  )
}

export function BotCard({
  runtime,
  name = "Alli",
  model,
  status,
  snapshot,
  menuOpen = false,
}: {
  runtime: string
  name?: string
  model: string | null
  status: string
  snapshot?: SceneSnapshot
  menuOpen?: boolean
}) {
  const actionButtonClass =
    "grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
  const menuItemClass =
    "flex items-center gap-2 rounded-md px-2 py-2 text-sm text-popover-foreground"
  return (
    <div className="relative">
      <BotCardView
        bot={{ id: name.toLowerCase(), name, image: null, runtime, modelName: model }}
        online={status !== "Offline"}
        statusKnown={status !== "Status unknown"}
        statusLabel={status}
        actions={(
          // eslint-disable-next-line alook/require-icon-button-tooltip -- decorative non-interactive landing motion mockup
          <Button
            variant="ghost"
            size="icon"
            aria-label="Bot actions"
            data-motion-target={snapshot ? "bot-actions" : undefined}
            className={
              snapshot
                ? targetClass(snapshot, "bot-actions", actionButtonClass)
                : actionButtonClass
            }
          >
            <MoreVertical className="size-4" />
          </Button>
        )}
      />
      {snapshot && (
        <div data-visible={menuOpen} className={styles.botMenu}>
          <div className={menuItemClass}>
            <span className="size-4" aria-hidden /> Chat
          </div>
          <div className={menuItemClass}>
            <Activity className="size-4" /> View activity
          </div>
          <div
            data-motion-target="bot-edit"
            className={targetClass(snapshot, "bot-edit", menuItemClass)}
          >
            <span className="size-4" aria-hidden /> Edit
          </div>
          <div className={menuItemClass}>
            <RotateCcw className="size-4" /> Reset
          </div>
          <div className={`${menuItemClass} text-destructive`}>
            <span className="size-4" aria-hidden /> Delete
          </div>
        </div>
      )}
    </div>
  )
}
