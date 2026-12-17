"use client"

import { Component, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { cn } from "./utils"
import type { ViewRecovery } from "./view-recovery"

export type LoadControl = {
  active?: boolean
  inactive?: ReactNode
  scope?: string
  slowStatusClassName?: string
  fallback?: ReactNode
  onFailure?: () => void
  dismiss?: () => void
  reload?: () => void
  onSlow?: () => void
  wrapReady?: (content: ReactNode) => ReactNode
  wrapStatus?: (status: ReactNode, failed: boolean) => ReactNode
}

type FeedbackProps = {
  control: LoadControl
  fallback?: ReactNode
  phase: "loading" | "slow" | "failed" | "render"
  retry: () => void
  view?: typeof ViewRecovery
  label?: string
  loadingLabel?: string
}

export function LazyFeedback({ control, fallback, phase, retry, view: Recovery, label = "this view", loadingLabel = "Loading…" }: FeedbackProps) {
  const { dismiss, wrapStatus } = control
  const failed = phase === "failed" || phase === "render"
  if (phase === "loading" && fallback != null) return fallback
  if (failed && Recovery) return <Recovery chunk={phase === "failed"} retry={retry} />
  const message = phase === "render" ? "Couldn’t display this content." : "Couldn't load " + label + "."
  if (failed && control.reload) {
    const entry = (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <p>{message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" variant="outline" onClick={retry}>Try again</Button>
          <Button type="button" variant="outline" onClick={control.reload}>Reload</Button>
        </div>
      </div>
    )
    return wrapStatus ? wrapStatus(entry, true) : entry
  }
  const status = failed ? (
    <div className="flex flex-col items-center justify-center gap-2 p-3 text-center text-xs text-muted-foreground">
      <span role="alert" data-slot="community-chunk-load-error">{message}</span>
      <div className="flex flex-wrap justify-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={retry}>Try again</Button>
        {dismiss && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
      </div>
    </div>
  ) : (
    <div className="flex flex-wrap items-center justify-center gap-2 p-3 text-sm text-muted-foreground">
      <span role="status">{phase === "slow" ? "Still loading…" : loadingLabel}</span>
      {dismiss && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
    </div>
  )
  if (!failed && fallback != null) return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {fallback}
      <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-3">
        <div className={cn("pointer-events-auto rounded-lg border bg-popover text-popover-foreground shadow-sm", control.slowStatusClassName)}>{status}</div>
      </div>
    </div>
  )
  if (Recovery || control.reload) {
    const centered = <div className="flex min-h-0 flex-1 items-center justify-center">{status}</div>
    return wrapStatus ? wrapStatus(centered, failed) : centered
  }
  return wrapStatus ? wrapStatus(status, failed) : status
}

export class LazyRenderBoundary extends Component<
  { children: ReactNode; control: LoadControl; silent?: boolean; placeholder?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    if (this.props.silent) return this.props.placeholder ?? null
    if (this.props.control.active === false) return null
    return <LazyFeedback control={this.props.control} phase="render" retry={() => this.setState({ failed: false })} />
  }
}
