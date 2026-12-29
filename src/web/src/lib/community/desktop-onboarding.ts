import { useSyncExternalStore } from "react"
import {
  AuditLogErrorPayloadSchema,
  classifyBotErrorAlert,
  extractBotErrorFromEmbeds,
  extractBotMemoryUpdateFromEmbeds,
  type BotErrorEmbed,
  type BotMemoryUpdateEmbed,
} from "@alook/shared"
import { isValidAnalyticsSlug, type AnalyticsEventOutcome } from "@alook/shared/analytics"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { randomBeamAvatar } from "@/lib/avatar/seed-url"
import { normalizeRuntimes } from "./bots/machines"
import { compactRuntimeLabel, visibleRuntimes } from "./bots/runtime-label"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
  writeNavigationMemory,
} from "./navigation/navigation-memory"

export const DESKTOP_ONBOARDING_COMPLETED_PREFIX = "community:desktopOnboardingCompleted:"

export const DESKTOP_ONBOARDING_PROGRESS_MILESTONES_SEC = [5, 10, 20, 30] as const

export type DesktopOnboardingConnectStage = "initial" | "calm" | "patient" | "skip-ready"

export const MANUAL_BUTLER_BIO =
  "Your personal Alook butler — helps coordinate your work, add specialist bots, and set up shared workspaces."

export const MANUAL_BUTLER_WAKE_PROMPT =
  "Hi! You're my first Alook assistant. Take a quick look at what I've been working on here "
  + "(or ask me one short question), then suggest one easy way you can help right now — like "
  + "working in the background, checking in from my phone, setting up a schedule, or adding "
  + "a helper bot — with a quick button to start."

export type DesktopOnboardingButlerCheckpoint = {
  botId?: string
  dmChannelId?: string
}

export type DesktopOnboardingButlerStep = "create_bot" | "open_dm" | "send_wake"

export class DesktopOnboardingButlerError extends Error {
  readonly step: DesktopOnboardingButlerStep
  readonly causeError: unknown

  constructor(step: DesktopOnboardingButlerStep, causeError: unknown) {
    super(causeError instanceof Error ? causeError.message : String(causeError))
    this.name = "DesktopOnboardingButlerError"
    this.step = step
    this.causeError = causeError
  }
}

export type DesktopOnboardingButlerCreateInput = {
  name: string
  description: string
  machineId: string
  runtime: string
  model?: string
  image: string
  allowRemoteMachines: true
  greet: false
}

