import {
  BOT_ACTIVITY_PRESETS,
  isBotActivityActive,
  isBotActivityRunning,
  type OwnedBotRuntimeEntry,
} from "@alook/shared"
import type { CommunityProfile } from "@/lib/community/models/people"

export { isBotActivityActive, isBotActivityRunning }

type BotRuntimeState = "offline" | "idle" | "starting" | "running" | "stopping"

export type DerivedBotRuntimeState = {
  state: BotRuntimeState
  isWorking: boolean
  canStop: boolean
  statusEmoji: string | null
  statusText: string | null
}

const matchesStatus = (emoji: string | null, text: string | null, pair: { emoji: string; text: string }) =>
  emoji === pair.emoji && text === pair.text

export function deriveBotRuntimeState(
  profile: { statusEmoji?: string | null; statusText?: string | null; presence?: "online" | "offline" } | null | undefined,
  online?: boolean | "online" | "offline" | null,
  ownedRuntime?: OwnedBotRuntimeEntry | null,
): DerivedBotRuntimeState {
  const statusEmoji = profile?.statusEmoji ?? null
  const statusText = profile?.statusText ?? null
  if (ownedRuntime) {
    if (!ownedRuntime.online || ownedRuntime.state === "offline") {
      const suppressActive = isBotActivityActive(statusEmoji, statusText)
      return {
        state: "offline",
        isWorking: false,
        canStop: false,
        statusEmoji: suppressActive ? null : statusEmoji,
        statusText: suppressActive ? null : statusText,
      }
    }
    if (ownedRuntime.state === "working") {
      const state: BotRuntimeState = matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.starting)
        ? "starting"
        : matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.stopping)
          ? "stopping"
          : "running"
      const hideStaleIdle = matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.idle)
      return {
        state,
        isWorking: true,
        canStop: state === "running",
        statusEmoji: hideStaleIdle ? null : statusEmoji,
        statusText: hideStaleIdle ? null : statusText,
      }
    }
    const hasWorkingClone = ownedRuntime.clones.some((clone) => clone.status === "working")
    const suppressActive = !hasWorkingClone && isBotActivityActive(statusEmoji, statusText)
    return {
      state: "idle",
      isWorking: false,
      canStop: false,
      statusEmoji: suppressActive ? null : statusEmoji,
      statusText: suppressActive ? null : statusText,
    }
  }
  const isOnline = online === true || online === "online"
    || ((online === undefined || online === null) && profile?.presence === "online")
  if (!isOnline) {
    const suppressActive = isBotActivityActive(statusEmoji, statusText)
    return {
      state: "offline",
      isWorking: false,
      canStop: false,
      statusEmoji: suppressActive ? null : statusEmoji,
      statusText: suppressActive ? null : statusText,
    }
  }
  const state: BotRuntimeState = matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.starting)
    ? "starting"
    : isBotActivityRunning(statusEmoji, statusText)
      ? "running"
      : matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.stopping)
        ? "stopping"
        : "idle"
  return { state, isWorking: state !== "idle", canStop: state === "running", statusEmoji, statusText }
}

export function resolveOwnedBotOnlineState(
  bot: { isActive?: boolean; presence?: "online" | "offline" },
  profilePresence?: "online" | "offline",
  ownedRuntime?: OwnedBotRuntimeEntry | null,
): { online: boolean; statusKnown: boolean } {
  if (bot.isActive === false) return { online: false, statusKnown: true }
  if (bot.isActive === undefined) return { online: false, statusKnown: false }
  if (ownedRuntime) {
    return {
      online: ownedRuntime.online && ownedRuntime.state !== "offline",
      statusKnown: true,
    }
  }
  const presence = profilePresence ?? bot.presence
  return {
    online: presence === "online",
    statusKnown: presence !== undefined,
  }
}

export function applyLiveBotRuntimeToProfile(
  profile: CommunityProfile | undefined,
  userId: string,
  presence: "online" | "offline" | undefined,
  botActivity: { statusEmoji: string | null; statusText: string | null } | null | undefined,
): CommunityProfile | undefined {
  if (!profile && presence === undefined && !botActivity) return undefined
  const clearStale = (botActivity === null || (botActivity !== undefined && presence === "offline"))
    && isBotActivityActive(profile?.statusEmoji, profile?.statusText)
  const applyActivity = Boolean(botActivity) && presence !== "offline"
  if (profile && !clearStale && !applyActivity && (presence === undefined || presence === profile.presence)) return profile
  return { ...profile, id: userId, ...(clearStale ? { statusEmoji: null, statusText: null } : {}), ...(applyActivity ? botActivity : {}), ...(presence ? { presence } : {}) }
}
