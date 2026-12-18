import { tid } from "@/lib/community/testids"
import { LANDING_DEMO_REQUESTS } from "./landing-demo-copy"

export type LandingScene = "server" | "machine" | "provider" | "spaces" | "identity" | "continuity" | "automation" | "schedules" | "chat-apps"

export type LandingRoom = "work" | "life" | "play"

export const LANDING_MACHINE_RUNTIMES = [
  "claude",
  "codex",
  "cursor",
  "opencode",
  "pi",
] as const

export const LANDING_IDENTITY_MAYA = {
  authorId: "maya",
  authorName: "Maya",
  authorAvatar: "avatar:beam:maya",
  content: "I’m here.",
} as const

export const SCENE_MAX_BEAT: Record<LandingScene, number> = {
  server: 6,
  machine: 6,
  provider: 9,
  spaces: 12,
  identity: 12,
  continuity: 14,
  automation: 6,
  schedules: 5,
  "chat-apps": 6,
}

export const SCENE_BEAT_DURATION_MS = 1500
export const SCENE_FINAL_HOLD_MS = 2400

export function sceneDurationMs(scene: LandingScene) {
  return SCENE_MAX_BEAT[scene] * SCENE_BEAT_DURATION_MS + SCENE_FINAL_HOLD_MS
}

export function galleryCameraScale(scale: number) {
  return scale <= 1 ? scale : 1.6
}

export function galleryCameraTransform(
  camera: { scale: number; x: number; y: number },
  focus: { x: number; y: number } | null,
) {
  const scale = galleryCameraScale(camera.scale)
  if (scale <= 1) return { ...camera, scale }
  if (!focus) return { ...camera, scale: 1 }

  const desiredX = Math.min(Math.max(focus.x, 1120 * 0.28), 1120 * 0.72)
  const desiredY = Math.min(Math.max(focus.y, 660 * 0.24), 660 * 0.74)
  return {
    scale,
    x: (scale * focus.x - desiredX) / (scale - 1),
    y: (scale * focus.y - desiredY) / (scale - 1),
  }
}

export type SceneSnapshot = {
  beat: number
  visibleMessages: number
  composerText: string
  machineState: "empty" | "connecting" | "online"
  pairSheet: "closed" | "command" | "waiting" | "connected"
  runtime: "claude" | "codex"
  model: string | null
  room: LandingRoom
  inviteOpen: boolean
  inviteSent: boolean
  focus: string | null
  camera: { scale: number; x: number; y: number }
}

