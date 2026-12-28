"use client"

import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"

export type DecisionCardQuestionDraft = {
  selectedOptionIds: string[]
  otherSelected: boolean
  otherText: string
}

export type DecisionCardDraftSnapshot = {
  answers: Record<string, DecisionCardQuestionDraft>
  activeQuestionId: string
}

const MAX_DRAFT_ENTRIES = 64
const inlineReplyDrafts = new Map<string, string>()
const decisionCardDrafts = new Map<string, DecisionCardDraftSnapshot>()

function setBounded<T>(map: Map<string, T>, key: string, value: T): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > MAX_DRAFT_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function readInboxInlineReplyDraft(key: string): string {
  return inlineReplyDrafts.get(key) ?? ""
}

export function writeInboxInlineReplyDraft(key: string, value: string): void {
  if (!value) {
    inlineReplyDrafts.delete(key)
    return
  }
  setBounded(inlineReplyDrafts, key, value)
}

export function clearInboxInlineReplyDraft(key: string): void {
  inlineReplyDrafts.delete(key)
}

export function readDecisionCardDraft(key: string): DecisionCardDraftSnapshot | undefined {
  return decisionCardDrafts.get(key)
}

export function writeDecisionCardDraft(key: string, snapshot: DecisionCardDraftSnapshot): void {
  const hasContent = Object.values(snapshot.answers).some(
    (entry) => entry.selectedOptionIds.length > 0 || entry.otherSelected || entry.otherText.length > 0,
  )
  if (!hasContent) {
    decisionCardDrafts.delete(key)
    return
  }
  setBounded(decisionCardDrafts, key, snapshot)
}

export function clearDecisionCardDraft(key: string): void {
  decisionCardDrafts.delete(key)
}

export function clearAllInboxTodoDrafts(): void {
  inlineReplyDrafts.clear()
  decisionCardDrafts.clear()
}

registerAccountStorageResetListener(clearAllInboxTodoDrafts)
