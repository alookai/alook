"use client"

import { useSyncExternalStore } from "react"
import { subscribeThemeInteraction } from "../pack-registry-runtime"

export type FestiveLightsLightMode = "twinkle" | "chase" | "steady"

export interface FestiveLightsInteractiveState {
  readonly lightMode: FestiveLightsLightMode
  readonly snowBurstId: number
  readonly snowActive: boolean
}

const LIGHT_MODE_ORDER: readonly FestiveLightsLightMode[] = ["twinkle", "chase", "steady"]
const SNOW_DURATION_MS = 4600
const FESTIVE_TRIGGER_PATTERN =
  /🎄|🎅|❄️|☃️|⛄|🎁|merry\s*christmas|happy\s*holidays|ho\s*ho\s*ho|let\s*it\s*snow/i

let state: FestiveLightsInteractiveState = {
  lightMode: "twinkle",
  snowBurstId: 0,
  snowActive: false,
}

let snowTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) {
    listener()
  }
}

function getFestiveLightsInteractiveState(): FestiveLightsInteractiveState {
  return state
}

function subscribeFestiveLightsInteractiveState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useFestiveLightsInteractiveState(): FestiveLightsInteractiveState {
  return useSyncExternalStore(
    subscribeFestiveLightsInteractiveState,
    getFestiveLightsInteractiveState,
    getFestiveLightsInteractiveState,
  )
}

export function cycleFestiveLightsMode(): void {
  const index = LIGHT_MODE_ORDER.indexOf(state.lightMode)
  const nextMode = LIGHT_MODE_ORDER[(index + 1) % LIGHT_MODE_ORDER.length] ?? "twinkle"
  state = {
    ...state,
    lightMode: nextMode,
  }
  emit()
}

export function triggerFestiveLightsSnowBurst(): void {
  if (snowTimer) {
    clearTimeout(snowTimer)
    snowTimer = null
  }
  const nextBurstId = state.snowBurstId + 1
  state = {
    ...state,
    snowBurstId: nextBurstId,
    snowActive: true,
  }
  emit()
  snowTimer = setTimeout(() => {
    snowTimer = null
    if (state.snowBurstId === nextBurstId && state.snowActive) {
      state = { ...state, snowActive: false }
      emit()
    }
  }, SNOW_DURATION_MS)
}

subscribeThemeInteraction((event) => {
  if (event.type === "message_sent" && FESTIVE_TRIGGER_PATTERN.test(event.text)) {
    triggerFestiveLightsSnowBurst()
  }
})
