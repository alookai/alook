import { useSyncExternalStore } from "react"
import { isValidAnalyticsSlug, type AnalyticsEventOutcome } from "@alook/shared/analytics"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { randomBeamAvatar } from "@/lib/avatar/seed-url"
import { randomBotName } from "./bots/bot-random-name"
import { normalizeRuntimes } from "./bots/machines"
import { compactRuntimeLabel } from "./bots/runtime-label"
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
  "I just set you up as my first Alook butler. Look around my recent local work on this machine to gather context (or ask me one quick question if nothing is obvious), then skip any intro chatter and suggest the single highest-leverage way Alook's core strengths (parallel specialist bots running asynchronously, stepping away from the terminal to follow up from browser or phone, recurring schedules, or a shared workspace once multi-bot collaboration helps) can lighten my current work — with a quick 1-click choice to start. You can propose new specialist bots or a shared server for me to approve if needed."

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
}): Promise<{ botId: string; dmChannelId: string } | null> {
  if (isAborted?.()) return null
  let progress: DesktopOnboardingButlerCheckpoint = { ...checkpoint }
  const save = (next: DesktopOnboardingButlerCheckpoint) => {
    progress = { ...progress, ...next }
    onCheckpoint?.(progress)
  }

  if (!progress.botId) {
    let created: { bot?: { id?: string | null } | null; dmId?: string | null }
    try {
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

  try {
    await sendWake(dmChannelId, {
      content: MANUAL_BUTLER_WAKE_PROMPT,
      nonce: `onboard-butler-wake:${botId}`,
    })
  } catch (err) {
    if (isAborted?.()) return null
    throw new DesktopOnboardingButlerError("send_wake", err)
  }
  if (isAborted?.()) return null

  return { botId, dmChannelId }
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
  | { kind: "no-agents"; refreshing?: boolean }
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
      return "Cursor SDK"
    default:
      return compactRuntimeLabel(id)
  }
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

export type DesktopOnboardingStage = "connect" | "agents" | "setup_prompt"
export type DesktopOnboardingConnectErrorCode =
  | "offline"
  | "connection_lost"
  | "runtime_unavailable"
  | "launch_failed"
  | "timeout"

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