export async function initializeDesktopOnboardingButler({
  machineId,
  runtime,
  model,
  checkpoint = {},
  onCheckpoint,
  createBot,
  openDm,
  sendWake,
  isAborted,
}: {
  machineId: string
  runtime: string
  model?: string | null
  checkpoint?: DesktopOnboardingButlerCheckpoint
  onCheckpoint?: (checkpoint: DesktopOnboardingButlerCheckpoint) => void
  createBot: (
    input: DesktopOnboardingButlerCreateInput,
  ) => Promise<{ bot?: { id?: string | null } | null; dmId?: string | null }>
  openDm: (botId: string) => Promise<string | null | undefined>
  sendWake: (
    dmChannelId: string,
    payload: { content: string; nonce: string },
  ) => Promise<unknown>
  isAborted?: () => boolean
}): Promise<{
  botId: string
  dmChannelId: string
  promptMessageId?: string | null
  promptMessageSeq?: number | null
} | null> {
  if (isAborted?.()) return null
  let progress: DesktopOnboardingButlerCheckpoint = { ...checkpoint }
  const save = (next: DesktopOnboardingButlerCheckpoint) => {
    progress = { ...progress, ...next }
    onCheckpoint?.(progress)
  }

  if (!progress.botId) {
    let created: { bot?: { id?: string | null } | null; dmId?: string | null }
    try {
      const { randomBotName } = await import("./bots/bot-random-name")
      if (isAborted?.()) return null
      created = await createBot({
        name: randomBotName(),
        description: MANUAL_BUTLER_BIO,
        machineId,
        runtime,
        ...(model ? { model } : {}),
        image: randomBeamAvatar(),
        allowRemoteMachines: true,
        greet: false,
      })
    } catch (err) {
      if (isAborted?.()) return null
      throw new DesktopOnboardingButlerError("create_bot", err)
    }
    if (isAborted?.()) return null
    const botId = created.bot?.id?.trim()
    if (!botId) {
      throw new DesktopOnboardingButlerError("create_bot", new Error("Setup progress could not be restored"))
    }
    const dmChannelId = created.dmId?.trim() || undefined
    save({ botId, ...(dmChannelId ? { dmChannelId } : {}) })
  }

  const botId = progress.botId
  if (!botId) {
    throw new DesktopOnboardingButlerError("create_bot", new Error("Setup progress could not be restored"))
  }

  if (!progress.dmChannelId) {
    let openedDmId: string | null | undefined
    try {
      openedDmId = await openDm(botId)
    } catch (err) {
      if (isAborted?.()) return null
      throw new DesktopOnboardingButlerError("open_dm", err)
    }
    if (isAborted?.()) return null
    const dmChannelId = openedDmId?.trim()
    if (!dmChannelId) {
      throw new DesktopOnboardingButlerError("open_dm", new Error("Could not open chat with your butler"))
    }
    save({ dmChannelId })
  }

  const dmChannelId = progress.dmChannelId
  if (!dmChannelId) {
    throw new DesktopOnboardingButlerError("open_dm", new Error("Could not open chat with your butler"))
  }

  let wakeResult: unknown
  try {
    wakeResult = await sendWake(dmChannelId, {
      content: MANUAL_BUTLER_WAKE_PROMPT,
      nonce: `onboard-butler-wake:${botId}`,
    })
  } catch (err) {
    if (isAborted?.()) return null
    throw new DesktopOnboardingButlerError("send_wake", err)
  }
  if (isAborted?.()) return null

  const wakeRecord = wakeResult && typeof wakeResult === "object"
    ? ("message" in wakeResult && wakeResult.message && typeof wakeResult.message === "object"
      ? wakeResult.message
      : wakeResult) as { id?: unknown; seq?: unknown }
    : null
  const promptMessageId = typeof wakeRecord?.id === "string" && wakeRecord.id.trim().length > 0
    ? wakeRecord.id.trim()
    : null
  const promptMessageSeq = typeof wakeRecord?.seq === "number" && Number.isSafeInteger(wakeRecord.seq) && wakeRecord.seq > 0
    ? wakeRecord.seq
    : null

  return { botId, dmChannelId, promptMessageId, promptMessageSeq }
}

export type DesktopOnboardingAgent = {
  id: string
  label: string
  defaultModelId?: string | null
}

export type DesktopOnboardingViewState =
  | {
      kind: "connecting"
      progress?: number
      stage?: DesktopOnboardingConnectStage
    }
  | {
      kind: "pick-agent"
      agents: readonly DesktopOnboardingAgent[]
      startingAgentId?: string | null
      error?: string | null
    }
  | {
      kind: "no-agents"
      refreshing?: boolean
      detectedFailedAgents?: readonly string[]
      refreshFeedback?: "none-found" | null
      reprobeUnsupported?: boolean
    }
  | { kind: "error"; message: string; retrying?: boolean }

export function resolveDesktopOnboardingConnectProgress({
  checkingRuntime,
  started,
  elapsedSec,
}: {
  checkingRuntime: boolean
  started: boolean
  elapsedSec: number
}): number {
  if (started) return 0.88
  if (checkingRuntime && elapsedSec < 5) return 0.15
  if (elapsedSec >= 30) return 0.8
  if (elapsedSec >= 20) return 0.72
  if (elapsedSec >= 10) return 0.56
  if (elapsedSec >= 5) return 0.4
  return 0.22
}

export function resolveDesktopOnboardingConnectStage(
  elapsedSec: number,
): DesktopOnboardingConnectStage {
  if (elapsedSec >= 30) return "skip-ready"
  if (elapsedSec >= 20) return "patient"
  if (elapsedSec >= 10) return "calm"
  return "initial"
}

