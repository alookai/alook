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

function offlineRuntimeState(
  statusEmoji: string | null,
  statusText: string | null,
): DerivedBotRuntimeState {
  const suppressActive = isBotActivityActive(statusEmoji, statusText)
  return {
    state: "offline",
    isWorking: false,
    canStop: false,
    statusEmoji: suppressActive ? null : statusEmoji,
    statusText: suppressActive ? null : statusText,
  }
}

export function isOwnedBotRuntimeOnline(
  entry: OwnedBotRuntimeEntry | null | undefined,
): entry is OwnedBotRuntimeEntry & { online: true } {
  return Boolean(entry && entry.online && entry.state !== "offline")
}

export function resolveWsLivePresence(
  presenceByUserId: ReadonlyMap<string, "online" | "offline">,
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>,
  userId: string,
): "online" | "offline" | undefined {
  const runtime = botRuntimeById.get(userId)
  if (runtime) return isOwnedBotRuntimeOnline(runtime) ? "online" : "offline"
  return presenceByUserId.get(userId)
}

export function deriveBotRuntimeState(
  profile: {
    statusEmoji?: string | null
    statusText?: string | null
    presence?: "online" | "offline"
  } | null | undefined,
  online?: boolean | "online" | "offline" | null,
  ownedRuntime?: OwnedBotRuntimeEntry | null,
  ownedRuntimeHydrated?: boolean,
): DerivedBotRuntimeState {
  const statusEmoji = profile?.statusEmoji ?? null
  const statusText = profile?.statusText ?? null
  if (ownedRuntime) {
    if (!isOwnedBotRuntimeOnline(ownedRuntime)) {
      return offlineRuntimeState(statusEmoji, statusText)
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
  if (ownedRuntimeHydrated) {
    return offlineRuntimeState(statusEmoji, statusText)
  }
  const isOnline = online === true || online === "online"
    || ((online === undefined || online === null) && profile?.presence === "online")
  if (!isOnline) {
    return offlineRuntimeState(statusEmoji, statusText)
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
  ownedRuntimeHydrated?: boolean,
): { online: boolean; statusKnown: boolean } {
  if (bot.isActive === false) return { online: false, statusKnown: true }
  if (bot.isActive === undefined) return { online: false, statusKnown: false }
  if (ownedRuntime) {
    return {
      online: isOwnedBotRuntimeOnline(ownedRuntime),
      statusKnown: true,
    }
  }
  if (ownedRuntimeHydrated) {
    return { online: false, statusKnown: true }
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
  ownedRuntime?: OwnedBotRuntimeEntry | null,
  ownedRuntimeHydrated?: boolean,
): CommunityProfile | undefined {
  const effectivePresence = ownedRuntime
    ? (isOwnedBotRuntimeOnline(ownedRuntime) ? "online" : "offline")
    : ownedRuntimeHydrated
      ? "offline"
      : presence
  const runtimeSuppressesActivity = ownedRuntime
    ? (!isOwnedBotRuntimeOnline(ownedRuntime)
      || (ownedRuntime.state === "idle" && !ownedRuntime.clones?.some((clone) => clone.status === "working")))
    : Boolean(ownedRuntimeHydrated)
  const effectiveActivity = runtimeSuppressesActivity ? null : botActivity
  if (!profile && effectivePresence === undefined && !effectiveActivity) return undefined
  const isBotIdentity =
    profile?.kind === "bot"
    || effectiveActivity !== undefined
    || ownedRuntime != null
    || Boolean(ownedRuntimeHydrated)
  const clearStale = (
    effectiveActivity === null
    || (isBotIdentity && effectivePresence === "offline")
  ) && isBotActivityActive(profile?.statusEmoji, profile?.statusText)
  const applyActivity = Boolean(effectiveActivity) && effectivePresence !== "offline"
  if (
    profile
    && !clearStale
    && !applyActivity
    && (effectivePresence === undefined || effectivePresence === profile.presence)
  ) {
    return profile
  }
  return {
    ...profile,
    id: userId,
    ...(clearStale ? { statusEmoji: null, statusText: null } : {}),
    ...(applyActivity ? effectiveActivity : {}),
    ...(effectivePresence ? { presence: effectivePresence } : {}),
  }
}
