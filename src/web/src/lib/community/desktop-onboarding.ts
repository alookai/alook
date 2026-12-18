import { useSyncExternalStore } from "react"
import type { MachineSummary } from "@/hooks/community/use-machines"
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