export function formatDesktopAgentLabel(id: string, allIds: readonly string[]): string {
  switch (id) {
    case "claude":
      return "Claude Code"
    case "codex":
      return "Codex"
    case "codex-app":
      return allIds.includes("codex-cli") ? "Codex App" : "Codex"
    case "codex-cli":
      return "Codex CLI"
    case "gemini":
      return "Gemini"
    case "antigravity":
      return "Antigravity"
    case "agy":
      return "Antigravity CLI"
    case "opencode":
      return "OpenCode"
    case "cursor":
      return "Cursor"
    case "cursor-sdk":
      return "Cursor (Built-in)"
    default:
      return compactRuntimeLabel(id)
  }
}

const NOT_INSTALLED_RUNTIME_ERRORS = new Set([
  "not_on_path",
  "not_installed",
  "sdk_not_installed",
  "missing",
  "not_found",
  "enoent",
])

export function extractFailedDetectedDesktopAgents(
  machine: MachineSummary | null | undefined,
): string[] {
  if (!machine?.availableRuntimes?.length) return []
  const candidates = machine.availableRuntimes
    .filter((rt) => {
      if (typeof rt === "string" || rt.status !== "unhealthy") return false
      const code = typeof rt.lastError === "string" ? rt.lastError.trim().toLowerCase() : ""
      return code.length > 0 && !NOT_INSTALLED_RUNTIME_ERRORS.has(code)
    })
    .map((rt) => ({ id: rt.id }))
  const visible = visibleRuntimes(candidates)
  const allIds = visible.map((rt) => rt.id)
  const labels: string[] = []
  const seen = new Set<string>()
  for (const rt of visible) {
    const label = formatDesktopAgentLabel(rt.id, allIds)
    if (seen.has(label)) continue
    seen.add(label)
    labels.push(label)
  }
  return labels
}

export function extractHealthyDesktopAgents(
  machine: MachineSummary | null | undefined,
): DesktopOnboardingAgent[] {
  if (!machine) return []
  const healthy = normalizeRuntimes(machine).filter((rt) => !rt.unhealthy)
  const allIds = healthy.map((rt) => rt.id)
  return healthy.map((rt) => ({
    id: rt.id,
    label: formatDesktopAgentLabel(rt.id, allIds),
    defaultModelId: rt.reasoning?.defaultModelId ?? rt.reasoning?.models?.[0]?.id ?? null,
  }))
}

export function desktopOnboardingCompletedKey(accountId: string): string {
  return `${DESKTOP_ONBOARDING_COMPLETED_PREFIX}${accountId}`
}

export function isDesktopOnboardingCompleted(accountId: string): boolean {
  if (!accountId) return true
  return readNavigationMemory(desktopOnboardingCompletedKey(accountId)) === "1"
}

export function markDesktopOnboardingCompleted(accountId: string): void {
  if (!accountId) return
  writeNavigationMemory(desktopOnboardingCompletedKey(accountId), "1")
}

export function useDesktopOnboardingCompleted(accountId: string): boolean {
  return useSyncExternalStore(
    subscribeNavigationMemory,
    () => isDesktopOnboardingCompleted(accountId),
    () => true,
  )
}

export type DesktopOnboardingStage =
  | "connect"
  | "agents"
  | "no_agents_pick"
  | "no_agents_copy"
  | "no_agents_docs"
  | "no_agents_troubleshoot"
  | "no_agents_refresh"
  | "setup_prompt"
  | "setup_reply"
export type DesktopOnboardingConnectErrorCode =
  | "offline"
  | "connection_lost"
  | "runtime_unavailable"
  | "launch_failed"
  | "timeout"

export const DESKTOP_ONBOARDING_SETUP_REPLY_TTL_MS = 10 * 60_000
export const DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS = 180_000
const MAX_PENDING_SETUP_REPLIES = 8

type PendingSetupReply = {
  botId: string
  runtime: string
  startedAtMs: number
  promptMessageId: string | null
  promptMessageSeq: number | null
  timer: ReturnType<typeof setTimeout> | null
}

const pendingSetupReplies = new Map<string, PendingSetupReply>()

type BotErrorScope = "spawn" | "runtime" | "exit" | "handshake_timeout" | "model_switch" | "reset"

