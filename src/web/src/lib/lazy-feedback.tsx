"use client"

import { Component, type ReactNode } from "react"
import { AlertCircle } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { cn } from "./utils"
import { reloadForLatestDocument } from "./business-schema-lifecycle"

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
  view?: boolean
  label?: string
  loadingLabel?: string
}

export function ViewRecovery({ compact, chunk, retry }: { compact?: boolean; chunk?: boolean; retry: () => void }) {
  const Element = compact ? "div" : "main"
  return (
    <Element
      data-slot="community-chunk-load-error"
      className="flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center gap-4 p-4 text-center"
    >
      <div role="alert" className="flex w-full max-w-sm flex-col items-center gap-2">
        <div
          data-slot="empty-state-icon"
          className="mb-1 grid size-12 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"
        >
          <AlertCircle className="size-6" aria-hidden />
        </div>
        <p className="text-sm leading-snug font-medium">{chunk ? "Couldn't load this view" : "Couldn't display this view"}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {chunk ? "A newer version may be available, or your connection was interrupted." : "Try opening this view again."}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <Button variant="outline" size={compact ? "sm" : "lg"} onClick={retry}>
          Try again
        </Button>
        <Button size={compact ? "sm" : "lg"} onClick={() => { void reloadForLatestDocument() }}>
          Reload
        </Button>
      </div>
    </Element>
  )
}

export function LazyFeedback({ control, fallback, phase, retry, view, label = "this view", loadingLabel = "Loading…" }: FeedbackProps) {
  const { dismiss, wrapStatus } = control
  const failed = phase === "failed" || phase === "render"
  if (phase === "loading" && fallback != null) return fallback
  if (failed && view) return <ViewRecovery chunk={phase === "failed"} retry={retry} />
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
  if (view || control.reload) {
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
