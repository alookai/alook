"use client"

import { isDesktop, isTauri } from "@alook/shared/mode"
import { Component, lazy, Suspense, useSyncExternalStore, type ReactNode } from "react"

const noopSubscribe = () => () => {}
const falseSnapshot = () => false

function isWindowsDesktopGate(): boolean {
  if (typeof window === "undefined" || !isTauri() || !isDesktop()) return false
  const runtime = (window as Window & { __ALOOK_NATIVE_RUNTIME__?: { platform?: unknown } }).__ALOOK_NATIVE_RUNTIME__
  if (runtime?.platform === "windows") return true
  if (runtime?.platform === "macos" || runtime?.platform === "linux") return false
  if (typeof navigator === "undefined") return false
  return /windows|win32|win64/i.test(`${navigator.userAgent ?? ""} ${navigator.platform ?? ""}`)
}

function loadDesktopWindowCaptionFallbackBar() {
  return import("./desktop-window-caption-fallback-bar")
    .then((mod) => ({ default: mod.DesktopWindowCaptionFallbackBar }))
    .catch((error: unknown) => {
      LazyDesktopWindowCaptionFallbackBar = lazy(loadDesktopWindowCaptionFallbackBar)
      throw error
    })
}

let LazyDesktopWindowCaptionFallbackBar = lazy(loadDesktopWindowCaptionFallbackBar)

class DesktopCaptionFallbackErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  componentDidCatch(): void {
    // Fail closed silently if the lazy Windows caption chunk cannot load.
  }

  render(): ReactNode {
    return this.state.hasError ? null : this.props.children
  }
}

export function DesktopWindowCaptionFallback() {
  const shouldLoad = useSyncExternalStore(noopSubscribe, isWindowsDesktopGate, falseSnapshot)
  if (!shouldLoad) return null

  return (
    <DesktopCaptionFallbackErrorBoundary>
      <Suspense fallback={null}>
        <LazyDesktopWindowCaptionFallbackBar />
      </Suspense>
    </DesktopCaptionFallbackErrorBoundary>
  )
}