const WIDE_CAMERA = { scale: 1, x: 560, y: 330 }
const SERVER_CAMERAS = [
  WIDE_CAMERA,
  { scale: 1.22, x: 700, y: 570 },
  { scale: 1.18, x: 620, y: 110 },
  { scale: 1.18, x: 620, y: 190 },
  { scale: 1.18, x: 620, y: 270 },
  { scale: 1.18, x: 620, y: 350 },
  WIDE_CAMERA,
]
const MACHINE_CAMERAS = [
  WIDE_CAMERA,
  { scale: 1.2, x: 900, y: 90 },
  { scale: 1.22, x: 900, y: 180 },
  { scale: 1.22, x: 900, y: 360 },
  { scale: 1.22, x: 900, y: 510 },
  { scale: 1.18, x: 620, y: 160 },
  WIDE_CAMERA,
]
const PROVIDER_CAMERAS = [
  WIDE_CAMERA,
  { scale: 1.18, x: 980, y: 170 },
  { scale: 1.2, x: 950, y: 300 },
  { scale: 1.22, x: 900, y: 360 },
  { scale: 1.22, x: 930, y: 600 },
  WIDE_CAMERA,
  { scale: 1.18, x: 700, y: 570 },
  { scale: 1.18, x: 620, y: 140 },
  { scale: 1.18, x: 620, y: 230 },
  WIDE_CAMERA,
]
const SPACES_CAMERAS = [
  WIDE_CAMERA,
  { scale: 1.18, x: 84, y: 190 },
  { scale: 1.18, x: 160, y: 28 },
  { scale: 1.18, x: 200, y: 105 },
  { scale: 1.18, x: 210, y: 45 },
  { scale: 1.2, x: 610, y: 340 },
  { scale: 1.2, x: 610, y: 340 },
  { scale: 1.18, x: 650, y: 240 },
  { scale: 1.18, x: 84, y: 250 },
  { scale: 1.18, x: 160, y: 28 },
  { scale: 1.18, x: 200, y: 105 },
  { scale: 1.18, x: 650, y: 180 },
  WIDE_CAMERA,
]
const IDENTITY_CAMERAS = [
  WIDE_CAMERA,
  { scale: 1.18, x: 160, y: 28 },
  { scale: 1.18, x: 200, y: 105 },
  { scale: 1.18, x: 650, y: 180 },
  { scale: 1.18, x: 84, y: 190 },
  { scale: 1.18, x: 160, y: 28 },
  { scale: 1.18, x: 200, y: 105 },
  { scale: 1.18, x: 650, y: 180 },
  { scale: 1.18, x: 84, y: 250 },
  { scale: 1.18, x: 160, y: 28 },
  { scale: 1.18, x: 200, y: 105 },
  { scale: 1.18, x: 650, y: 180 },
  WIDE_CAMERA,
]
const CONTINUITY_CAMERAS = [
  WIDE_CAMERA,
  { scale: 1.22, x: 680, y: 570 },
  { scale: 1.18, x: 660, y: 170 },
  { scale: 1.18, x: 660, y: 250 },
  WIDE_CAMERA,
  { scale: 1.18, x: 210, y: 610 },
  { scale: 1.2, x: 190, y: 410 },
  { scale: 1.18, x: 660, y: 180 },
  { scale: 1.18, x: 660, y: 270 },
  WIDE_CAMERA,
  { scale: 1.18, x: 210, y: 610 },
  { scale: 1.2, x: 190, y: 410 },
  { scale: 1.18, x: 660, y: 180 },
  { scale: 1.18, x: 660, y: 270 },
  WIDE_CAMERA,
]

