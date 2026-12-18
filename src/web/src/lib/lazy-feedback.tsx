"use client"

import { Component, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import type { ViewRecovery } from "./view-recovery"

export type LoadControl = {
  active?: boolean
  inactive?: ReactNode
  scope?: string
  fallback?: ReactNode
  onFailure?: () => void
  dismiss?: () => void
  reload?: () => void
  onSlow?: () => void
  wrapReady?: (content: ReactNode) => ReactNode
  wrapStatus?: (status: ReactNode) => ReactNode
}

type FeedbackProps = {
  control: LoadControl
  fallback?: ReactNode
  phase: "loading" | "slow" | "failed" | "render"
  retry: () => void
  view?: typeof ViewRecovery
  label?: string
}

export function LazyFeedback({ control, fallback, phase, retry, view: Recovery, label = "this view" }: FeedbackProps) {
  const { dismiss, wrapStatus } = control
  const failed = phase === "failed" || phase === "render"
  if (!failed) return fallback ?? null
  if (Recovery) return <Recovery chunk={phase === "failed"} retry={retry} />
  const message = phase === "render" ? "Couldn’t display this content." : "Couldn't load " + label + "."
  if (control.reload) {
    const entry = (
      <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center">
        <p>{message}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button type="button" variant="outline" onClick={retry}>Try again</Button>
          <Button type="button" variant="outline" onClick={control.reload}>Reload</Button>
        </div>
      </div>
    )
    return wrapStatus ? wrapStatus(entry) : entry
  }
  const status = (
    <div className="flex flex-col items-center justify-center gap-2 p-3 text-center text-xs text-muted-foreground">
      <span role="alert" data-slot="community-chunk-load-error">{message}</span>
      <div className="flex flex-wrap justify-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={retry}>Try again</Button>
        {dismiss && <Button type="button" size="sm" variant="ghost" onClick={dismiss}>Dismiss</Button>}
      </div>
    </div>
  )
  return wrapStatus ? wrapStatus(status) : status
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
