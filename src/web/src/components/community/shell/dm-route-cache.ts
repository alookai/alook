"use client"

import type { ComponentType } from "react"

export type DmRouteComponent = ComponentType<{
  dmId: string
  targetHref?: string
  routeCommitted?: boolean
}>

let loadedDmRoute: DmRouteComponent | null = null

export function registerLoadedDmRoute(component: DmRouteComponent): void {
  loadedDmRoute = component
}

export function getLoadedDmRoute(): DmRouteComponent | null {
  return loadedDmRoute
}

export function clearLoadedDmRoute(): void {
  loadedDmRoute = null
}