export function sceneSnapshot(scene: LandingScene, requestedBeat: number): SceneSnapshot {
  const beat = Math.max(0, Math.min(requestedBeat, SCENE_MAX_BEAT[scene]))
  if (scene === "server") {
    return {
      beat,
      visibleMessages: beat < 2 ? 0 : Math.min(4, beat - 1),
      composerText: beat === 1 ? LANDING_DEMO_REQUESTS.server : "",
      machineState: "empty",
      pairSheet: "closed",
      runtime: "claude",
      model: null,
      room: "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [null, "composer", "message-gus", "message-alli", "message-ruth", "message-shelly"][beat] ?? null,
      camera: SERVER_CAMERAS[beat] ?? WIDE_CAMERA,
    }
  }
  if (scene === "machine") {
    return {
      beat,
      visibleMessages: 0,
      composerText: "",
      machineState:
        beat < 2
          ? "empty"
          : beat < 4
            ? "connecting"
            : "online",
      pairSheet:
        beat === 2
          ? "command"
          : beat === 3
            ? "waiting"
            : beat === 4
              ? "connected"
              : "closed",
      runtime: "claude",
      model: null,
      room: "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [
        null,
        "connect",
        "pair-step-1",
        "pair-step-2",
        "pair-connected",
        "machine",
      ][beat] ?? null,
      camera: MACHINE_CAMERAS[beat] ?? WIDE_CAMERA,
    }
  }
  if (scene === "provider") {
    return {
      beat,
      visibleMessages: beat >= 8 ? 2 : beat >= 7 ? 1 : 0,
      composerText: beat === 6 ? LANDING_DEMO_REQUESTS.provider : "",
      machineState: "online",
      pairSheet: "closed",
      runtime: beat >= 4 ? "codex" : "claude",
      model: null,
      room: "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [
        null,
        "bot-actions",
        "bot-edit",
        "runtime-codex",
        "save-provider",
        "dm-alli",
        "dm-composer",
        "dm-message-gus",
        "dm-message-alli",
      ][beat] ?? null,
      camera: PROVIDER_CAMERAS[beat] ?? WIDE_CAMERA,
    }
  }
  if (scene === "continuity") {
    const dmAct = beat < 7
    const studioAct = beat >= 7 && beat < 12
    return {
      beat,
      visibleMessages: dmAct
        ? beat >= 3 ? 2 : beat >= 2 ? 1 : 0
        : studioAct
          ? beat >= 8 ? 2 : 1
          : 2,
      composerText: beat === 1 ? LANDING_DEMO_REQUESTS.continuity : "",
      machineState: "online",
      pairSheet: "closed",
      runtime: "claude",
      model: null,
      room: beat >= 12 ? "life" : "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [
        null,
        "continuity-dm-composer",
        "continuity-dm-gus",
        "continuity-dm-alli",
        null,
        "continuity-inbox",
        "continuity-inbox-row-work",
        "continuity-work-alli",
        "continuity-work-shelly",
        null,
        "continuity-inbox",
        "continuity-inbox-row-life",
        "continuity-life-alli",
        "continuity-life-tracy",
        null,
      ][beat] ?? null,
      camera: CONTINUITY_CAMERAS[beat] ?? WIDE_CAMERA,
    }
  }
  if (scene === "automation") {
    return {
      beat,
      visibleMessages: beat === 0 ? 1 : beat === 1 ? 2 : 3,
      composerText: "",
      machineState: "online",
      pairSheet: beat >= 4 ? "waiting" : "closed",
      runtime: "claude",
      model: null,
      room: "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [null, tid.botTriggerApprove, null, "my-bots-shortcut", null, tid.botWebhookCard("wh-demo-ci"), null][beat] ?? null,
      camera: WIDE_CAMERA,
    }
  }
  if (scene === "schedules") {
    return {
      beat,
      visibleMessages: beat === 0 ? 1 : 2,
      composerText: "",
      machineState: "online",
      pairSheet: "closed",
      runtime: "claude",
      model: null,
      room: "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [null, null, "schedule-shortcut", null, tid.scheduleEvent("sched-overnight-pr"), null][beat] ?? null,
      camera: WIDE_CAMERA,
    }
  }
  if (scene === "chat-apps") {
    return {
      beat,
      visibleMessages: beat === 0 ? 1 : beat === 1 ? 2 : 3,
      composerText: "",
      machineState: "online",
      pairSheet: beat >= 4 ? "waiting" : "closed",
      runtime: "claude",
      model: null,
      room: "work",
      inviteOpen: false,
      inviteSent: false,
      focus: [null, tid.botTriggerApprove, null, "my-bots-shortcut", null, tid.botWebhookCard("im-demo-tg"), null][beat] ?? null,
      camera: WIDE_CAMERA,
    }
  }
  if (scene === "identity") {
    const room = beat >= 9 ? "play" : beat >= 5 ? "life" : "work"
    return {
      beat,
      visibleMessages: [3, 4, 7, 8, 11, 12].includes(beat) ? 1 : 0,
      composerText: "",
      machineState: "online",
      pairSheet: "closed",
      runtime: "claude",
      model: null,
      room,
      inviteOpen: false,
      inviteSent: false,
      focus: [
        null,
        "space-server-name-work",
        "space-channel-work",
        "identity-message-maya",
        "server-life",
        "space-server-name-life",
        "space-channel-life",
        "identity-message-maya",
        "server-play",
        "space-server-name-play",
        "space-channel-play",
        "identity-message-maya",
        null,
      ][beat] ?? null,
      camera: IDENTITY_CAMERAS[beat] ?? WIDE_CAMERA,
    }
  }
  return {
    beat,
    visibleMessages: beat >= 9 ? 3 : beat >= 7 ? 3 : 2,
    composerText: "",
    machineState: "online",
    pairSheet: "closed",
    runtime: "claude",
    model: null,
    room: beat >= 9 ? "play" : beat >= 2 ? "life" : "work",
    inviteOpen: beat === 5 || beat === 6,
    inviteSent: beat >= 6,
    focus: [
      null,
      "server-life",
      "space-server-name-life",
      "space-channel-life",
      "invite-life",
      "invite-maya",
      "invite-maya",
      "space-message-maya",
      "server-play",
      "space-server-name-play",
      "space-channel-play",
      "space-message-quest",
      null,
    ][beat] ?? null,
    camera: SPACES_CAMERAS[beat] ?? WIDE_CAMERA,
  }
}
