"use client"

import { useSyncExternalStore } from "react"
import { subscribeThemeInteraction } from "../pack-registry-runtime"

export type ShipmasLightMode = "twinkle" | "chase" | "steady"

export interface ShipmasInteractiveState {
  readonly lightMode: ShipmasLightMode
  readonly dimmedBulbs: ReadonlySet<number>
  readonly snowBurstId: number
  readonly snowActive: boolean
}

const LIGHT_MODE_ORDER: readonly ShipmasLightMode[] = ["twinkle", "chase", "steady"]
const SNOW_DURATION_MS = 4600
const FESTIVE_TRIGGER_PATTERN = /🎄|🎅|❄️|☃️|⛄|🎁|shipmas|merry\s*christmas|ho\s*ho\s*ho|let\s*it\s*snow|圣诞/i

let state: ShipmasInteractiveState = {
  lightMode: "twinkle",
  dimmedBulbs: new Set<number>(),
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

export function getShipmasInteractiveState(): ShipmasInteractiveState {
  return state
}

export function subscribeShipmasInteractiveState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useShipmasInteractiveState(): ShipmasInteractiveState {
  return useSyncExternalStore(
    subscribeShipmasInteractiveState,
    getShipmasInteractiveState,
    getShipmasInteractiveState,
  )
}

export function cycleShipmasLightMode(): void {
  const index = LIGHT_MODE_ORDER.indexOf(state.lightMode)
  const nextMode = LIGHT_MODE_ORDER[(index + 1) % LIGHT_MODE_ORDER.length] ?? "twinkle"
  state = {
    ...state,
    lightMode: nextMode,
    dimmedBulbs: nextMode === "steady" && state.dimmedBulbs.size > 0 ? new Set<number>() : state.dimmedBulbs,
  }
  emit()
}

export function toggleShipmasSidebarBulb(index: number): void {
  const next = new Set(state.dimmedBulbs)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  state = { ...state, dimmedBulbs: next }
  emit()
}

export function triggerShipmasSnowBurst(): void {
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
    triggerShipmasSnowBurst()
  }
})