const BOT_ERROR_SCOPE_ERROR_CODES: Record<BotErrorScope, string> = {
  spawn: "bot_spawn_error",
  runtime: "bot_runtime_error",
  exit: "bot_exit_error",
  handshake_timeout: "bot_handshake_timeout",
  model_switch: "bot_model_switch_error",
  reset: "bot_reset_error",
}

function mapBotErrorScopeToAnalyticsCode(scope?: string | null): string {
  if (scope && Object.hasOwn(BOT_ERROR_SCOPE_ERROR_CODES, scope)) {
    return BOT_ERROR_SCOPE_ERROR_CODES[scope as BotErrorScope]
  }
  return "bot_error"
}

function clearPendingSetupReplyEntry(dmChannelId: string, entry: PendingSetupReply): void {
  if (entry.timer !== null) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  if (pendingSetupReplies.get(dmChannelId) === entry) {
    pendingSetupReplies.delete(dmChannelId)
  }
}

function pruneExpiredSetupReplies(now: number): void {
  for (const [channelId, entry] of pendingSetupReplies) {
    if (now - entry.startedAtMs > DESKTOP_ONBOARDING_SETUP_REPLY_TTL_MS) {
      clearPendingSetupReplyEntry(channelId, entry)
    }
  }
}

function settlePendingSetupReply(
  dmChannelId: string,
  entry: PendingSetupReply,
  input: { outcome: AnalyticsEventOutcome; errorCode?: string; now?: number },
): boolean {
  const now = input.now ?? Date.now()
  if (pendingSetupReplies.get(dmChannelId) !== entry) return false
  clearPendingSetupReplyEntry(dmChannelId, entry)
  const elapsedMs = now - entry.startedAtMs
  if (elapsedMs > DESKTOP_ONBOARDING_SETUP_REPLY_TTL_MS) return false
  trackDesktopOnboardingEvent({
    stage: "setup_reply",
    target: entry.runtime,
    outcome: input.outcome,
    errorCode: input.errorCode,
    durationMs: Math.max(0, elapsedMs),
  })
  return true
}

const sanitizeRuntimeSlug = (runtime?: string | null): string | undefined => {
  if (!runtime) return undefined
  const lower = runtime.trim().toLowerCase()
  return isValidAnalyticsSlug(lower) ? lower : "unknown"
}

export function resolveDesktopOnboardingConnectErrorCode(input: {
  online: boolean
  hadConnectedMachine: boolean
  connecting: boolean
  checkingRuntime: boolean
  runtimeAvailable: boolean
  launchError: string | null
  connectTimedOut: boolean
  connectSilentError: string | null
}): DesktopOnboardingConnectErrorCode | null {
  if (!input.online) return "offline"
  if (input.hadConnectedMachine && !input.connecting) return "connection_lost"
  if (!input.checkingRuntime && !input.runtimeAvailable) return "runtime_unavailable"
  if (input.launchError) return "launch_failed"
  if (input.connectTimedOut) return "timeout"
  if (input.connectSilentError) return "launch_failed"
  return null
}

export function trackDesktopOnboardingEvent(input: {
  stage: DesktopOnboardingStage
  outcome: AnalyticsEventOutcome
  target?: string
  errorCode?: string
  durationMs?: number
  value?: number
}): void {
  trackAnalyticsEvent({
    kind: "lifecycle",
    name: "desktop.onboarding",
    surface: input.stage,
    target: sanitizeRuntimeSlug(input.target),
    outcome: input.outcome,
    errorCode: input.errorCode,
    durationMs: input.durationMs,
    value: input.value,
  })
}

