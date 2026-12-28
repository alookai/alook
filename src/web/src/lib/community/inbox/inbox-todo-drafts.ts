"use client"

import { useEffect, useRef, useState } from "react"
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
let resetEpoch = 0

function getInboxTodoDraftResetEpoch(): number {
  return resetEpoch
}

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

function clearInboxInlineReplyDraft(key: string): void {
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
  resetEpoch += 1
  inlineReplyDrafts.clear()
  decisionCardDrafts.clear()
}

registerAccountStorageResetListener(clearAllInboxTodoDrafts)

export function useDecisionCardDraftState(
  draftKey: string | undefined,
  createInitial: () => DecisionCardDraftSnapshot,
) {
  const [trackedKey, setTrackedKey] = useState(draftKey)
  const [snapshot, setSnapshotState] = useState<DecisionCardDraftSnapshot>(createInitial)
  if (trackedKey !== draftKey) {
    setTrackedKey(draftKey)
    setSnapshotState(createInitial())
  }
  const snapshotRef = useRef(snapshot)
  useEffect(() => {
    snapshotRef.current = snapshot
  }, [snapshot])

  const setAnswers = (
    next:
      | Record<string, DecisionCardQuestionDraft>
      | ((prev: Record<string, DecisionCardQuestionDraft>) => Record<string, DecisionCardQuestionDraft>),
  ) => {
    const prev = snapshotRef.current
    const answers = typeof next === "function" ? next(prev.answers) : next
    const updated: DecisionCardDraftSnapshot = { answers, activeQuestionId: prev.activeQuestionId }
    snapshotRef.current = updated
    setSnapshotState(updated)
    if (draftKey) writeDecisionCardDraft(draftKey, updated)
  }

  const setActiveQuestionId = (activeQuestionId: string) => {
    const updated: DecisionCardDraftSnapshot = {
      answers: snapshotRef.current.answers,
      activeQuestionId,
    }
    snapshotRef.current = updated
    setSnapshotState(updated)
    if (draftKey) writeDecisionCardDraft(draftKey, updated)
  }

  return {
    draft: snapshot.answers,
    activeQuestionId: snapshot.activeQuestionId,
    setDraft: setAnswers,
    setActiveQuestionId,
  }
}

export function useInboxInlineReplyDraftState(draftKey: string | undefined) {
  const [trackedKey, setTrackedKey] = useState(draftKey)
  const [value, setValueState] = useState(() => (draftKey ? readInboxInlineReplyDraft(draftKey) : ""))
  if (trackedKey !== draftKey) {
    setTrackedKey(draftKey)
    setValueState(draftKey ? readInboxInlineReplyDraft(draftKey) : "")
  }
  const valueRef = useRef(value)
  const mountedRef = useRef(true)

  useEffect(() => {
    valueRef.current = value
  }, [value])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const updateValue = (next: string) => {
    valueRef.current = next
    setValueState(next)
    if (draftKey) writeInboxInlineReplyDraft(draftKey, next)
  }

  const clearForSubmit = () => {
    const submitEpoch = getInboxTodoDraftResetEpoch()
    valueRef.current = ""
    setValueState("")
    if (draftKey) clearInboxInlineReplyDraft(draftKey)
    return submitEpoch
  }

  const restoreOnFailure = (payload: string, submitEpoch: number) => {
    if (getInboxTodoDraftResetEpoch() !== submitEpoch) return
    if (mountedRef.current) {
      if (valueRef.current.length === 0) updateValue(payload)
      return
    }
    if (draftKey && readInboxInlineReplyDraft(draftKey).length === 0) {
      writeInboxInlineReplyDraft(draftKey, payload)
    }
  }

  const isMounted = () => mountedRef.current

  return { value, updateValue, clearForSubmit, restoreOnFailure, isMounted }
}
