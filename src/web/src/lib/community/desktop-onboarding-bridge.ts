import { useSyncExternalStore } from "react"
import type { BotErrorEmbed, BotMemoryUpdateEmbed } from "@alook/shared"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
  writeNavigationMemory,
} from "./navigation/navigation-memory"

export const DESKTOP_ONBOARDING_COMPLETED_PREFIX = "community:desktopOnboardingCompleted:"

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

export type DesktopOnboardingSetupReplyCandidate = {
  id: string
  seq?: number | null
  authorId?: string | null
  type?: string | null
  deletedAt?: string | null
  embeds?: readonly unknown[]
  botError?: BotErrorEmbed
  botMemoryUpdate?: BotMemoryUpdateEmbed
}

type DesktopOnboardingHandlers = {
  observeSetupReplies: (
    channelId: string,
    messages: readonly DesktopOnboardingSetupReplyCandidate[],
  ) => boolean
  handleBotAuditError: (botId: string, payload: unknown) => boolean
}

let registeredHandlers: DesktopOnboardingHandlers | null = null

export function registerDesktopOnboardingHandlers(handlers: DesktopOnboardingHandlers): void {
  registeredHandlers = handlers
}

export function observeDesktopOnboardingSetupReplies(
  channelId: string,
  messages: readonly DesktopOnboardingSetupReplyCandidate[],
): boolean {
  return registeredHandlers ? registeredHandlers.observeSetupReplies(channelId, messages) : false
}

export function handleDesktopOnboardingAuditError(botId: string, payload: unknown): boolean {
  return registeredHandlers ? registeredHandlers.handleBotAuditError(botId, payload) : false
}
