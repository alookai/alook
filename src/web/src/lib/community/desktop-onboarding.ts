import { useSyncExternalStore } from "react"
import type { WorkTurnTerminalStatus } from "@alook/shared"
import { isValidAnalyticsSlug, type AnalyticsEventOutcome } from "@alook/shared/analytics"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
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

export const DESKTOP_ONBOARDING_SETUP_PROMPT =
  "I'm new to Alook. Briefly explain what Alook can do for me and what we can set up together right here, then ask one quick question to get started."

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

export type DesktopOnboardingStage = "connect" | "agents" | "setup_prompt" | "setup_reply"
export type DesktopOnboardingConnectErrorCode =
  | "offline"
  | "connection_lost"
  | "runtime_unavailable"
  | "launch_failed"
  | "timeout"

const SETUP_TURN_TTL_MS = 10 * 60_000
const MAX_PENDING_SETUP_TURNS = 8
type PendingSetupTurn = { turnId: string | null; runtime: string; startedAtMs: number }
const pendingSetupTurns = new Map<string, PendingSetupTurn>()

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

export function registerDesktopOnboardingSetupTurn(channelId: string, runtime: string, startedAtMs = Date.now()): void {
  if (!channelId) return
  const now = Date.now()
  for (const [key, entry] of pendingSetupTurns) if (now - entry.startedAtMs > SETUP_TURN_TTL_MS) pendingSetupTurns.delete(key)
  while (pendingSetupTurns.size >= MAX_PENDING_SETUP_TURNS) pendingSetupTurns.delete(pendingSetupTurns.keys().next().value!)
  pendingSetupTurns.set(channelId, { turnId: null, runtime: sanitizeRuntimeSlug(runtime) ?? "unknown", startedAtMs })
}

export function bindDesktopOnboardingSetupTurnId(channelId: string, turnId: string | null | undefined): void {
  if (!channelId || !turnId) return
  const entry = pendingSetupTurns.get(channelId)
  if (entry && !entry.turnId) entry.turnId = turnId
}

export function cancelDesktopOnboardingSetupTurn(channelId: string): void { pendingSetupTurns.delete(channelId) }

export function completeDesktopOnboardingSetupReply(input: {
  channelId: string
  turnId?: string | null
  status: WorkTurnTerminalStatus
  durationMs?: number
}): boolean {
  const entry = pendingSetupTurns.get(input.channelId)
  if (!entry || (entry.turnId && input.turnId && entry.turnId !== input.turnId)) return false
  pendingSetupTurns.delete(input.channelId)
  const elapsedMs = Date.now() - entry.startedAtMs
  if (elapsedMs > SETUP_TURN_TTL_MS) return false
  trackDesktopOnboardingEvent({
    stage: "setup_reply",
    target: entry.runtime,
    outcome: input.status === "completed" ? "ok" : input.status === "interrupted" ? "cancelled" : "error",
    errorCode: input.status === "failed" ? "turn_failed" : input.status === "interrupted" ? "turn_interrupted" : undefined,
    durationMs: input.durationMs !== undefined && input.durationMs >= 0 ? input.durationMs : Math.max(0, elapsedMs),
  })
  return true
}

export function clearDesktopOnboardingSetupTurns(): void { pendingSetupTurns.clear() }
