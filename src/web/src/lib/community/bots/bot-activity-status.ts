import {
  BOT_ACTIVITY_PRESETS,
  isBotActivityActive,
  isBotActivityRunning,
  pickMaskedBotStatus,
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

function runtimeResult(
  state: BotRuntimeState,
  statusEmoji: string | null,
  statusText: string | null,
  clearStatus = false,
): DerivedBotRuntimeState {
  return {
    state,
    isWorking: state !== "offline" && state !== "idle",
    canStop: state === "running",
    statusEmoji: clearStatus ? null : statusEmoji,
    statusText: clearStatus ? null : statusText,
  }
}

export function isOwnedBotRuntimeOnline(
  entry: OwnedBotRuntimeEntry | null | undefined,
): entry is OwnedBotRuntimeEntry & { online: true } {
  return Boolean(entry && entry.online && entry.state !== "offline")
}

export function runtimeSuppressesBotActivity(
  entry: OwnedBotRuntimeEntry | null | undefined,
  hydrated?: boolean,
): boolean {
  if (!entry) return Boolean(hydrated)
  return !isOwnedBotRuntimeOnline(entry)
    || (entry.state === "idle" && !entry.clones?.some((clone) => clone.status === "working"))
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
  profile: (StatusFields & { presence?: "online" | "offline" }) | null | undefined,
  online?: boolean | "online" | "offline" | null,
  ownedRuntime?: OwnedBotRuntimeEntry | null,
  ownedRuntimeHydrated?: boolean,
): DerivedBotRuntimeState {
  const statusEmoji = profile?.statusEmoji ?? null
  const statusText = profile?.statusText ?? null
  const isActive = isBotActivityActive(statusEmoji, statusText)
  const presetState = matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.starting)
    ? "starting"
    : matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.stopping)
      ? "stopping"
      : null
  if (ownedRuntime) {
    if (!isOwnedBotRuntimeOnline(ownedRuntime)) return runtimeResult("offline", statusEmoji, statusText, isActive)
    if (ownedRuntime.state === "working") {
      return runtimeResult(
        presetState ?? "running",
        statusEmoji,
        statusText,
        matchesStatus(statusEmoji, statusText, BOT_ACTIVITY_PRESETS.idle),
      )
    }
    return runtimeResult("idle", statusEmoji, statusText, runtimeSuppressesBotActivity(ownedRuntime) && isActive)
  }
  const isOnline = !ownedRuntimeHydrated && (
    online === true || online === "online" || (online == null && profile?.presence === "online")
  )
  if (!isOnline) return runtimeResult("offline", statusEmoji, statusText, isActive)
  const state: BotRuntimeState = presetState ?? (isBotActivityRunning(statusEmoji, statusText) ? "running" : "idle")
  return runtimeResult(state, statusEmoji, statusText)
}

export function resolveOwnedBotOnlineState(
  bot: { isActive?: boolean; presence?: "online" | "offline" },
  profilePresence?: "online" | "offline",
  ownedRuntime?: OwnedBotRuntimeEntry | null,
  ownedRuntimeHydrated?: boolean,
): { online: boolean; statusKnown: boolean } {
  if (bot.isActive === false) return { online: false, statusKnown: true }
  if (bot.isActive === undefined) return { online: false, statusKnown: false }
  if (ownedRuntime) return { online: isOwnedBotRuntimeOnline(ownedRuntime), statusKnown: true }
  if (ownedRuntimeHydrated) return { online: false, statusKnown: true }
  const presence = profilePresence ?? bot.presence
  return { online: presence === "online", statusKnown: presence !== undefined }
}

type StatusFields = { statusEmoji?: string | null; statusText?: string | null }

export type ScopedMemberBotState = {
  kind: "bot" | "human"
  isHiddenBot: boolean
  statusEmoji: string | null
  statusText: string | null
  runtimeState: DerivedBotRuntimeState | null
}

export function resolveScopedMemberBotState(input: {
  userId: string
  isScopedBot: boolean | undefined
  liveProfile?: (StatusFields & { kind?: "human" | "bot"; presence?: "online" | "offline" }) | null
  resourceProfile?: StatusFields | null
  scopedStatus?: StatusFields | null
  ownedRuntime?: OwnedBotRuntimeEntry | null
  ownedRuntimeHydrated?: boolean
  presence?: "online" | "offline" | null
}): ScopedMemberBotState {
  if (input.isScopedBot === true) {
    const runtimeState = deriveBotRuntimeState(
      input.liveProfile,
      input.presence ?? input.liveProfile?.presence,
      input.ownedRuntime,
      input.ownedRuntimeHydrated,
    )
    return {
      kind: "bot",
      isHiddenBot: false,
      statusEmoji: runtimeState.statusEmoji,
      statusText: runtimeState.statusText,
      runtimeState,
    }
  }
  if (input.liveProfile?.kind === "bot") {
    const emoji = input.scopedStatus?.statusEmoji ?? null
    const text = input.scopedStatus?.statusText ?? null
    const hasScoped = input.scopedStatus?.statusEmoji !== undefined || input.scopedStatus?.statusText !== undefined
    const resolved = hasScoped && !isBotActivityActive(emoji, text)
      ? { statusEmoji: emoji, statusText: text }
      : pickMaskedBotStatus(input.userId)
    return { kind: "human", isHiddenBot: true, ...resolved, runtimeState: null }
  }
  const source = input.resourceProfile ?? input.scopedStatus
  return {
    kind: "human",
    isHiddenBot: false,
    statusEmoji: source?.statusEmoji ?? null,
    statusText: source?.statusText ?? null,
    runtimeState: null,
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
  const effectiveActivity = runtimeSuppressesBotActivity(ownedRuntime, ownedRuntimeHydrated)
    ? null
    : botActivity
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
  const applyActivity = profile?.kind !== "human" && Boolean(effectiveActivity) && effectivePresence !== "offline"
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