export function registerDesktopOnboardingSetupReply(input: {
  dmChannelId: string
  botId: string
  runtime: string
  startedAtMs?: number
  promptMessageId?: string | null
  promptMessageSeq?: number | null
  timeoutMs?: number
}): void {
  if (!input.dmChannelId || !input.botId) return
  const now = Date.now()
  pruneExpiredSetupReplies(now)
  const existing = pendingSetupReplies.get(input.dmChannelId)
  if (existing) clearPendingSetupReplyEntry(input.dmChannelId, existing)
  while (pendingSetupReplies.size >= MAX_PENDING_SETUP_REPLIES) {
    const oldest = pendingSetupReplies.entries().next().value as [string, PendingSetupReply] | undefined
    if (!oldest) break
    clearPendingSetupReplyEntry(oldest[0], oldest[1])
  }

  const startedAtMs = input.startedAtMs ?? now
  const timeoutMs = input.timeoutMs ?? DESKTOP_ONBOARDING_SETUP_REPLY_TIMEOUT_MS
  const entry: PendingSetupReply = {
    botId: input.botId,
    runtime: sanitizeRuntimeSlug(input.runtime) ?? "unknown",
    startedAtMs,
    promptMessageId: input.promptMessageId ?? null,
    promptMessageSeq:
      typeof input.promptMessageSeq === "number" && Number.isSafeInteger(input.promptMessageSeq) && input.promptMessageSeq > 0
        ? input.promptMessageSeq
        : null,
    timer: null,
  }
  if (timeoutMs > 0) {
    entry.timer = setTimeout(() => {
      settlePendingSetupReply(input.dmChannelId, entry, {
        outcome: "error",
        errorCode: "timeout",
      })
    }, timeoutMs)
  }
  pendingSetupReplies.set(input.dmChannelId, entry)
}

export type SetupReplyMessageCandidate = {
  id?: string | null
  seq?: number | null
  authorId?: string | null
  type?: string | null
  deletedAt?: string | null
  embeds?: readonly unknown[]
  botError?: BotErrorEmbed
  botMemoryUpdate?: BotMemoryUpdateEmbed
}

export function observeDesktopOnboardingSetupReplyMessages(
  channelId: string,
  messages: readonly SetupReplyMessageCandidate[],
): boolean {
  if (!channelId || messages.length === 0 || pendingSetupReplies.size === 0) return false
  const entry = pendingSetupReplies.get(channelId)
  if (!entry) return false
  const now = Date.now()
  if (now - entry.startedAtMs > DESKTOP_ONBOARDING_SETUP_REPLY_TTL_MS) {
    clearPendingSetupReplyEntry(channelId, entry)
    return false
  }

  const ordered = messages.length > 1
    ? [...messages].sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER))
    : messages

  for (const message of ordered) {
    if (message.authorId !== entry.botId) continue
    if (message.type === "system" || message.deletedAt) continue
    if (entry.promptMessageId && message.id === entry.promptMessageId) continue
    if (
      entry.promptMessageSeq !== null
      && typeof message.seq === "number"
      && Number.isSafeInteger(message.seq)
      && message.seq <= entry.promptMessageSeq
    ) {
      continue
    }

    const botErrorCard = message.botError ?? extractBotErrorFromEmbeds(message.embeds).card
    if (botErrorCard) {
      return settlePendingSetupReply(channelId, entry, {
        outcome: "error",
        errorCode: mapBotErrorScopeToAnalyticsCode(botErrorCard.scope),
        now,
      })
    }

    const botMemoryCard = message.botMemoryUpdate ?? extractBotMemoryUpdateFromEmbeds(message.embeds).card
    if (botMemoryCard) continue

    return settlePendingSetupReply(channelId, entry, { outcome: "ok", now })
  }

  return false
}

export function handleDesktopOnboardingBotAuditError(
  botId: string,
  payload: unknown,
): boolean {
  if (!botId || pendingSetupReplies.size === 0) return false
  const parsed = AuditLogErrorPayloadSchema.safeParse(payload)
  if (!parsed.success) return false
  const classification = classifyBotErrorAlert(parsed.data)
  if (classification.disposition !== "actionable") return false

  const now = Date.now()
  let settled = false
  for (const [channelId, entry] of [...pendingSetupReplies.entries()]) {
    if (entry.botId !== botId) continue
    if (settlePendingSetupReply(channelId, entry, {
      outcome: "error",
      errorCode: mapBotErrorScopeToAnalyticsCode(parsed.data.scope),
      now,
    })) {
      settled = true
    }
  }
  return settled
}

export function clearDesktopOnboardingSetupReplies(): void {
  for (const [channelId, entry] of [...pendingSetupReplies.entries()]) {
    clearPendingSetupReplyEntry(channelId, entry)
  }
}
