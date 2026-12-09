"use client"

import { createContext, useContext, useMemo, type ReactNode, type RefObject } from "react"

export type PortalContainerInput =
  | HTMLElement
  | ShadowRoot
  | RefObject<HTMLElement | ShadowRoot | null>
  | null
  | undefined

interface PortalContainerContextValue {
  /** Nearest ThemeScopeProvider's sibling portal host mounted under document.body, if any. */
  readonly scopeHost: HTMLElement | null
  /** True when already rendered inside a Base UI modal/overlay portal for the current scope. */
  readonly insidePortal: boolean
}

const DEFAULT_PORTAL_CONTAINER_CONTEXT: PortalContainerContextValue = {
  scopeHost: null,
  insidePortal: false,
}

const PortalContainerContext = createContext<PortalContainerContextValue>(
  DEFAULT_PORTAL_CONTAINER_CONTEXT,
)

export function PortalContainerScopeProvider({
  scopeHost,
  children,
}: {
  scopeHost: HTMLElement | null
  children: ReactNode
}) {
  const value = useMemo<PortalContainerContextValue>(
    () => ({ scopeHost, insidePortal: false }),
    [scopeHost],
  )
  return (
    <PortalContainerContext.Provider value={value}>
      {children}
    </PortalContainerContext.Provider>
  )
}

/**
 * Marks descendants as already inside a Base UI portal belonging to the active
 * theme scope. Nested Base UI portals then pass `container={undefined}` so
 * Base UI mounts them inside `parentPortalNode` (preserving both the active
 * theme scope and modal inertness/focus management), while raw `createPortal`
 * callers still resolve the active `scopeHost`.
 */
export function NestedPortalBoundary({ children }: { children: ReactNode }) {
  const parent = useContext(PortalContainerContext)
  const value = useMemo<PortalContainerContextValue>(
    () => (parent.insidePortal ? parent : { scopeHost: parent.scopeHost, insidePortal: true }),
    [parent],
  )
  return (
    <PortalContainerContext.Provider value={value}>
      {children}
    </PortalContainerContext.Provider>
  )
}

/** Returns the nearest ThemeScopeProvider portal host, or `null` when unscoped. */
export function useScopedPortalHost(): HTMLElement | null {
  return useContext(PortalContainerContext).scopeHost
}

/**
 * Resolves the `container` prop for Base UI `<Portal>` primitives.
 * - Explicit caller `container` always wins.
 * - Nested portals inside an existing Base UI portal return `undefined` so
 *   Base UI nests them inside `parentPortalNode` without breaking modal inertness.
 * - Top-level portals inside a `ThemeScopeProvider` mount into `scopeHost`.
 * - Outside any `ThemeScopeProvider`, returns `undefined` (Base UI default).
 */
export function useBaseUiPortalContainer<T extends PortalContainerInput = HTMLElement | undefined>(
  explicitContainer?: T,
): T | HTMLElement | undefined {
  const { scopeHost, insidePortal } = useContext(PortalContainerContext)
  if (explicitContainer !== undefined && explicitContainer !== null) return explicitContainer
  if (insidePortal) return undefined
  return scopeHost ?? undefined
}

/**
 * Resolves a concrete DOM container for raw `ReactDOM.createPortal` overlays
 * or non-modal popups that must escape parent Sheet/Dialog width constraints.
 */
export function usePortalContainer<T extends PortalContainerInput = HTMLElement | null>(
  explicitContainer?: T,
): T | HTMLElement | null {
  const { scopeHost } = useContext(PortalContainerContext)
  if (explicitContainer !== undefined && explicitContainer !== null) return explicitContainer
  if (scopeHost) return scopeHost
  return typeof document !== "undefined" ? document.body : null
}
